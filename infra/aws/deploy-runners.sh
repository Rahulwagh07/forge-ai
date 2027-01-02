#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

main() {
  local automatic=false shutdown=false
  case ${1:-} in
    --scale-in) automatic=true; shift ;;
    --shutdown) shutdown=true; shift ;;
  esac
  release=${1:-"$DIR/staging-runner-release.json"}
  desired=${FORGE_RUNNER_COUNT:-1}
  validate_settings
  env_name=$(jq -er '.EnvironmentName | select(test("^[a-z][a-z0-9-]{0,20}$"))' "$release")
  expected=$(jq -er '.ApprovedRunnerRelease | select(test("^[0-9a-f]{64}$"))' "$release")
  if [[ $automatic == false && $shutdown == false ]]; then load_release; fi

  cluster="forge-$env_name"
  name="$cluster-runners"
  foundation=$(stack "forge-$env_name-foundation")
  account=$(aws sts get-caller-identity --query Account --output text)
  [[ $account =~ ^[0-9]{12}$ ]] || die "Invalid AWS account"
  if [[ $shutdown == true ]]; then
    [[ $env_name == staging && $account == "${FORGE_SHUTDOWN_ACCOUNT:-}" ]] || die "Wrong shutdown target"
    source "$DIR/lib/shutdown.sh"
    shutdown_staging
    return
  fi
  if [[ $automatic == true ]]; then
    if [[ $(stack "$name" optional) != null ]]; then scale_in_idle_runner; fi
    return
  fi
  verify_runner_image "$release"
  check_database_access

  resume_alarm_notifications=false
  remove_failed_stack
  archive=$(mktemp)
  trap finish_rollout EXIT
  prepare_release
  deploy_release
  roll_fleet
  finish_rollout
  echo "Runner fleet deployed: $name; approved release enrolled on $desired runners"
}

remove_failed_stack() {
  local status
  if ! status=$(aws cloudformation describe-stacks --stack-name "$name" \
      --query 'Stacks[0].StackStatus' --output text 2>&1); then
    if [[ $status == *ValidationError*'does not exist'* ]]; then return; fi
    die "$status"
  fi
  if [[ $status != ROLLBACK_COMPLETE ]]; then return; fi

  aws cloudformation delete-stack --stack-name "$name"
  aws cloudformation wait stack-delete-complete --stack-name "$name"
}

finish_rollout() {
  trap - EXIT
  rm -f "$archive"
  if [[ $resume_alarm_notifications == true ]]; then
    aws autoscaling resume-processes --auto-scaling-group-name "$name" \
      --scaling-processes AlarmNotification
  fi
}

validate_settings() {
  [[ $desired =~ ^[1-4]$ ]] || die "FORGE_RUNNER_COUNT must be 1-4"

  if [[ -n ${FORGE_RUNNER_MAX_SIZE:-} ]]; then
    [[ $FORGE_RUNNER_MAX_SIZE =~ ^[2-5]$ ]] || die "FORGE_RUNNER_MAX_SIZE must be 2-5"
    (( desired < FORGE_RUNNER_MAX_SIZE )) || die "FORGE_RUNNER_COUNT must leave one ASG surge slot."
  fi

  local timeout
  for timeout in FORGE_RUNNER_REFRESH_TIMEOUT_SECONDS FORGE_RUNNER_DRAIN_TIMEOUT_SECONDS \
      FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS; do
    [[ ${!timeout:-1800} =~ ^(0|[1-9][0-9]*)$ ]] || die "Invalid $timeout"
  done
}

check_database_access() {
  local database
  database=$(output "$foundation" DatabaseUrlSecretArn)
  db_url=$(aws ssm get-parameter --name "$database" --with-decryption \
    --query Parameter.Value --output text)
  require_value DatabaseUrl "$db_url"
  runner_db <<<"SELECT 1;" >/dev/null
}

load_release() {
  local fields
  fields=$(jq -er '
    def checked($pattern):
      if type == "string" and test($pattern) then .
      else error("Invalid runner release field") end;

    def digest: checked("^[0-9a-f]{64}$");
    def identifier: checked("^[a-zA-Z0-9_./:+@=-]+$");

    {
      EnvironmentName: (.EnvironmentName | checked("^[a-z][a-z0-9-]{0,20}$")),
      AmiId: (.AmiId | identifier),
      InstanceType: (.InstanceType | identifier),
      RunnerBinSha256: (.RunnerBinSha256 // "" | checked("^$|^[0-9a-f]{64}$")),
      GuestManifestVersion: (.GuestManifestVersion | identifier),
      GuestSignatureVersion: (.GuestSignatureVersion | identifier),
      GuestDigest: (.GuestDigest | digest),
      GuestKernelSha256: (.GuestKernelSha256 | digest),
      GuestRootfsSha256: (.GuestRootfsSha256 | digest),
      GuestVerificationKey: (.GuestVerificationKey | digest)
    } | to_entries[] | "\(.key)=\(.value)"
  ' "$release") || die "Invalid runner release: $release"

  mapfile -t params <<<"$fields"

  local bucket=${FORGE_GUEST_BUCKET_NAME:-}
  local owner=${FORGE_GUEST_BUCKET_OWNER:-}
  local kms=${FORGE_GUEST_KMS_KEY_ARN:-}
  [[ $bucket =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || die "Invalid FORGE_GUEST_BUCKET_NAME"
  [[ $owner =~ ^[0-9]{12}$ ]] || die "Invalid FORGE_GUEST_BUCKET_OWNER"
  [[ $kms =~ ^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]+$ ]] || die "Invalid FORGE_GUEST_KMS_KEY_ARN"
  params+=("GuestBucketName=$bucket" "GuestBucketOwner=$owner" "GuestKmsKeyArn=$kms")

  binary=$(jq -r '.RunnerBinSha256 // ""' "$release")
}

prepare_release() {
  local digest
  tar --sort=name --mtime=@0 --owner=0 --group=0 --mode=0644 -C "$DIR/runner" \
    -cf "$archive" bootstrap.sh ship-journal.sh forge-firecracker-enroll.service forge-journal.service
  digest=$(sha256sum "$archive" | cut -d' ' -f1)
  bootstrap_key="bootstrap/$digest.tar"
  params+=("BootstrapArchiveSha256=$digest" "WarmCount=$desired")
  [[ -z ${FORGE_RUNNER_MIN_SIZE:-} ]] || params+=("RunnerMinSize=$FORGE_RUNNER_MIN_SIZE")
  [[ -z ${FORGE_RUNNER_MAX_SIZE:-} ]] || params+=("RunnerMaxSize=$FORGE_RUNNER_MAX_SIZE")
  [[ -z ${FORGE_RUNNER_SNAPSHOT_RESTORE:-} ]] || params+=("SnapshotRestore=$FORGE_RUNNER_SNAPSHOT_RESTORE")
  [[ -z ${FORGE_RUNNER_SCALE_OUT:-} ]] || params+=("DemandScaleOut=$FORGE_RUNNER_SCALE_OUT")
  [[ -z ${FORGE_RUNNER_SCALE_OUT_COOLDOWN:-} ]] || params+=("ScaleOutCooldownSeconds=$FORGE_RUNNER_SCALE_OUT_COOLDOWN")

  append_outputs params "$foundation" \
    RunnerSubnets RunnerSecurityGroupId RunnerApiPort RunnerInstanceProfileName \
    RunnerRoleName=RunnerTaskRoleName RunnerTlsCaSecretArn=RunnerCaSecretArn \
    RunnerServerCertSecretArn RunnerServerKeySecretArn \
    WorkerSigningPubSecretArn RunnerDrainPubSecretArn
}

apply_release() {
  stack_deploy "$name" runners "${FORGE_RUNNER_DEPLOY_ROLE_ARN:-}" \
    "${params[@]}" --capabilities CAPABILITY_NAMED_IAM
}

ensure_runner_binary() {
  local uri="s3://$1/runner-bin/$binary/forge-runner-bin.tar.gz"
  [[ -n $binary ]] || return 0

  if [[ -n ${FORGE_RUNNER_ARCHIVE:-} ]]; then
    echo "$binary  $FORGE_RUNNER_ARCHIVE" | sha256sum --check --strict
    aws s3 cp "$FORGE_RUNNER_ARCHIVE" "$uri" --only-show-errors
  fi
  aws s3 cp "$uri" - --only-show-errors | sha256sum --check --strict <(echo "$binary  -") ||
    die "Cannot verify $uri. Provide the pinned archive via FORGE_RUNNER_ARCHIVE"
}

deploy_release() {
  local deployed bucket first_deploy=false
  deployed=$(stack "$name" optional)

  # The first deployment creates the release bucket with no instances.
  if [[ $deployed == null ]]; then
    first_deploy=true
    [[ ${FORGE_RUNNER_MIN_SIZE:-0} == 0 ]] || die "Set the runner capacity floor after uploading the first release"
    apply_release
    deployed=$(stack "$name")
  fi
  bucket=$(output "$deployed" ReleaseBucketName)
  ensure_runner_binary "$bucket"
  aws s3 cp "$archive" "s3://$bucket/$bootstrap_key" --only-show-errors

  local group
  group=$(describe_group)
  if jq -e 'all(.SuspendedProcesses[]?; .ProcessName != "AlarmNotification")' <<<"$group" >/dev/null; then
    aws autoscaling suspend-processes --auto-scaling-group-name "$name" \
      --scaling-processes AlarmNotification
    resume_alarm_notifications=true
  fi

  if [[ $first_deploy == false ]]; then
    apply_release
    deployed=$(stack "$name")
  fi
  version=$(output "$deployed" LaunchTemplateVersion)
  template=$(output "$deployed" LaunchTemplateId)
}

runner_db() {
  { printf '%s\n' "$db_url"; cat; } | docker run --rm -i postgres:16 sh -ec \
    'IFS= read -r url; exec psql "$url" -XqAt -v ON_ERROR_STOP=1 "$@"' sh -v account="$account" -v region="$AWS_REGION" "$@"
}

fleet_is_ready() {
  jq -e '
    (.Instances | length) == .DesiredCapacity and
    all(.Instances[]; .LifecycleState == "InService" and .HealthStatus == "Healthy"
        and .ProtectedFromScaleIn == true)
  ' >/dev/null
}

list_runners() {
  jq -ec --arg version "$version" --arg template "$template" '
    .Instances | map({
      id: .InstanceId,
      current: (
        .LaunchTemplate.Version == $version and
        .LaunchTemplate.LaunchTemplateId == $template
      )
    }) | sort_by(.id)
  '
}

wait_for_capacity() {
  local target=$1 group
  local deadline=$((SECONDS + ${FORGE_RUNNER_REFRESH_TIMEOUT_SECONDS:-1800}))

  while (( SECONDS < deadline )); do
    group=$(describe_group)
    capacity=$(jq -er '.DesiredCapacity' <<<"$group")
    max_capacity=$(jq -er '.MaxSize' <<<"$group")

    if [[ $target == any || $capacity == "$target" ]] && fleet_is_ready <<<"$group"; then
      fleet=$(list_runners <<<"$group")
      return
    fi
    sleep "${FORGE_RUNNER_REFRESH_POLL_SECONDS:-15}"
  done
  die "Timed out waiting for $name capacity"
}

describe_group() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$name" --query 'AutoScalingGroups[0]' --output json
}

wait_for_enrollment() {
  local ids=$1 count=$2 enrolled deadline=$((SECONDS + ${FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS:-1800}))
  while (( SECONDS < deadline )); do
    enrolled=$(runner_db -v ids="$ids" -v release="$expected" < "$DIR/sql/enrollment.sql")
    if [[ $enrolled == "$count" ]]; then return; fi
    sleep "${FORGE_RUNNER_ENROLLMENT_POLL_SECONDS:-15}"
  done
  die "Timed out waiting for $ids to enroll release $expected"
}

drain_and_retire_runner() {
  local id=$1 boot hostname overrides definition deadline=$((SECONDS + ${FORGE_RUNNER_DRAIN_TIMEOUT_SECONDS:-1800}))
  [[ $id =~ ^i-[0-9a-f]+$ ]] || die "Invalid instance ID: $id"
  echo "Draining $id"
  while true; do
    boot=$(runner_db -v instance="$id" -v automatic="$automatic" < "$DIR/sql/drain.sql")
    if [[ $boot == keep ]]; then echo "Fleet no longer idle"; return; fi
    [[ -n $boot ]] || die "Missing draining boot for $id"
    if jq -e '.active == 0' <<<"$boot" >/dev/null; then break; fi
    (( SECONDS < deadline )) || die "Timed out draining $id"
    sleep 10
  done
  hostname=$(aws ec2 describe-instances --instance-ids "$id" \
    --query 'Reservations[0].Instances[0].PrivateDnsName' --output text)
  overrides=$(jq -c --arg hostname "$hostname" '
    {containerOverrides: [{name: "drain", environment: [
      {name: "FORGE_DRAIN_TARGET", value: ({runner_id, boot_id, $hostname} | tojson)}
    ]}]}' <<<"$boot")
  definition=$(output "$(stack "$cluster-compute")" DrainTaskDefinitionArn)
  run_private_task "$cluster" "$foundation" drain "$definition" WorkerSecurityGroupId --overrides "$overrides"
  if [[ $shutdown == false ]]; then wait_for_enrollment "$2" "$3"; fi

  local group
  group=$(describe_group)
  fleet_is_ready <<<"$group" && [[ $(list_runners <<<"$group") == "$fleet" ]] ||
    die "Fleet changed while draining $id. Verify replacements before retrying."
  retire_runner "$id"
}

launch_runner() {
  (( capacity < max_capacity )) || die "No surge slot available. Resolve the interrupted rollout first."
  aws autoscaling set-desired-capacity --auto-scaling-group-name "$name" \
    --desired-capacity "$((capacity + 1))"
  wait_for_capacity "$((capacity + 1))"
}

retire_runner() {
  local id=$1
  aws autoscaling terminate-instance-in-auto-scaling-group --instance-id "$id" \
    --should-decrement-desired-capacity >/dev/null
  aws ec2 wait instance-terminated --instance-ids "$id"
  runner_db -v instance="$id" < "$DIR/sql/retire.sql"
  wait_for_capacity "$((capacity - 1))"
}

roll_fleet() {
  local retained count ids draining retiring
  wait_for_capacity any
  (( desired < max_capacity )) || die "FORGE_RUNNER_COUNT must leave one ASG surge slot."

  while true; do
    ids=$(jq -r 'map(.id) | join(" ")' <<<"$fleet")
    draining=$(runner_db -v ids="$ids" < "$DIR/sql/draining.sql")
    retained=$(jq -c --argjson limit "$desired" --argjson draining "$draining" '
      [.[] | select(.current and (.id as $id | ($draining | index($id)) == null)) | .id][: $limit]
    ' <<<"$fleet")
    count=$(jq length <<<"$retained")

    if (( count == 0 || (count < desired && capacity <= desired) )); then
      launch_runner
      continue
    fi

    ids=$(jq -r 'join(" ")' <<<"$retained")
    wait_for_enrollment "$ids" "$count"
    if (( count == desired && capacity == desired )); then
      return
    fi

    # A long drain can outlive the replacements' last heartbeat.
    retiring=$(jq -er --argjson keep "$retained" '(map(.id) - $keep)[0]' <<<"$fleet")
    drain_and_retire_runner "$retiring" "$ids" "$count"
  done
}

scale_in_idle_runner() {
  local group warm ids deployed activity ended enrolled candidate
  group=$(describe_group)
  fleet_is_ready <<<"$group" || return 0
  jq -e '(.SuspendedProcesses | length) == 0' <<<"$group" >/dev/null || return 0
  capacity=$(jq -er '.DesiredCapacity' <<<"$group")
  deployed=$(stack "$name")
  warm=$(output "$deployed" WarmCount)
  [[ $warm =~ ^[1-4]$ ]] || die "Invalid warm count"
  (( capacity > warm )) || return 0

  activity=$(aws autoscaling describe-scaling-activities --auto-scaling-group-name "$name" \
    --max-items 1 --output json)
  ended=$(jq -er '.Activities[0] | select(.StatusCode == "Successful") | .EndTime // empty' \
    <<<"$activity") || return 0
  ended=$(date -d "$ended" +%s)
  (( EPOCHSECONDS - ended >= 900 )) || return 0

  version=$(output "$deployed" LaunchTemplateVersion)
  template=$(output "$deployed" LaunchTemplateId)
  fleet=$(list_runners <<<"$group")
  jq -e 'all(.[]; .current)' <<<"$fleet" >/dev/null || return 0
  check_database_access
  ids=$(jq -r 'map(.id) | join(" ")' <<<"$fleet")
  enrolled=$(runner_db -v ids="$ids" -v release="$expected" < "$DIR/sql/enrollment.sql")
  [[ $enrolled == "$capacity" ]] || return 0
  candidate=$(jq -r '.[-1].id' <<<"$fleet")
  drain_and_retire_runner "$candidate" "${ids% *}" "$((capacity - 1))"
}

main "$@"
