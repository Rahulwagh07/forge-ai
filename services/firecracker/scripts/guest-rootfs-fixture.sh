#!/usr/bin/env bash
set -euo pipefail
umask 077

if (($# != 2)); then
  echo "usage: bash scripts/guest-rootfs-fixture.sh STATIC_BUSYBOX NEW_ROOTFS_PATH" >&2
  exit 2
fi

busybox=$(realpath -- "$1")
destination=$(realpath -m -- "$2")
workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
export CARGO_TARGET_DIR
CARGO_TARGET_DIR=$(realpath -m -- "${CARGO_TARGET_DIR:-$workspace/target}")
fixture=$(mktemp -d /tmp/forge-agent-image.XXXXXX)
trap 'rm -rf -- "$fixture"' EXIT

mkdir -p -- "$fixture/root"/{bin,dev,proc,workspace,sys/fs/cgroup}
chmod 0755 -- "$fixture/root" "$fixture/root"/{bin,dev,proc,workspace,sys,sys/fs,sys/fs/cgroup}
cd -- "$workspace"
cargo rustc --locked --release --target x86_64-unknown-linux-gnu -p forge-firecracker-guest -- -C target-feature=+crt-static -C strip=symbols
install -m 0555 -- "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/forge-firecracker-guest" "$fixture/root/forge-agent"
install -m 0555 -- "$busybox" "$fixture/root/bin/busybox"
for applet in sh sleep ln id setsid head; do
  ln -s -- busybox "$fixture/root/bin/$applet"
done
truncate -s 32M -- "$fixture/rootfs.ext4"
mkfs.ext4 -q -F -d "$fixture/root" "$fixture/rootfs.ext4"
(set -o noclobber; cat -- "$fixture/rootfs.ext4" > "$destination")
sha256sum -- "$destination"
