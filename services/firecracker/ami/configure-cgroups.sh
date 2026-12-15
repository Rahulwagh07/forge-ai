#!/usr/bin/env bash
set -euo pipefail

root=/sys/fs/cgroup
parent=$root/forge-firecracker
test "$(stat -fc %T "$root")" = cgroup2fs
for controller in cpu memory io pids; do
    if ! grep -qw -- "$controller" "$root/cgroup.controllers"; then
        printf 'Required cgroup controller is unavailable: %s\n' "$controller" >&2
        exit 1
    fi
done
mkdir -p -- "$parent"
test -z "$(cat "$parent/cgroup.procs")"
printf '+cpu +memory +io +pids\n' > "$root/cgroup.subtree_control"
printf '+cpu +memory +io +pids\n' > "$parent/cgroup.subtree_control"
