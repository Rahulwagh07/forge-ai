#!/usr/bin/env bash
set -euo pipefail
umask 077

if (($# != 4)); then
  echo "usage: bash scripts/kvm-proof.sh FIRECRACKER FIRECRACKER_SHA256 VMLINUX VMLINUX_SHA256" >&2
  exit 2
fi

export FORGE_KVM_FIRECRACKER
export FORGE_KVM_FIRECRACKER_SHA256="$2"
export FORGE_KVM_KERNEL
export FORGE_KVM_KERNEL_SHA256="$4"
FORGE_KVM_FIRECRACKER=$(realpath -- "$1")
FORGE_KVM_KERNEL=$(realpath -- "$3")

workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fixture=$(mktemp -d /tmp/forge-guest.XXXXXX)
trap 'rm -f -- "$fixture/root/boot-probe" "$fixture/rootfs.ext4"; rmdir -- "$fixture/root/proc" "$fixture/root" "$fixture" 2>/dev/null || true' EXIT
mkdir -p -- "$fixture/root/proc"

cd -- "$workspace"
export CARGO_TARGET_DIR
CARGO_TARGET_DIR=$(realpath -m -- "${CARGO_TARGET_DIR:-$workspace/target}")
cargo rustc --locked --release --target x86_64-unknown-linux-gnu -p forge-firecracker-boot-probe -- -C target-feature=+crt-static -C strip=symbols
install -m 0555 -- "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/forge-firecracker-boot-probe" "$fixture/root/boot-probe"
export FORGE_KVM_ROOTFS="$fixture/rootfs.ext4"
truncate -s 16M -- "$FORGE_KVM_ROOTFS"
mkfs.ext4 -q -F -d "$fixture/root" "$FORGE_KVM_ROOTFS"
checksum=$(sha256sum -- "$FORGE_KVM_ROOTFS")
export FORGE_KVM_ROOTFS_SHA256="${checksum%% *}"

cargo test --locked -p forge-firecracker-runner --features kvm-proof kvm_proof::tests -- --ignored --test-threads=1 --nocapture
