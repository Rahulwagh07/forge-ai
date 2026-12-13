#!/usr/bin/env bash
# Deploys the Forge staging compute and monitoring stacks.
#
# Prerequisites (one-time, manual):
#   1. Deploy foundation.yaml, database.yaml, artifacts.yaml (see README.md).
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
  local foundation_out="${FOUNDATION}"
  f() { out "$foundation_out" "$1"; }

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

  aws cloudformation deploy --region "$AWS_REGION" \
    --stack-name "$COMPUTE" \
    --template-file "$(dirname "$0")/compute.yaml" \
    --capabilities CAPABILITY_NAMED_IAM \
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
      RedisUrlSecretArn="$(f RedisUrlSecretArn)" \
      GoogleClientIdSecretArn="$(f GoogleClientIdSecretArn)" \
      GoogleClientSecretArn="$(f GoogleClientSecretArn)" \
      GithubAppIdSecretArn="$(f GithubAppIdSecretArn)" \
      GithubAppPrivateKeySecretArn="$(f GithubAppPrivateKeySecretArn)" \
      GithubAppClientIdSecretArn="$(f GithubAppClientIdSecretArn)" \
      GithubAppClientSecretArn="$(f GithubAppClientSecretArn)" \
      GithubWebhookSecretArn="$(f GithubWebhookSecretArn)" \
      OpenCodeApiKeySecretArn="$(f OpenCodeApiKeySecretArn)" \
      RunnerCaSecretArn="$(f RunnerCaSecretArn)" \
      RunnerClientCertSecretArn="$(f RunnerClientCertSecretArn)" \
      RunnerClientKeySecretArn="$(f RunnerClientKeySecretArn)" \
      WorkerEd25519KeySecretArn="$(f WorkerEd25519KeySecretArn)" \
      ExecutionRoleArn="$(f EcsExecutionRoleArn)" \
      WebTaskRoleArn="$(f WebTaskRoleArn)" \
      WorkerTaskRoleArn="$(f WorkerTaskRoleArn)" \
      PublisherTaskRoleArn="$(f PublisherTaskRoleArn)" \
      MigrationTaskRoleArn="$(f MigrationTaskRoleArn)" \
      PublicationTarget="$publication"

  echo "Compute stack deployed: $COMPUTE"
}

deploy_monitoring() {
  local f() { out "$FOUNDATION" "$1"; }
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

  aws cloudformation deploy --region "$AWS_REGION" \
    --stack-name "$MONITORING" \
    --template-file "$(dirname "$0")/monitoring.yaml" \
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
