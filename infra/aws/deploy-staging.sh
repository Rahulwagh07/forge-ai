#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

main() {
  local target=${1:-all}
  env_name=${FORGE_ENV:-staging}
  [[ $env_name =~ ^[a-z][a-z0-9-]{0,20}$ ]] || die "Invalid FORGE_ENV"
  cluster="forge-$env_name"

  case "$target" in
    foundation)
      shift
      deploy_foundation "$@"
      ;;
    artifacts)
      deploy_artifacts
      ;;
    compute|validate|all)
      validate_inputs
      load_stacks
      prepare_compute
      if [[ $compute != null ]]; then migration=$(output "$compute" MigrationTaskDefinitionArn); fi

      if [[ $target == validate ]]; then
        echo "Validated inputs for $cluster-compute"
        return
      fi

      deploy_compute
      if [[ $target == all ]]; then
        compute=$(stack "$cluster-compute")
        deploy_monitoring
      fi
      ;;
    monitoring)
      load_stacks
      deploy_monitoring
      ;;
    *)
      die "Usage: $0 [foundation|artifacts|compute|monitoring|all|validate]"
      ;;
  esac
}

load_stacks() {
  foundation=$(stack "$cluster-foundation")
  role=$(output "$foundation" CloudFormationDeployRoleArn)
  compute=$(stack "$cluster-compute" optional)
}

deploy_foundation() {
  local zone_a zone_b zones foundation role deploy_options=()
  : "${FORGE_RUNNER_DEPLOY_ROLE_ARN:?Set the runner CloudFormation service role ARN}"
  : "${FORGE_TEMPLATE_BUCKET:?Set the regional S3 bucket for nested templates}"
  : "${FORGE_AVAILABILITY_ZONES:?Set two comma-separated availability zones}"
  : "${FORGE_GITHUB_REPOSITORY:?Set the GitHub owner/repository}"
  [[ $FORGE_AVAILABILITY_ZONES =~ ^([^,]+),([^,]+)$ ]] ||
    die "Expected two distinct availability zones"
  zone_a=${BASH_REMATCH[1]}
  zone_b=${BASH_REMATCH[2]}
  [[ $zone_a != "$zone_b" ]] || die "Expected two distinct availability zones"
  zones=$(aws ec2 describe-availability-zones --zone-names "$zone_a" "$zone_b" --output json)
  jq -e --arg zone_a "$zone_a" --arg zone_b "$zone_b" \
    '.AvailabilityZones | map(select(.State == "available") | .ZoneName) | sort == ([$zone_a, $zone_b] | sort)' \
    <<<"$zones" >/dev/null || die "Both configured availability zones must be available in $AWS_REGION"
  foundation=$(stack "$cluster-foundation" optional)
  if [[ $foundation != null ]]; then
    role=$(output "$foundation" CloudFormationDeployRoleArn)
    deploy_options+=(--role-arn "$role")
  fi

  packaged=$(mktemp)
  trap 'rm -f "$packaged"' EXIT
  aws cloudformation package --template-file "$DIR/foundation.yaml" \
    --s3-bucket "$FORGE_TEMPLATE_BUCKET" --s3-prefix "forge/$env_name/foundation" \
    --output-template-file "$packaged"
  aws cloudformation deploy --template-file "$packaged" --stack-name "$cluster-foundation" \
    --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset "${deploy_options[@]}" --parameter-overrides \
    "RunnerDeployRoleArn=$FORGE_RUNNER_DEPLOY_ROLE_ARN" \
    "EnvironmentName=$env_name" "AvailabilityZones=$FORGE_AVAILABILITY_ZONES" \
    "GithubRepository=$FORGE_GITHUB_REPOSITORY" "GithubOidcSubjectPrefix=${FORGE_GITHUB_OIDC_SUBJECT_PREFIX:-}" \
    "$@"
}

deploy_artifacts() {
  local params=() encryption_key current bucket
  foundation=$(stack "$cluster-foundation")
  encryption_key=$(aws kms describe-key --key-id alias/aws/s3 --query KeyMetadata.Arn --output text)
  require_value CheckpointEncryptionKeyArn "$encryption_key"
  current=$(stack "$cluster-artifacts" optional)
  if [[ $current != null && $(output "$current" CheckpointKeyArn) != "$encryption_key" ]]; then
    bucket=$(output "$current" CheckpointBucketName)
    aws s3api list-object-versions --bucket "$bucket" --max-items 1 --output json |
      jq -e '(.Versions // []) == [] and (.DeleteMarkers // []) == []' >/dev/null ||
      die "Migrate existing checkpoint versions before changing the encryption key"
    aws s3api list-multipart-uploads --bucket "$bucket" --output json |
      jq -e '(.Uploads // []) == []' >/dev/null || die "Checkpoint uploads in progress"
  fi
  params+=("CheckpointEncryptionKeyArn=$encryption_key")
  append_outputs params "$foundation" \
    CheckpointEndpointId=S3EndpointId \
    WorkerRoleName=WorkerTaskRoleName \
    PublisherRoleName=PublisherTaskRoleName

  stack_deploy "$cluster-artifacts" artifacts "" "${params[@]}" --capabilities CAPABILITY_IAM
}

validate_inputs() {
  local release_list='^[a-f0-9]{64}(,[a-f0-9]{64})*$'
  local publication_target='^[0-9]+:[^/:[:space:]]+/[^/:[:space:]]+:[^:[:space:]]+$'
  local image='^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/.+@sha256:[0-9a-f]{64}$'

  [[ ${FORGE_WEB_IMAGE_URI:-} =~ $image ]] || die "Invalid FORGE_WEB_IMAGE_URI"
  [[ ${FORGE_WORKER_IMAGE_URI:-} =~ $image ]] || die "Invalid FORGE_WORKER_IMAGE_URI"
  [[ ${FORGE_CERTIFICATE_ARN:-} == arn:aws:acm:"$AWS_REGION":*:certificate/* ]] || die "Invalid FORGE_CERTIFICATE_ARN"
  [[ ${FORGE_DOMAIN_NAME:-} =~ ^[a-zA-Z0-9.-]+\.[a-zA-Z]+$ ]] || die "Invalid FORGE_DOMAIN_NAME"
  [[ ${FORGE_APPROVED_RELEASES:-} =~ $release_list ]] || die "Invalid FORGE_APPROVED_RELEASES"
  [[ ${FORGE_PUBLICATION_TARGET:-} =~ $publication_target ]] || die "Invalid FORGE_PUBLICATION_TARGET"

  models=${FORGE_MODELS:-opencode:mimo-v2.6-flash}
  models=$(jq -ersR 'split(",") | map(gsub("^\\s+|\\s+$";"")) |
    if all(.[]; test("^(hoonify|opencode):[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$"))
    then join(",") else error("Invalid FORGE_MODELS") end' <<<"$models")
}

provider_secret() {
  local provider=$1 key=$2 arn metadata
  arn=$(output "$foundation" "$key") || return 1
  metadata=$(aws ssm describe-parameters --parameter-filters "Key=Name,Option=Equals,Values=${arn##*:parameter}" \
    --query Parameters --output json) || die "Failed to inspect secret $arn"
  # Saved sessions may still use providers removed from the picker.
  if jq -e 'length == 1 and .[0].Type == "SecureString"' <<<"$metadata" >/dev/null; then
    echo "$arn"
  elif ! jq -e '. == []' <<<"$metadata" >/dev/null; then
    die "Invalid secret metadata for $arn"
  elif [[ ,$models == *,"$provider":* ]]; then
    die "Missing required value: $key"
  fi
}

desired_count() {
  local count
  count=${2:-$(jq -r --arg key "$1" '.params[$key] // "1"' <<<"$compute")}
  [[ $count =~ ^[0-9]$ && $count -le $3 ]] || die "Invalid $1"
  echo "$count"
}

prepare_compute() {
  local artifacts hoonify opencode web_count worker_count publisher_count
  artifacts=$(stack "$cluster-artifacts")
  hoonify=$(provider_secret hoonify HoonifyApiKeySecretArn)
  opencode=$(provider_secret opencode OpenCodeApiKeySecretArn)
  web_count=$(desired_count WebDesiredCount "${FORGE_WEB_COUNT:-}" 4)
  worker_count=$(desired_count WorkerDesiredCount "${FORGE_WORKER_COUNT:-}" 4)
  publisher_count=$(desired_count PublisherDesiredCount "${FORGE_PUBLISHER_COUNT:-}" 2)

  compute_params=(
    "EnvironmentName=$env_name"
    "DomainName=$FORGE_DOMAIN_NAME"
    "CertificateArn=$FORGE_CERTIFICATE_ARN"
    "GithubAppSlug=${FORGE_GITHUB_APP_SLUG:-forge-ai-swe}"
    "PublicationTarget=$FORGE_PUBLICATION_TARGET"
    "ApprovedRunnerReleases=$FORGE_APPROVED_RELEASES"

    "WebImageUri=$FORGE_WEB_IMAGE_URI"
    "WorkerImageUri=$FORGE_WORKER_IMAGE_URI"
    "WebDesiredCount=$web_count"
    "WorkerDesiredCount=$worker_count"
    "PublisherDesiredCount=$publisher_count"

    "ModelCatalog=$models"
    "HoonifyApiKeySecretArn=$hoonify"
    "OpenCodeApiKeySecretArn=$opencode"
  )

  [[ -z ${FORGE_WORKER_AUTO_SCALING:-} ]] || compute_params+=("WorkerAutoScaling=$FORGE_WORKER_AUTO_SCALING")
  [[ -z ${FORGE_WORKER_CONCURRENCY:-} ]] || compute_params+=("WorkerConcurrency=$FORGE_WORKER_CONCURRENCY")
  [[ -z ${FORGE_MAX_SANDBOXES_PER_RUNNER:-} ]] || compute_params+=("MaxSandboxesPerRunner=$FORGE_MAX_SANDBOXES_PER_RUNNER")
  [[ -z ${FORGE_REDIS_TRANSIT_MODE:-} ]] || compute_params+=("RedisTransitMode=$FORGE_REDIS_TRANSIT_MODE")

  append_outputs compute_params "$artifacts" \
    CheckpointBucketName CheckpointKmsKeyArn=CheckpointKeyArn

  append_outputs compute_params "$foundation" \
    VpcId PrivateRouteTableId PublicSubnets AppSubnets RunnerApiPort \
    AlbSecurityGroupId WebSecurityGroupId WorkerSecurityGroupId PublisherSecurityGroupId \
    ExecutionRoleArn=EcsExecutionRoleArn WebTaskRoleArn WorkerTaskRoleArn \
    PublisherTaskRoleArn MigrationTaskRoleArn

  append_outputs compute_params "$foundation" \
    NextAuthSecretArn DatabaseUrlSecretArn GoogleClientIdSecretArn GoogleClientSecretArn \
    GithubAppIdSecretArn GithubAppPrivateKeySecretArn GithubAppClientIdSecretArn \
    GithubAppClientSecretArn GithubWebhookSecretArn \
    RunnerCaSecretArn RunnerClientCertSecretArn RunnerClientKeySecretArn RunnerDrainKeySecretArn WorkerEd25519KeySecretArn
}

apply_compute() {
  stack_deploy "$cluster-compute" compute "$role" "${compute_params[@]}" "StartServices=$1"
}

deploy_compute() {
  if [[ $compute == null ]]; then
    apply_compute false
    compute=$(stack "$cluster-compute")
    migration=$(output "$compute" MigrationTaskDefinitionArn)
  else
    register_migration
  fi
  run_private_task "$cluster" "$foundation" migration "$migration" MigrationSecurityGroupId
  apply_compute true
}

register_migration() {
  local definition
  definition=$(aws ecs describe-task-definition --task-definition "$migration" \
    --query taskDefinition --output json | jq -ec --arg image "$FORGE_WORKER_IMAGE_URI" '
    del(.taskDefinitionArn,.revision,.status,.requiresAttributes,.compatibilities,
        .registeredAt,.registeredBy,.deregisteredAt) |
    select(any(.containerDefinitions[]; .name == "migration")) |
    (.containerDefinitions[] | select(.name == "migration")).image = $image')
  migration=$(aws ecs register-task-definition --cli-input-json "$definition" \
    --query taskDefinition.taskDefinitionArn --output text)
}

deploy_monitoring() {
  local group redis web worker publisher
  local params=(
    "EnvironmentName=$env_name"
    "AlarmEmail=${FORGE_ALARM_EMAIL:-}"
    "AsgName=$cluster-runners"
  )
  append_outputs params "$compute" LoadBalancerArnSuffix TargetGroupArnSuffix ClusterName

  web=$(output "$compute" WebServiceName)
  worker=$(output "$compute" WorkerServiceName)
  publisher=$(output "$compute" PublisherServiceName)
  params+=("ServiceNames=$web,$worker,$publisher")

  group=$(output "$compute" RedisReplicationGroupId)
  redis=$(aws elasticache describe-replication-groups --replication-group-id "$group" \
    --query "ReplicationGroups[0].MemberClusters[0]" --output text)
  require_value RedisClusterId "$redis"
  params+=("RedisClusterId=$redis")
  stack_deploy "$cluster-monitoring" monitoring "$role" "${params[@]}"
}

main "$@"

