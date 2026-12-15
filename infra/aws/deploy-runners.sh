#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"
source "$DIR/lib/release.sh"
source "$DIR/lib/fleet.sh"

main() {
  release=${1:-"$DIR/staging-runner-release.json"}
  desired=${FORGE_RUNNER_COUNT:-1}
  [[ $desired =~ ^[1-4]$ ]] || die "FORGE_RUNNER_COUNT must be 1-4"
  local value
  for value in "${FORGE_RUNNER_REFRESH_TIMEOUT_SECONDS:-1800}" "${FORGE_RUNNER_DRAIN_TIMEOUT_SECONDS:-1800}" \
      "${FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS:-1800}"; do
    [[ $value =~ ^(0|[1-9][0-9]*)$ ]] || die "Invalid runner timeout"
  done
  validate_release
  name="forge-$env_name-runners"
  foundation=$(stack "forge-$env_name-foundation")
  database=$(output "$foundation" DatabaseUrlSecretArn)
  db_url=$(aws secretsmanager get-secret-value --secret-id "$database" --query SecretString --output text)
  require_value DatabaseUrl "$db_url"
  runner_db <<<"SELECT 1;" >/dev/null

  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  prepare_release
  deploy_release
  roll_fleet
  echo "Runner fleet deployed: $name; approved release enrolled on $desired runners"
}

main "$@"
