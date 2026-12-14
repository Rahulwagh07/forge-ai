#!/usr/bin/env bash
# Deploy a pinned runner release without rebuilding application images.
set -euo pipefail
export AWS_PAGER=""

DIR=$(cd "$(dirname "$0")" && pwd)
RELEASE=${1:-"$DIR/staging-runner-release.json"}
AWS_REGION=${AWS_REGION:-ap-southeast-2}
ENV_NAME=$(jq -er '.EnvironmentName' "$RELEASE")
STACK="forge-${ENV_NAME}-runners"
FOUNDATION="forge-${ENV_NAME}-foundation"
DESIRED=${FORGE_RUNNER_COUNT:-1}
[[ "$DESIRED" =~ ^[1-4]$ ]] || { echo 'FORGE_RUNNER_COUNT must be 1-4' >&2; exit 1; }

# Fetch outputs once rather than making a separate API request per parameter.
foundation=$(aws cloudformation describe-stacks --region "$AWS_REGION" \
  --stack-name "$FOUNDATION" --query 'Stacks[0].Outputs' --output json)
out() {
  jq -er --arg key "$1" '.[] | select(.OutputKey == $key) | .OutputValue' <<<"$foundation"
}
bootstrap=$(sha256sum "$DIR/runner-bootstrap.sh" | cut -d' ' -f1)
mapfile -t release_parameters < <(jq -r \
  'to_entries[] | select(.key != "ApprovedRunnerRelease") | "\(.key)=\(.value)"' "$RELEASE")
parameters=(
  "${release_parameters[@]}"
  "BootstrapScriptSha256=$bootstrap"
  "RunnerSubnets=$(out RunnerSubnets)"
  "RunnerSecurityGroupId=$(out RunnerSecurityGroupId)"
  "RunnerRoleName=$(out RunnerTaskRoleName)"
  "RunnerInstanceProfileName=$(out RunnerInstanceProfileName)"
  "RunnerTlsCaSecretArn=$(out RunnerCaSecretArn)"
  "RunnerServerCertSecretArn=$(out RunnerServerCertSecretArn)"
  "RunnerServerKeySecretArn=$(out RunnerServerKeySecretArn)"
  "WorkerSigningPubSecretArn=$(out WorkerSigningPubSecretArn)"
  "RunnerDrainPubSecretArn=$(out RunnerDrainPubSecretArn)"
)

deploy() {
  local role_arguments=()
  if [ -n "${FORGE_RUNNER_DEPLOY_ROLE_ARN:-}" ]; then
    role_arguments=(--role-arn "$FORGE_RUNNER_DEPLOY_ROLE_ARN")
  fi
  aws cloudformation deploy --region "$AWS_REGION" --stack-name "$STACK" \
    --template-file "$DIR/runners.yaml" --capabilities CAPABILITY_NAMED_IAM \
    "${role_arguments[@]}" \
    --no-fail-on-empty-changeset --parameter-overrides "${parameters[@]}" \
    FleetMinSize=0 FleetMaxSize=4 "FleetDesiredSize=$1"
}

# The foundation template grants this same private endpoint access. Repair older
# foundations before launching runners so secret retrieval cannot time out.
endpoint_group=$(aws cloudformation describe-stack-resource --region "$AWS_REGION" \
  --stack-name "$FOUNDATION" --logical-resource-id InterfaceEndpointSecurityGroup \
  --query StackResourceDetail.PhysicalResourceId --output text)
runner_group=$(out RunnerSecurityGroupId)
rules=$(aws ec2 describe-security-groups --region "$AWS_REGION" \
  --group-ids "$endpoint_group" --query 'SecurityGroups[0].IpPermissions' --output json)
if ! jq -e --arg group "$runner_group" \
    'any(.[]; .IpProtocol == "tcp" and .FromPort == 443 and .ToPort == 443 and any(.UserIdGroupPairs[]?; .GroupId == $group))' \
    <<<"$rules" >/dev/null; then
  aws ec2 authorize-security-group-ingress --region "$AWS_REGION" \
    --group-id "$endpoint_group" --protocol tcp --port 443 --source-group "$runner_group"
fi

# Read capacity before choosing whether the release bucket needs initial setup.
error_file=$(mktemp)
if current=$(aws autoscaling describe-auto-scaling-groups --region "$AWS_REGION" \
    --auto-scaling-group-names "forge-${ENV_NAME}-runners" \
    --query 'AutoScalingGroups[0].DesiredCapacity' --output text 2>"$error_file"); then
  [ "$current" != None ] || current=0
else
  cat "$error_file" >&2
  rm -f "$error_file"
  exit 1
fi
rm -f "$error_file"

error_file=$(mktemp)
if aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$STACK" \
    --query 'Stacks[0].StackStatus' --output text >/dev/null 2>"$error_file"; then
  stack_exists=true
elif grep -q 'does not exist' "$error_file"; then
  stack_exists=false
else
  cat "$error_file" >&2
  rm -f "$error_file"
  exit 1
fi
rm -f "$error_file"

if [ "$stack_exists" = false ]; then
  # Only a first-time stack creation needs zero capacity before the bucket exists.
  deploy 0
  bucket=$(aws cloudformation describe-stacks --region "$AWS_REGION" \
    --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='ReleaseBucketName'].OutputValue" --output text)
  aws s3 cp --region "$AWS_REGION" "$DIR/runner-bootstrap.sh" \
    "s3://$bucket/bootstrap/$bootstrap/runner-bootstrap.sh" --only-show-errors
  deploy "$DESIRED"
else
  # Existing stacks can upload first, even when their desired capacity is zero.
  bucket=$(aws cloudformation describe-stacks --region "$AWS_REGION" \
    --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='ReleaseBucketName'].OutputValue" --output text)
  aws s3 cp --region "$AWS_REGION" "$DIR/runner-bootstrap.sh" \
    "s3://$bucket/bootstrap/$bootstrap/runner-bootstrap.sh" --only-show-errors
  deploy "$current"

  if [ "$current" -gt 0 ]; then
    refresh_id=$(aws autoscaling start-instance-refresh --region "$AWS_REGION" \
      --auto-scaling-group-name "$STACK" \
      --preferences '{"MinHealthyPercentage":100,"MaxHealthyPercentage":200,"SkipMatching":false,"AutoRollback":true}' \
      --query InstanceRefreshId --output text)
    status=Pending
    deadline=$((SECONDS + ${FORGE_RUNNER_REFRESH_TIMEOUT_SECONDS:-1800}))
    while [ "$SECONDS" -lt "$deadline" ]; do
      status=$(aws autoscaling describe-instance-refreshes --region "$AWS_REGION" \
        --auto-scaling-group-name "$STACK" \
        --instance-refresh-ids "$refresh_id" \
        --query 'InstanceRefreshes[0].Status' --output text)
      case "$status" in
        Successful) break ;;
        Failed|Cancelled|RollbackFailed|RollbackSuccessful)
          echo "Runner instance refresh ended with status: $status" >&2
          exit 1
          ;;
      esac
      sleep "${FORGE_RUNNER_REFRESH_POLL_SECONDS:-15}"
    done
    if [ "$status" != Successful ]; then
      echo "Timed out waiting for runner instance refresh $refresh_id" >&2
      exit 1
    fi
  fi
  deploy "$DESIRED"
fi

expected_release=$(jq -er .ApprovedRunnerRelease "$RELEASE")
enrolled_count=0
all_enrolled=false
deadline=$((SECONDS + ${FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS:-1800}))
while [ "$SECONDS" -lt "$deadline" ]; do
  instance_ids=$(aws autoscaling describe-auto-scaling-groups --region "$AWS_REGION" \
    --auto-scaling-group-names "$STACK" \
    --query 'AutoScalingGroups[0].Instances[?LifecycleState==`InService`].InstanceId' \
    --output text)
  enrolled_count=0
  all_enrolled=true
  for instance_id in $instance_ids; do
    [ "$instance_id" != None ] || continue
    tags=$(aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$instance_id" \
      --query 'Reservations[0].Instances[0].Tags' --output json)
    enrolled_release=$(jq -r '[.[]? | select(.Key == "forge:enrolled-release") | .Value][0] // ""' <<<"$tags")
    enrolled_boot=$(jq -r '[.[]? | select(.Key == "forge:enrolled-boot-id") | .Value][0] // ""' <<<"$tags")
    if [ "$enrolled_release" = "$expected_release" ] && [ -n "$enrolled_boot" ]; then
      enrolled_count=$((enrolled_count + 1))
    else
      all_enrolled=false
    fi
  done
  if [ "$all_enrolled" = true ] && [ "$enrolled_count" -eq "$DESIRED" ]; then
    break
  fi
  sleep "${FORGE_RUNNER_ENROLLMENT_POLL_SECONDS:-15}"
done
if [ "$all_enrolled" != true ] || [ "$enrolled_count" -ne "$DESIRED" ]; then
  echo "Timed out waiting for $DESIRED runners to enroll release $expected_release" >&2
  exit 1
fi
echo "Runner fleet deployed: $STACK; approved release enrolled on $enrolled_count runners"
