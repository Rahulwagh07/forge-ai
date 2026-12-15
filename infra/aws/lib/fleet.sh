#!/usr/bin/env bash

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
