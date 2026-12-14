#!/usr/bin/env bash
# Deploys the Forge staging compute and monitoring stacks.
#
# Prerequisites (one-time, manual):
#   1. Deploy foundation.yaml and artifacts.yaml (see README.md).
#   2. Populate the application secrets listed in foundation outputs.
#   3. Issue an ACM certificate for FORGE_DOMAIN_NAME and set FORGE_CERTIFICATE_ARN.
#   4. Build and push the web/worker images; pass their digest URIs as
#      FORGE_WEB_IMAGE_URI / FORGE_WORKER_IMAGE_URI.
#
# Usage: FORGE_WEB_IMAGE_URI=... FORGE_WORKER_IMAGE_URI=... \
#          FORGE_CERTIFICATE_ARN=... FORGE_DOMAIN_NAME=... \
#          FORGE_APPROVED_RELEASES=<sha256,...> \
#        ./deploy-staging.sh [compute|monitoring|all]
set -euo pipefail

AWS_REGION="${AWS_REGION:-ap-southeast-2}"
ENV_NAME="${FORGE_ENV:-staging}"
TARGET="${1:-all}"

FOUNDATION="forge-${ENV_NAME}-foundation"
ARTIFACTS="forge-${ENV_NAME}-artifacts"
COMPUTE="forge-${ENV_NAME}-compute"
MONITORING="forge-${ENV_NAME}-monitoring"

out() {
  aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}

need() {
  local name=$1 value=$2
  if [ -z "$value" ] || [ "$value" = "None" ]; then
    echo "Missing required value: $name" >&2
    exit 1
  fi
}

deploy_compute() {
  local models="${FORGE_MODELS:-opencode:mimo-v2.6-flash}" hoonify_arn='' opencode_arn=''
  local foundation_out="${FOUNDATION}"
  f() { out "$foundation_out" "$1"; }

  models=${models//[[:space:]]/}
  # Route rules mirror parseModel in packages/db/model-catalog.ts so a catalog
  # the application rejects can never reach the tasks.
  [[ "$models" =~ ^(hoonify|opencode):[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}(,(hoonify|opencode):[A-Za-z0-9][A-Za-z0-9._:/-]{0,159})*$ ]] || {
    echo "Invalid FORGE_MODELS for this ECS deployment" >&2
    exit 1
  }
  # Saved sessions keep their provider route after the picker catalog changes,
  # so inject every populated provider secret the foundation supplies, not only
  # the providers in FORGE_MODELS. Secrets Manager secrets start unpopulated
  # and ECS refuses to start a task whose secret has no AWSCURRENT version, so
  # unpopulated secrets must be omitted entirely. A failed lookup is not proof
  # of an empty secret: abort rather than risk dropping a working credential.
  secret_populated() {
    local arn=$1 stages status
    [ -n "$arn" ] || return 1
    if ! stages=$(aws secretsmanager describe-secret --region "$AWS_REGION" \
        --secret-id "$arn" --query 'VersionIdsToStages' --output json); then
      echo "Failed to inspect secret $arn" >&2
      exit 1
    fi
    jq -e '(. // {}) | to_entries | any(.value | index("AWSCURRENT"))' \
      <<<"$stages" >/dev/null
    status=$?
    if [ "$status" -eq 1 ]; then
      return 1
    fi
    if [ "$status" -ne 0 ]; then
      echo "Failed to inspect secret $arn" >&2
      exit 1
    fi
    return 0
  }
  hoonify_arn=$(f HoonifyApiKeySecretArn)
  opencode_arn=$(f OpenCodeApiKeySecretArn)
  [ "$hoonify_arn" = None ] && hoonify_arn=''
  [ "$opencode_arn" = None ] && opencode_arn=''
  secret_populated "$hoonify_arn" || hoonify_arn=''
  secret_populated "$opencode_arn" || opencode_arn=''
  if [[ ",$models" == *,hoonify:* ]]; then
    need HoonifyApiKeySecretArn "$hoonify_arn"
  fi
  if [[ ",$models" == *,opencode:* ]]; then
    need OpenCodeApiKeySecretArn "$opencode_arn"
  fi

  # Stack resource changes run as the scoped CloudFormation service role when
  # the foundation stack provides one; otherwise they run as the caller.
  local cfn_role_arn role_args=()
  cfn_role_arn=$(f CloudFormationDeployRoleArn)
  if [ -n "$cfn_role_arn" ] && [ "$cfn_role_arn" != "None" ]; then
    role_args=(--role-arn "$cfn_role_arn")
  fi

  local web_image="${FORGE_WEB_IMAGE_URI:-}"
  local worker_image="${FORGE_WORKER_IMAGE_URI:-}"
  local cert_arn="${FORGE_CERTIFICATE_ARN:-}"
  local domain="${FORGE_DOMAIN_NAME:-}"
  local approved="${FORGE_APPROVED_RELEASES:-}"
  local publication="${FORGE_PUBLICATION_TARGET:-}"

  need FORGE_WEB_IMAGE_URI "$web_image"
  need FORGE_WORKER_IMAGE_URI "$worker_image"
  need FORGE_CERTIFICATE_ARN "$cert_arn"
  need FORGE_DOMAIN_NAME "$domain"
  need FORGE_APPROVED_RELEASES "$approved"

  local checkpoint_bucket checkpoint_kms
  checkpoint_bucket=$(out "$ARTIFACTS" CheckpointBucketName)
  checkpoint_kms=$(out "$ARTIFACTS" CheckpointKeyArn)
  need artifacts.CheckpointBucketName "$checkpoint_bucket"
  need artifacts.CheckpointKeyArn "$checkpoint_kms"

  local bootstrap=false stack_status
  local stack_error
  stack_error=$(mktemp)
  if stack_status=$(aws cloudformation describe-stacks --region "$AWS_REGION" \
      --stack-name "$COMPUTE" --query 'Stacks[0].StackStatus' --output text 2>"$stack_error"); then
    if [ "$stack_status" = ROLLBACK_COMPLETE ]; then
      rm -f "$stack_error"
      echo "$COMPUTE is ROLLBACK_COMPLETE; review and delete the failed empty stack before retrying." >&2
      exit 1
    fi
  elif grep -q 'does not exist' "$stack_error"; then
    bootstrap=true
  else
    cat "$stack_error" >&2
    rm -f "$stack_error"
    exit 1
  fi
  rm -f "$stack_error"

  # On an existing stack, migrate with the new worker image before replacing
  # running services. On the first deploy, create services at zero tasks first.
  if [ "$bootstrap" = false ]; then
    local migration_definition
    migration_definition=$(aws ecs describe-task-definition --region "$AWS_REGION" \
      --task-definition "$(out "$COMPUTE" MigrationTaskDefinitionArn)" \
      --query taskDefinition --output json | jq --arg image "$worker_image" \
      'del(.taskDefinitionArn,.revision,.status,.requiresAttributes,.compatibilities,.registeredAt,.registeredBy,.deregisteredAt) |
       .containerDefinitions[0].image = $image')
    migration_definition=$(aws ecs register-task-definition --region "$AWS_REGION" \
      --cli-input-json "$migration_definition" --query taskDefinition.taskDefinitionArn --output text)
    run_migrations "$migration_definition"
  fi

  deploy_compute_stack() {
    aws cloudformation deploy --region "$AWS_REGION" \
      --stack-name "$COMPUTE" \
      --template-file "$(dirname "$0")/compute.yaml" \
      --capabilities CAPABILITY_NAMED_IAM \
      "${role_args[@]}" \
      --no-fail-on-empty-changeset \
      --parameter-overrides \
        EnvironmentName="$ENV_NAME" \
        VpcId="$(f VpcId)" \
        PublicSubnets="$(f PublicSubnets)" \
        AppSubnets="$(f AppSubnets)" \
        AlbSecurityGroupId="$(f AlbSecurityGroupId)" \
        WebSecurityGroupId="$(f WebSecurityGroupId)" \
        WorkerSecurityGroupId="$(f WorkerSecurityGroupId)" \
        PublisherSecurityGroupId="$(f PublisherSecurityGroupId)" \
        CertificateArn="$cert_arn" \
        DomainName="$domain" \
        WebImageUri="$web_image" \
        WorkerImageUri="$worker_image" \
        CheckpointBucketName="$checkpoint_bucket" \
        CheckpointKmsKeyArn="$checkpoint_kms" \
        RunnerFleetTagKey=tag:ForgeFleet \
        RunnerFleetTagValue="$ENV_NAME" \
        RunnerApiPort=9443 \
        ApprovedRunnerReleases="$approved" \
        NextAuthSecretArn="$(f NextAuthSecretArn)" \
        DatabaseUrlSecretArn="$(f DatabaseUrlSecretArn)" \
        GoogleClientIdSecretArn="$(f GoogleClientIdSecretArn)" \
        GoogleClientSecretArn="$(f GoogleClientSecretArn)" \
        GithubAppIdSecretArn="$(f GithubAppIdSecretArn)" \
        GithubAppPrivateKeySecretArn="$(f GithubAppPrivateKeySecretArn)" \
        GithubAppClientIdSecretArn="$(f GithubAppClientIdSecretArn)" \
        GithubAppClientSecretArn="$(f GithubAppClientSecretArn)" \
        GithubWebhookSecretArn="$(f GithubWebhookSecretArn)" \
        ModelCatalog="$models" \
        HoonifyApiKeySecretArn="$hoonify_arn" \
        OpenCodeApiKeySecretArn="$opencode_arn" \
        RunnerCaSecretArn="$(f RunnerCaSecretArn)" \
        RunnerClientCertSecretArn="$(f RunnerClientCertSecretArn)" \
        RunnerClientKeySecretArn="$(f RunnerClientKeySecretArn)" \
        WorkerEd25519KeySecretArn="$(f WorkerEd25519KeySecretArn)" \
        ExecutionRoleArn="$(f EcsExecutionRoleArn)" \
        WebTaskRoleArn="$(f WebTaskRoleArn)" \
        WorkerTaskRoleArn="$(f WorkerTaskRoleArn)" \
        PublisherTaskRoleArn="$(f PublisherTaskRoleArn)" \
        MigrationTaskRoleArn="$(f MigrationTaskRoleArn)" \
        PublicationTarget="$publication" \
        WebDesiredCount="$1" \
        WorkerDesiredCount="$2" \
        PublisherDesiredCount="$3"
  }

  if [ "$bootstrap" = true ]; then
    deploy_compute_stack 0 0 0
    run_migrations "$(out "$COMPUTE" MigrationTaskDefinitionArn)"
  fi
  deploy_compute_stack 1 1 1

  echo "Compute stack deployed: $COMPUTE"
}

run_migrations() {
  local definition=$1 network result task exit_code
  network=$(jq -n --arg subnets "$(out "$FOUNDATION" AppSubnets)" \
    --arg group "$(out "$FOUNDATION" MigrationSecurityGroupId)" \
    '{awsvpcConfiguration:{subnets:($subnets|split(",")),securityGroups:[$group],assignPublicIp:"DISABLED"}}')
  result=$(aws ecs run-task --region "$AWS_REGION" --cluster "forge-${ENV_NAME}" \
    --launch-type FARGATE --task-definition "$definition" \
    --network-configuration "$network" --output json)
  if ! jq -e '(.failures | length) == 0 and (.tasks | length) == 1' <<<"$result" >/dev/null; then
    echo "Migration task could not start: $result" >&2
    exit 1
  fi
  task=$(jq -r '.tasks[0].taskArn' <<<"$result")
  aws ecs wait tasks-stopped --region "$AWS_REGION" --cluster "forge-${ENV_NAME}" --tasks "$task"
  result=$(aws ecs describe-tasks --region "$AWS_REGION" --cluster "forge-${ENV_NAME}" \
    --tasks "$task" --output json)
  exit_code=$(jq -r '.tasks[0].containers[] | select(.name == "migration") | .exitCode' <<<"$result")
  if [ "$exit_code" != 0 ]; then
    echo "Database migration failed: $result" >&2
    exit 1
  fi
  echo "Database migrations completed: $task"
}

deploy_monitoring() {
  local alb_suffix cluster web worker publisher asg db redis_rg

  alb_suffix=$(aws elbv2 describe-load-balancers --region "$AWS_REGION" \
    --names "forge-${ENV_NAME}" --query 'LoadBalancers[0].LoadBalancerArn' --output text \
    | sed 's/.*loadbalancer\///')
  cluster="forge-${ENV_NAME}"
  # ECS service names are unprefixed in compute.yaml
  web="web"
  worker="worker"
  publisher="publisher"
  asg="forge-${ENV_NAME}-runners"
  db=$(aws rds describe-db-instances --region "$AWS_REGION" \
    --query "DBInstances[?contains(DBInstanceIdentifier,'forge')].DBInstanceIdentifier | [0]" --output text)
  [ "$db" = "None" ] && db=none
  redis_rg=$(aws elasticache describe-replication-groups --region "$AWS_REGION" \
    --query "ReplicationGroups[?contains(ReplicationGroupId,'forge')].ReplicationGroupId | [0]" --output text)

  local cfn_role_arn role_args=()
  cfn_role_arn=$(out "$FOUNDATION" CloudFormationDeployRoleArn)
  if [ -n "$cfn_role_arn" ] && [ "$cfn_role_arn" != "None" ]; then
    role_args=(--role-arn "$cfn_role_arn")
  fi

  aws cloudformation deploy --region "$AWS_REGION" \
    --stack-name "$MONITORING" \
    --template-file "$(dirname "$0")/monitoring.yaml" \
    "${role_args[@]}" \
    --no-fail-on-empty-changeset \
    --parameter-overrides \
      EnvironmentName="$ENV_NAME" \
      AlarmEmail="${FORGE_ALARM_EMAIL:-}" \
      LoadBalancerArnSuffix="$alb_suffix" \
      ClusterName="$cluster" \
      WebServiceName="$web" \
      WorkerServiceName="$worker" \
      PublisherServiceName="$publisher" \
      AsgName="$asg" \
      DbInstanceIdentifier="$db" \
      RedisReplicationGroupId="$redis_rg"

  echo "Monitoring stack deployed: $MONITORING"
}

case "$TARGET" in
  compute) deploy_compute ;;
  monitoring) deploy_monitoring ;;
  all) deploy_compute; deploy_monitoring ;;
  *) echo "Usage: $0 [compute|monitoring|all]" >&2; exit 2 ;;
esac
