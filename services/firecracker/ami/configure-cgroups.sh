#!/usr/bin/env bash
set -euo pipefail

parent=/sys/fs/cgroup/forge-firecracker
test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
mkdir -p -- "$parent"
test -z "$(cat "$parent/cgroup.procs")"
printf '+cpu +memory +io +pids\n' > "$parent/cgroup.subtree_control"
