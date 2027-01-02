#!/bin/bash
set -euo pipefail

ETC=/etc/forge-firecracker
DATA=/var/lib/forge-firecracker
RUNTIME=/run/forge-firecracker
CACHE=$DATA/cache
SOCKET=$RUNTIME/worker/control.sock
HELPER_SOCKET=$RUNTIME/helper.sock
CGROUP=/sys/fs/cgroup/forge-firecracker
TLS_DIR=$ETC/tls

# shellcheck source=/dev/null
source /etc/forge-firecracker/bootstrap.env
export AWS_DEFAULT_REGION="$GUEST_REGION" AWS_REGION="$GUEST_REGION"
umask 077
systemctl start --no-block forge-journal.service

if [ ! -c /dev/kvm ]; then
  modprobe kvm_intel || modprobe kvm_amd
fi
ls -l /dev/kvm
test -c /dev/kvm

if [ -n "${RUNNER_BIN_TARBALL_SHA:-}" ]; then
  echo "installing runner binaries sha256=$RUNNER_BIN_TARBALL_SHA"
  BIN_TMP=$(mktemp -d /tmp/forge-runner-bin.XXXXXX)
  aws s3 cp --only-show-errors \
    "s3://$RUNNER_RELEASE_BUCKET/runner-bin/$RUNNER_BIN_TARBALL_SHA/forge-runner-bin.tar.gz" \
    "$BIN_TMP/forge-runner-bin.tar.gz"
  echo "$RUNNER_BIN_TARBALL_SHA  $BIN_TMP/forge-runner-bin.tar.gz" | sha256sum --check --strict
  tar -xzf "$BIN_TMP/forge-runner-bin.tar.gz" -C "$BIN_TMP"
  for bin in forge-firecracker-artifacts forge-firecracker-jailer forge-firecracker-worker-api; do
    install -m 0555 -o root -g root "$BIN_TMP/$bin" "/usr/local/bin/$bin"
  done
  rm -rf "$BIN_TMP"
  echo "runner binaries installed"
fi

mkdir -p "$TLS_DIR" "$DATA/state" "$CACHE"
chmod 750 "$TLS_DIR"
chown root:forge-runner "$TLS_DIR"

# The EC2 guest uses one vCPU per VM. Reserve one vCPU and 512 MiB for
# host services, plus the per-VM jailer cgroup allowance above guest RAM.
max_vcpus=$(( $(nproc) - 1 ))
(( max_vcpus > SLOTS )) && max_vcpus=$SLOTS
(( CAPACITY_VCPUS > max_vcpus )) && CAPACITY_VCPUS=$max_vcpus
memory_kib=$(awk '$1 == "MemTotal:" {print $2}' /proc/meminfo)
max_guest_memory_mib=$(( memory_kib / 1024 - 512 - CAPACITY_VCPUS * 192 ))
(( CAPACITY_MEMORY_MIB > max_guest_memory_mib )) && CAPACITY_MEMORY_MIB=$max_guest_memory_mib
free_bytes=$(df --output=avail -B1 "$DATA/state" | tail -1)
max_workspace_bytes=$(( free_bytes - 2 * 1024 * 1024 * 1024 ))
if [[ ${SNAPSHOT_RESTORE:-false} == true ]]; then
  max_workspace_bytes=$(( max_workspace_bytes - 260 * 1024 * 1024 ))
fi
(( CAPACITY_WORKSPACE_BYTES > max_workspace_bytes )) && CAPACITY_WORKSPACE_BYTES=$max_workspace_bytes
if (( CAPACITY_VCPUS < 1 || CAPACITY_MEMORY_MIB < 256 || CAPACITY_WORKSPACE_BYTES < 134217728 )); then
  echo "Runner lacks allocatable capacity for the Forge guest profile" >&2
  exit 1
fi

secret() {
  aws ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text
}

secret "$RUNNER_TLS_CA_ARN" > "$TLS_DIR/ca.pem"
secret "$RUNNER_SERVER_CERT_ARN" > "$TLS_DIR/server.pem"
secret "$RUNNER_SERVER_KEY_ARN" > "$TLS_DIR/server.key"
chmod 644 "$TLS_DIR/ca.pem" "$TLS_DIR/server.pem"
# The worker API runs as forge-runner; read_pem rejects group/other-readable keys.
chown forge-runner:forge-runner "$TLS_DIR/server.key"
chmod 600 "$TLS_DIR/server.key"

WORKER_PUB=$(secret "$WORKER_SIGNING_PUB_ARN")
DRAIN_PUB=$(secret "$RUNNER_DRAIN_PUB_ARN")

IMDS_TOKEN=$(curl -fsS --retry 3 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token)
metadata() {
  curl -fsS --retry 3 -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
    "http://169.254.169.254/latest/meta-data/$1"
}
PRIVATE_DNS=$(metadata local-hostname)
INSTANCE_ID=$(metadata instance-id)
PRIVATE_IP=$(metadata local-ipv4)
openssl verify -purpose sslserver -verify_hostname "$PRIVATE_DNS" \
  -CAfile "$TLS_DIR/ca.pem" "$TLS_DIR/server.pem"
[[ "$INSTANCE_ID" =~ ^i-[0-9a-f]+$ ]] || { echo "Unable to determine EC2 instance ID" >&2; exit 1; }
[[ "$PRIVATE_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Unable to determine private IPv4 address" >&2; exit 1; }
RUNNER_ID=$(python3 -c 'import sys, uuid; print(uuid.uuid5(uuid.NAMESPACE_DNS, "forge-runner-" + sys.argv[1]))' "$INSTANCE_ID")
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id)
BOOT=$(jq -nc --arg runner "$RUNNER_ID" --arg boot "$BOOT_ID" '{runner_id:$runner,boot_id:$boot}')

cat > "$ETC/cache.env" <<CACHE
FORGE_GUEST_BUCKET=$GUEST_BUCKET
FORGE_GUEST_BUCKET_OWNER=$GUEST_BUCKET_OWNER
FORGE_GUEST_KMS_KEY=$GUEST_KMS_KEY
FORGE_GUEST_MANIFEST_SHA256=$GUEST_DIGEST
FORGE_GUEST_MANIFEST_VERSION=$GUEST_MANIFEST_VERSION
FORGE_GUEST_SIGNATURE_VERSION=$GUEST_SIGNATURE_VERSION
AWS_DEFAULT_REGION=$GUEST_REGION
AWS_REGION=$GUEST_REGION
CACHE
chmod 600 "$ETC/cache.env"

hex_to_array() {
  [[ $1 =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid SHA-256 or public key" >&2; return 1; }
  python3 -c 'import sys; print(list(bytes.fromhex(sys.argv[1])))' "$1"
}

JAILER_HEX=$(sha256sum /usr/local/libexec/forge-firecracker/jailer | cut -d' ' -f1)
FIRECRACKER_HEX=$(sha256sum /usr/local/libexec/forge-firecracker/firecracker | cut -d' ' -f1)

JAILER_ARR=$(hex_to_array "$JAILER_HEX")
FIRECRACKER_ARR=$(hex_to_array "$FIRECRACKER_HEX")
KERNEL_ARR=$(hex_to_array "$GUEST_KERNEL_SHA256")
ROOTFS_ARR=$(hex_to_array "$GUEST_ROOTFS_SHA256")
GUEST_DIGEST_ARR=$(hex_to_array "$GUEST_DIGEST")
WORKER_PUB_ARR=$(hex_to_array "$WORKER_PUB")
DRAIN_PUB_ARR=$(hex_to_array "$DRAIN_PUB")

VERIFICATION_KEY=$(hex_to_array "$GUEST_VERIFICATION_KEY")
jq -n \
  --argjson boot "$BOOT" \
  --argjson worker_uid "$(id -u forge-runner)" \
  --arg helper_socket "$HELPER_SOCKET" \
  --arg state_dir "$DATA/state" \
  --arg cgroup_parent "$CGROUP" \
  --argjson sandbox_uid_start 60000 \
  --argjson slots "$SLOTS" \
  --argjson snapshot_restore "${SNAPSHOT_RESTORE:-false}" \
  --arg guest_image "agent" \
  --argjson jailer "$JAILER_ARR" \
  --argjson firecracker "$FIRECRACKER_ARR" \
  --argjson kernel "$KERNEL_ARR" \
  --argjson rootfs "$ROOTFS_ARR" \
  --arg guest_dir "$CACHE/$GUEST_DIGEST" \
  --arg cache_dir "$CACHE" \
  --argjson manifest_sha256 "$GUEST_DIGEST_ARR" \
  --argjson verification_key "$VERIFICATION_KEY" \
  '{
    boot: $boot,
    runner_uid: $worker_uid,
    socket: $helper_socket,
    state_dir: $state_dir,
    cgroup_parent: $cgroup_parent,
    sandbox_uid_start: $sandbox_uid_start,
    slots: $slots,
    guest_image: $guest_image,
    release: {
      jailer: {source: "/usr/local/libexec/forge-firecracker/jailer", sha256: $jailer},
      firecracker: {source: "/usr/local/libexec/forge-firecracker/firecracker", sha256: $firecracker},
      kernel: {source: ($guest_dir + "/vmlinux"), sha256: $kernel},
      rootfs: {source: ($guest_dir + "/rootfs.ext4"), sha256: $rootfs}
    },
    guest_cache: {
      directory: $cache_dir,
      manifest_sha256: $manifest_sha256,
      verification_key: $verification_key
    }
  } | if $snapshot_restore then .snapshot_restore = true else . end' > "$ETC/helper.json"
chmod 640 "$ETC/helper.json"
chown root:forge-runner "$ETC/helper.json"

RELEASE_DIGEST=$(forge-firecracker-artifacts release-digest "$ETC/helper.json")
RELEASE_DIGEST_ARR=$(hex_to_array "$RELEASE_DIGEST")

jq -n \
  --argjson boot "$BOOT" \
  --argjson worker_key "$WORKER_PUB_ARR" \
  --argjson drain_key "$DRAIN_PUB_ARR" \
  --argjson release_sha256 "$RELEASE_DIGEST_ARR" \
  --argjson capacity "{\"vcpus\":$CAPACITY_VCPUS,\"memory_mib\":$CAPACITY_MEMORY_MIB,\"workspace_bytes\":$CAPACITY_WORKSPACE_BYTES}" \
  --arg socket "$SOCKET" \
  --arg listen "$PRIVATE_IP:$RUNNER_API_PORT" \
  --arg certificate "$TLS_DIR/server.pem" \
  --arg key "$TLS_DIR/server.key" \
  --arg ca "$TLS_DIR/ca.pem" \
  --arg journal "$DATA/runner" \
  --arg jailer_socket "$HELPER_SOCKET" \
  '{
    boot: $boot,
    worker_key: $worker_key,
    drain_key: $drain_key,
    release_sha256: $release_sha256,
    capacity: $capacity,
    socket: $socket,
    tls: {
      listen: $listen,
      certificate: $certificate,
      key: $key,
      client_ca: $ca
    },
    journal: $journal,
    jailer_socket: $jailer_socket
  }' > "$ETC/worker-api.json"
chmod 640 "$ETC/worker-api.json"
chown root:forge-runner "$ETC/worker-api.json"

echo "Configured runner $RUNNER_ID boot $BOOT_ID digest $RELEASE_DIGEST"
