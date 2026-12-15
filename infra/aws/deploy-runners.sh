#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

validate_release() {
  jq -e '
    . as $r |
    (["EnvironmentName","AmiId","InstanceType","GuestBucketName","GuestBucketOwner",
      "GuestKmsKeyArn","GuestManifestVersion","GuestSignatureVersion"] as $fields |
      all($fields[]; $r[.] | type == "string" and test("^[a-zA-Z0-9_./:+@=-]+$"))) and
    (["GuestDigest","GuestKernelSha256","GuestRootfsSha256","GuestVerificationKey",
      "ApprovedRunnerRelease"] as $hashes |
      all($hashes[]; $r[.] | test("^[0-9a-f]{64}$"))) and
    (.EnvironmentName | test("^[a-z][a-z0-9-]{0,20}$")) and
    (.GuestBucketOwner | test("^[0-9]{12}$")) and
    ((.RunnerBinSha256 // "") | test("^$|^[0-9a-f]{64}$"))
  ' "$release" >/dev/null || die "Invalid runner release: $release"
  env_name=$(jq -r .EnvironmentName "$release")
  expected=$(jq -r .ApprovedRunnerRelease "$release")
  binary=$(jq -r '.RunnerBinSha256 // ""' "$release")
}

prepare_release() {
  local key value
  tar --sort=name --mtime=@0 --owner=0 --group=0 --mode=0644 -C "$DIR/runner" \
    -cf "$archive" bootstrap.sh ship-journal.sh forge-firecracker-enroll.service forge-journal.service
  digest=$(sha256sum "$archive" | cut -d' ' -f1)
  params=("BootstrapArchiveSha256=$digest" "RunnerBinSha256=$binary")
  for key in EnvironmentName AmiId InstanceType GuestBucketName GuestBucketOwner GuestKmsKeyArn \
      GuestManifestVersion GuestSignatureVersion GuestDigest GuestKernelSha256 GuestRootfsSha256 GuestVerificationKey; do
    value=$(jq -er --arg key "$key" '.[$key]' "$release")
    params+=("$key=$value")
  done
  local mapping
  for mapping in RunnerSubnets RunnerSecurityGroupId RunnerApiPort RunnerRoleName:RunnerTaskRoleName \
      RunnerInstanceProfileName RunnerTlsCaSecretArn:RunnerCaSecretArn RunnerServerCertSecretArn \
      RunnerServerKeySecretArn WorkerSigningPubSecretArn RunnerDrainPubSecretArn; do
    value=$(output "$foundation" "${mapping#*:}")
    params+=("${mapping%%:*}=$value")
  done
}

apply_release() {
  stack_deploy "$name" runners "${FORGE_RUNNER_DEPLOY_ROLE_ARN:-}" \
    "${params[@]}" --capabilities CAPABILITY_NAMED_IAM
}

deploy_release() {
  local previous bucket key deployed
  previous=$(stack "$name" optional)
  if [[ $previous == null ]]; then
    # Create the bucket with zero instances before the first upload.
    apply_release
    deployed=$(stack "$name")
  else
    deployed=$previous
  fi
  bucket=$(output "$deployed" ReleaseBucketName)
  if [[ -n $binary ]]; then
    key="runner-bin/$binary/forge-runner-bin.tar.gz"
    if [[ -n ${FORGE_RUNNER_ARCHIVE:-} ]]; then
      echo "$binary  $FORGE_RUNNER_ARCHIVE" | sha256sum --check --strict
      aws s3 cp "$FORGE_RUNNER_ARCHIVE" "s3://$bucket/$key" --only-show-errors
    else
      aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null ||
        die "Provide the pinned binary archive via FORGE_RUNNER_ARCHIVE"
    fi
  fi
  aws s3 cp "$archive" "s3://$bucket/bootstrap/$digest.tar" --only-show-errors
  if [[ $previous != null ]]; then
    apply_release
    deployed=$(stack "$name")
  fi
  version=$(output "$deployed" LaunchTemplateVersion)
  template=$(output "$deployed" LaunchTemplateId)
}

runner_db() {
  { printf '%s\n' "$db_url"; cat; } | docker run --rm -i postgres:16 sh -ec \
    'IFS= read -r url; exec psql "$url" -XqAt -v ON_ERROR_STOP=1 "$@"' sh "$@"
}

wait_for_capacity() {
  local target=$1 group deadline=$((SECONDS + ${FORGE_RUNNER_REFRESH_TIMEOUT_SECONDS:-1800}))
  while (( SECONDS < deadline )); do
    group=$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$name" \
      --query 'AutoScalingGroups[0]' --output json)
    capacity=$(jq -er '.DesiredCapacity' <<<"$group")
    if [[ $target == any || $capacity == "$target" ]] && jq -e '
      (.Instances | length) == .DesiredCapacity and
      all(.Instances[]; .LifecycleState == "InService" and .HealthStatus == "Healthy")
    ' <<<"$group" >/dev/null; then
      fleet=$(jq -ec --arg version "$version" --arg template "$template" '
        [.Instances[] | {id:.InstanceId,current:(.LaunchTemplate.Version == $version and
          .LaunchTemplate.LaunchTemplateId == $template)}] | sort_by(.id)
      ' <<<"$group")
      return
    fi
    sleep "${FORGE_RUNNER_REFRESH_POLL_SECONDS:-15}"
  done
  die "Timed out waiting for $name capacity"
}

wait_for_enrollment() {
  local ids=$1 count=$2 enrolled deadline=$((SECONDS + ${FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS:-1800}))
  while (( SECONDS < deadline )); do
    enrolled=$(runner_db -v ids="$ids" -v release="$expected" -v region="$AWS_REGION" < "$DIR/sql/enrollment.sql")
    if [[ $enrolled == "$count" ]]; then return; fi
    sleep "${FORGE_RUNNER_ENROLLMENT_POLL_SECONDS:-15}"
  done
  die "Timed out waiting for $ids to enroll release $expected"
}

drain_runner() {
  local id=$1 active deadline=$((SECONDS + ${FORGE_RUNNER_DRAIN_TIMEOUT_SECONDS:-1800}))
  [[ $id =~ ^i-[0-9a-f]+$ ]] || die "Invalid instance ID: $id"
  echo "Draining $id"
  while true; do
    active=$(runner_db -v instance="$id" < "$DIR/sql/drain.sql")
    if [[ $active == 0 ]]; then return; fi
    (( SECONDS < deadline )) || die "Timed out draining $id ($active unfinished attempts)"
    sleep 10
  done
}

roll_fleet() {
  local current count keep victim
  wait_for_capacity any
  while true; do
    current=$(jq -c '[.[] | select(.current) | .id]' <<<"$fleet")
    count=$(jq length <<<"$current")
    # Launch at most one extra host. Never ask Auto Scaling to select a victim.
    if (( count == 0 || (count < desired && capacity <= desired) )); then
      (( capacity < 5 )) || die "No surge slot available. Resolve the interrupted rollout first."
      aws autoscaling set-desired-capacity --auto-scaling-group-name "$name" \
        --desired-capacity "$((capacity + 1))"
      wait_for_capacity "$((capacity + 1))"
      continue
    fi
    if (( count > desired )); then count=$desired; fi
    keep=$(jq -r --argjson n "$count" '.[:$n] | join(" ")' <<<"$current")
    wait_for_enrollment "$keep" "$count"
    if (( capacity == desired && count == desired )); then return; fi

    victim=$(jq -er --arg keep "$keep" '
      ($keep | split(" ")) as $ids | [.[] | .id | select(. as $id | $ids | index($id) == null)][0]
    ' <<<"$fleet")
    drain_runner "$victim"
    wait_for_enrollment "$keep" "$count"
    aws autoscaling terminate-instance-in-auto-scaling-group --instance-id "$victim" \
      --should-decrement-desired-capacity >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$victim"
    runner_db -v instance="$victim" < "$DIR/sql/retire.sql"
    wait_for_capacity "$((capacity - 1))"
  done
}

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
