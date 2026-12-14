#!/usr/bin/env bash
set -euo pipefail
umask 077

if (($# != 5)); then
  echo 'usage: build-guest-release.sh NEW_OUTPUT_DIR VMLINUX KERNEL_SHA256 STATIC_BUSYBOX BUSYBOX_SHA256' >&2
  exit 2
fi
output=$(realpath -m -- "$1")
kernel=$(realpath -- "$2")
busybox=$(realpath -- "$4")
workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
printf '%s  %s\n' "$3" "$kernel" "$5" "$busybox" | sha256sum --check --strict
mkdir -- "$output"
install -m 0444 -- "$kernel" "$output/vmlinux"
bash "$workspace/scripts/guest-rootfs-fixture.sh" "$busybox" "$output/rootfs.ext4"
chmod 0444 -- "$output/rootfs.ext4"
git -C "$workspace" rev-parse HEAD > "$output/source-revision"
