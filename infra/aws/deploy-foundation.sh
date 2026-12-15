#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

: "${FORGE_TEMPLATE_BUCKET:?Set the regional S3 bucket for nested templates}"
: "${FORGE_AVAILABILITY_ZONES:?Set two comma-separated availability zones}"
: "${FORGE_GITHUB_REPOSITORY:?Set the GitHub owner/repository}"
env_name=${FORGE_ENV:-staging}
[[ $FORGE_AVAILABILITY_ZONES =~ ^([^,]+),([^,]+)$ && ${BASH_REMATCH[1]} != "${BASH_REMATCH[2]}" ]] ||
  die "Expected two distinct availability zones"

packaged=$(mktemp)
trap 'rm -f "$packaged"' EXIT
aws cloudformation package --template-file "$DIR/foundation.yaml" \
  --s3-bucket "$FORGE_TEMPLATE_BUCKET" --s3-prefix "forge/$env_name/foundation" \
  --output-template-file "$packaged"
aws cloudformation deploy --template-file "$packaged" --stack-name "forge-$env_name-foundation" \
  --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset --parameter-overrides \
  "EnvironmentName=$env_name" "AvailabilityZones=$FORGE_AVAILABILITY_ZONES" \
  "GithubRepository=$FORGE_GITHUB_REPOSITORY" "GithubOidcSubjectPrefix=${FORGE_GITHUB_OIDC_SUBJECT_PREFIX:-}" \
  "$@"
