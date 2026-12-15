#!/bin/bash
set -euo pipefail
# shellcheck source=/dev/null
source /etc/forge-firecracker/bootstrap.env
export AWS_DEFAULT_REGION="$GUEST_REGION"
stream="$(hostname)-$(cat /proc/sys/kernel/random/boot_id)"
args=(--log-group-name "$RUNNER_LOG_GROUP" --log-stream-name "$stream")
aws logs create-log-stream "${args[@]}" || true
events=$(mktemp)
trap 'rm -f "$events"' EXIT
while true; do
  journalctl -q -b -u 'forge-firecracker-*.service' --no-pager -o short-iso \
    --cursor-file=/run/forge-journal.cursor -n 500 | tail -c 800000 | \
    jq -Rs --argjson now "$(date +%s%3N)" \
      'split("\n") | map(select(length > 0) | {timestamp: $now, message: .})' > "$events"
  if jq -e 'length > 0' "$events" >/dev/null; then
    until aws logs put-log-events "${args[@]}" --log-events "file://$events" >/dev/null; do
      sleep 15
    done
  fi
  sleep 15
done
