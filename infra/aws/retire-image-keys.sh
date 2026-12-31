#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

account=$(aws sts get-caller-identity --query Account --output text)
[[ $account =~ ^[0-9]{12}$ && $account == "$FORGE_STAGING_ACCOUNT" ]] || die "Wrong staging account"
[[ $(stack forge-staging-compute optional) == null ]] || die "Stop staging first"
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names forge-staging-runners --output json |
  jq -e '.AutoScalingGroups | all(.DesiredCapacity == 0 and .Instances == [])' >/dev/null ||
  die "Runners still present"

bucket=(--bucket "${FORGE_GUEST_BUCKET_NAME:?}" --expected-bucket-owner "$account" --output json)
aws s3api list-object-versions "${bucket[@]}" |
  jq -e '(.Versions // []) == [] and (.DeleteMarkers // []) == []' >/dev/null ||
  die "Guest bucket still contains versions or delete markers"
aws s3api list-multipart-uploads "${bucket[@]}" |
  jq -e '(.Uploads // []) == []' >/dev/null || die "Guest uploads in progress"

keys=("${FORGE_GUEST_KMS_KEY_ARN:?}" "${FORGE_RUNNER_EBS_KEY_ARN:?}")
[[ ${keys[0]} != "${keys[1]}" ]] || die "Expected distinct image keys"
pending=()
for key in "${keys[@]}"; do
  [[ $key == "arn:aws:kms:$AWS_REGION:$account:key/"* ]] || die "Wrong key region or account"
  state=$(aws kms describe-key --key-id "$key" --output json |
    jq -er --arg key "$key" '.KeyMetadata | select(.Arn == $key and .KeyManager == "CUSTOMER"
      and .MultiRegion == false and .KeyUsage == "ENCRYPT_DECRYPT") | .KeyState')
  case $state in
    Enabled|Disabled) pending+=("$key") ;;
    PendingDeletion) ;;
    *) die "Unexpected key state $state" ;;
  esac
  aws ec2 describe-volumes --output json |
    jq -e --arg key "$key" '.Volumes | all(.KmsKeyId != $key)' >/dev/null || die "Volume still uses $key"
  aws ec2 describe-snapshots --owner-ids self --output json |
    jq -e --arg key "$key" '.Snapshots | all(.KmsKeyId != $key)' >/dev/null || die "Snapshot still uses $key"
done

for key in "${pending[@]}"; do
  aws kms schedule-key-deletion --key-id "$key" --pending-window-in-days 30
done
