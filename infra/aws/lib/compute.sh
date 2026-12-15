#!/usr/bin/env bash

validate_inputs() {
  local image='^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/.+@sha256:[0-9a-f]{64}$'
  [[ ${FORGE_WEB_IMAGE_URI:-} =~ $image ]] || die "Invalid FORGE_WEB_IMAGE_URI"
  [[ ${FORGE_WORKER_IMAGE_URI:-} =~ $image ]] || die "Invalid FORGE_WORKER_IMAGE_URI"
  [[ ${FORGE_CERTIFICATE_ARN:-} == arn:aws:acm:"$AWS_REGION":*:certificate/* ]] || die "Invalid FORGE_CERTIFICATE_ARN"
  [[ ${FORGE_DOMAIN_NAME:-} =~ ^[a-zA-Z0-9.-]+\.[a-zA-Z]+$ ]] || die "Invalid FORGE_DOMAIN_NAME"
  [[ ${FORGE_APPROVED_RELEASES:-} =~ ^[a-f0-9]{64}(,[a-f0-9]{64})*$ ]] || die "Invalid FORGE_APPROVED_RELEASES"
  [[ ${FORGE_PUBLICATION_TARGET:-} =~ ^[0-9]+:[^/:[:space:]]+/[^/:[:space:]]+:[^:[:space:]]+$ ]] || die "Invalid FORGE_PUBLICATION_TARGET"

  models=${FORGE_MODELS:-opencode:mimo-v2.6-flash}
  models=$(jq -ersR 'split(",") | map(gsub("^\\s+|\\s+$";"")) |
    if all(.[]; test("^(hoonify|opencode):[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$"))
    then join(",") else error("Invalid FORGE_MODELS") end' <<<"$models")
}

provider_secret() {
  local provider=$1 key=$2 arn stages populated
  arn=$(output "$foundation" "$key") || return 1
  stages=$(aws secretsmanager describe-secret --secret-id "$arn" \
    --query VersionIdsToStages --output json) || die "Failed to inspect secret $arn"
  populated=$(jq -r '(. // {}) | any(.[]; index("AWSCURRENT") != null)' <<<"$stages")
  # Saved sessions may still use providers removed from the picker.
  if [[ $populated == true ]]; then
    echo "$arn"
  elif [[ $populated != false ]]; then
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
  local artifacts key value hoonify opencode bucket kms
  artifacts=$(stack "$cluster-artifacts")
  bucket=$(output "$artifacts" CheckpointBucketName)
  kms=$(output "$artifacts" CheckpointKeyArn)
  hoonify=$(provider_secret hoonify HoonifyApiKeySecretArn)
  opencode=$(provider_secret opencode OpenCodeApiKeySecretArn)
  web_count=$(desired_count WebDesiredCount "${FORGE_WEB_COUNT:-}" 4)
  worker_count=$(desired_count WorkerDesiredCount "${FORGE_WORKER_COUNT:-}" 4)
  publisher_count=$(desired_count PublisherDesiredCount "${FORGE_PUBLISHER_COUNT:-}" 2)

  compute_params=(
    "WebDesiredCount=$web_count" "WorkerDesiredCount=$worker_count" "PublisherDesiredCount=$publisher_count"
    "EnvironmentName=$env_name" "CertificateArn=$FORGE_CERTIFICATE_ARN"
    "DomainName=$FORGE_DOMAIN_NAME" "ApprovedRunnerReleases=$FORGE_APPROVED_RELEASES"
    "WebImageUri=$FORGE_WEB_IMAGE_URI" "WorkerImageUri=$FORGE_WORKER_IMAGE_URI"
    "CheckpointBucketName=$bucket" "CheckpointKmsKeyArn=$kms"
    "ModelCatalog=$models" "HoonifyApiKeySecretArn=$hoonify" "OpenCodeApiKeySecretArn=$opencode"
    "PublicationTarget=$FORGE_PUBLICATION_TARGET" "GithubAppSlug=${FORGE_GITHUB_APP_SLUG:-forge-ai-swe}"
  )
  for key in VpcId PublicSubnets AppSubnets AlbSecurityGroupId WebSecurityGroupId \
      WorkerSecurityGroupId PublisherSecurityGroupId RunnerApiPort NextAuthSecretArn \
      DatabaseUrlSecretArn GoogleClientIdSecretArn GoogleClientSecretArn GithubAppIdSecretArn \
      GithubAppPrivateKeySecretArn GithubAppClientIdSecretArn GithubAppClientSecretArn \
      GithubWebhookSecretArn RunnerCaSecretArn RunnerClientCertSecretArn RunnerClientKeySecretArn \
      WorkerEd25519KeySecretArn EcsExecutionRoleArn WebTaskRoleArn WorkerTaskRoleArn \
      PublisherTaskRoleArn MigrationTaskRoleArn; do
    value=$(output "$foundation" "$key")
    compute_params+=("${key#Ecs}=$value")
  done
  prepare_migration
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
  run_migrations
  apply_compute true
}
