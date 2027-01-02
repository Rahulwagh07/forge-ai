#!/usr/bin/env bash
set -euo pipefail

if (( EUID != 0 || $# != 3 )) || [[ ! -c /dev/kvm ]]; then
  echo "Run on an isolated KVM builder as root with TEST_BINARY BUNDLE IMAGE" >&2
  exit 1
fi
test_binary=$(realpath "$1")
bundle=$(realpath "$2")
image=$(realpath "$3")
(cd "$bundle" && sha256sum -c --quiet bundle.sha256)

export FORGE_JAILER_TEST=1 FORGE_JAILER_TEST_UID=65534
export FORGE_JAILER_JAILER="$bundle/jailer" FORGE_JAILER_FIRECRACKER="$bundle/firecracker"
export FORGE_JAILER_KERNEL="$image/vmlinux" FORGE_JAILER_ROOTFS="$image/rootfs.ext4"
export FORGE_AGENT_ROOTFS="$image/rootfs.ext4"
for name in FORGE_JAILER_JAILER FORGE_JAILER_FIRECRACKER FORGE_JAILER_KERNEL FORGE_JAILER_ROOTFS FORGE_AGENT_ROOTFS; do
  checksum=$(sha256sum "${!name}")
  export "${name}_SHA256=${checksum%% *}"
done

for test in guest_agent_streams_transfers_cancels_and_shuts_down snapshot_restore_isolated_and_cold_fallback; do
  "$test_binary" --ignored --list | grep -Fx "$test: test"
  timeout 150 "$test_binary" --ignored --exact "$test" --test-threads=1
done
