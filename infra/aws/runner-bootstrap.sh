#!/bin/bash
set -euo pipefail

# Bootstrap reads configuration from /etc/forge-firecracker/bootstrap.env (written by CloudFormation UserData),
# fetches secrets from Secrets Manager, derives runner/boot identities, and writes worker-api.json, helper.json, cache.env.
# This script runs per boot via forge-firecracker-enroll.service (oneshot) before worker-api, jailer, and cache.

ETC=/etc/forge-firecracker
DATA=/var/lib/forge-firecracker
RUNTIME=/run/forge-firecracker
CACHE=$DATA/cache
SOCKET=$RUNTIME/worker/control.sock
HELPER_SOCKET=$RUNTIME/helper.sock
CGROUP=/sys/fs/cgroup/forge-firecracker
TLS_DIR=$ETC/tls

source /etc/forge-firecracker/bootstrap.env

# The enrollment service does not inherit UserData's exported region; the AMI
# may have no saved CLI region, so pin it before the first Secrets Manager call.
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$GUEST_REGION}"
export AWS_REGION="${AWS_REGION:-$AWS_DEFAULT_REGION}"

# Run independently so a failed enrollment or a later API restart is visible.
cat > /usr/local/libexec/forge-firecracker/ship-journal.sh <<'SHIP'
#!/bin/bash
set -euo pipefail
source /etc/forge-firecracker/bootstrap.env
export AWS_DEFAULT_REGION="$GUEST_REGION"
stream="$(hostname)-$(cat /proc/sys/kernel/random/boot_id)"
args=(--log-group-name "$RUNNER_LOG_GROUP" --log-stream-name "$stream")
aws logs create-log-group --log-group-name "$RUNNER_LOG_GROUP" || true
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
SHIP
chmod 755 /usr/local/libexec/forge-firecracker/ship-journal.sh
cat > /etc/systemd/system/forge-journal.service <<'UNIT'
[Unit]
Description=Forward Firecracker service journals to CloudWatch
After=network-online.target

[Service]
ExecStart=/usr/local/libexec/forge-firecracker/ship-journal.sh
Restart=always
RestartSec=15
UNIT
systemctl daemon-reload
systemctl start --no-block forge-journal.service

if [ ! -c /dev/kvm ]; then
  modprobe kvm_intel || modprobe kvm_amd
fi
ls -l /dev/kvm
test -c /dev/kvm

# Optionally replace the AMI-baked runner binaries with a pinned tarball from the
# release bucket. The AMI predates the mutual-TLS worker API, so current releases
# ship updated forge-firecracker-* binaries this way until the AMI is rebuilt.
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

# Fetch TLS material from Secrets Manager
aws secretsmanager get-secret-value --secret-id "$RUNNER_TLS_CA_ARN" --query SecretString --output text > "$TLS_DIR/ca.pem"
aws secretsmanager get-secret-value --secret-id "$RUNNER_SERVER_CERT_ARN" --query SecretString --output text > "$TLS_DIR/server.pem"
aws secretsmanager get-secret-value --secret-id "$RUNNER_SERVER_KEY_ARN" --query SecretString --output text > "$TLS_DIR/server.key"
chmod 644 "$TLS_DIR/ca.pem" "$TLS_DIR/server.pem"
# The worker API runs as forge-runner; read_pem rejects group/other-readable keys.
chown forge-runner:forge-runner "$TLS_DIR/server.key"
chmod 600 "$TLS_DIR/server.key"

# Fetch signing keys (hex strings)
WORKER_PUB=$(aws secretsmanager get-secret-value --secret-id "$WORKER_SIGNING_PUB_ARN" --query SecretString --output text)
DRAIN_PUB=$(aws secretsmanager get-secret-value --secret-id "$RUNNER_DRAIN_PUB_ARN" --query SecretString --output text)

# Derive runner_id (stable per instance) and boot_id (fresh per boot) using Python.
# The launch template requires IMDSv2, so fetch a token before any metadata call.
IMDS_TOKEN=$(curl -sf -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token || true)
if [ -n "$IMDS_TOKEN" ]; then
  PRIVATE_DNS=$(curl -sf -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
    http://169.254.169.254/latest/meta-data/local-hostname)
  openssl verify -purpose sslserver -verify_hostname "$PRIVATE_DNS" \
    -CAfile "$TLS_DIR/ca.pem" "$TLS_DIR/server.pem"
  INSTANCE_ID=$(curl -sf -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
    http://169.254.169.254/latest/meta-data/instance-id || true)
  PRIVATE_IP=$(curl -sf -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
    http://169.254.169.254/latest/meta-data/local-ipv4 || true)
else
  INSTANCE_ID=$(ec2-metadata -i --no-urls 2>/dev/null | awk '{print $NF}' || true)
  PRIVATE_IP=$(ec2-metadata -o local-ipv4 --no-urls 2>/dev/null | awk '{print $NF}' || true)
fi
[[ "$INSTANCE_ID" =~ ^i-[0-9a-f]+$ ]] || { echo "Unable to determine EC2 instance ID" >&2; exit 1; }
[[ "$PRIVATE_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Unable to determine private IPv4 address" >&2; exit 1; }
read -r RUNNER_ID BOOT_ID < <(python3 <<EOF
import uuid, hashlib, sys
instance_id = "$INSTANCE_ID"
runner_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"forge-runner-{instance_id}"))
boot_id = open('/proc/sys/kernel/random/boot_id').read().strip()
print(f"{runner_id} {boot_id}")
EOF
)

# Build cache.env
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

# Compute release digests for binaries (byte arrays)
JAILER_HEX=$(sha256sum /usr/local/libexec/forge-firecracker/jailer | cut -d' ' -f1)
FIRECRACKER_HEX=$(sha256sum /usr/local/libexec/forge-firecracker/firecracker | cut -d' ' -f1)

# Helper function to convert hex to byte array via jq nibble conversion
hex_to_array() {
  local hex=$1
  jq -n --arg h "$hex" '
    def nibble: . as $c | "0123456789abcdef" | index($c);
    [range(0; 64; 2) as $i | (($h[$i:$i+1] | nibble) * 16 + ($h[$i+1:$i+2] | nibble))]
  '
}

JAILER_ARR=$(hex_to_array "$JAILER_HEX")
FIRECRACKER_ARR=$(hex_to_array "$FIRECRACKER_HEX")
KERNEL_ARR=$(hex_to_array "$GUEST_KERNEL_SHA256")
ROOTFS_ARR=$(hex_to_array "$GUEST_ROOTFS_SHA256")
GUEST_DIGEST_ARR=$(hex_to_array "$GUEST_DIGEST")
WORKER_PUB_ARR=$(hex_to_array "$WORKER_PUB")
DRAIN_PUB_ARR=$(hex_to_array "$DRAIN_PUB")

# Helper.json
jq -n \
  --argjson boot "{\"runner_id\":\"$RUNNER_ID\",\"boot_id\":\"$BOOT_ID\"}" \
  --argjson worker_uid $(id -u forge-runner) \
  --arg helper_socket "$HELPER_SOCKET" \
  --arg state_dir "$DATA/state" \
  --arg cgroup_parent "$CGROUP" \
  --argjson sandbox_uid_start 60000 \
  --argjson slots "$SLOTS" \
  --arg guest_image "agent" \
  --argjson jailer "$JAILER_ARR" \
  --argjson firecracker "$FIRECRACKER_ARR" \
  --argjson kernel "$KERNEL_ARR" \
  --argjson rootfs "$ROOTFS_ARR" \
  --arg cache_dir "$CACHE" \
  --argjson manifest_sha256 "$GUEST_DIGEST_ARR" \
  --argjson verification_key "$(hex_to_array "$GUEST_VERIFICATION_KEY")" \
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
      kernel: {source: "'"$CACHE/$GUEST_DIGEST"'/vmlinux", sha256: $kernel},
      rootfs: {source: "'"$CACHE/$GUEST_DIGEST"'/rootfs.ext4", sha256: $rootfs}
    },
    guest_cache: {
      directory: $cache_dir,
      manifest_sha256: $manifest_sha256,
      verification_key: $verification_key
    }
  }' > "$ETC/helper.json"
chmod 640 "$ETC/helper.json"
chown root:$(id -g forge-runner) "$ETC/helper.json"

# Compute release digest (canonical helper.json digest)
RELEASE_DIGEST=$(forge-firecracker-artifacts release-digest "$ETC/helper.json")
RELEASE_DIGEST_ARR=$(hex_to_array "$RELEASE_DIGEST")

# worker-api.json
jq -n \
  --argjson boot "{\"runner_id\":\"$RUNNER_ID\",\"boot_id\":\"$BOOT_ID\"}" \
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
chown root:$(id -g forge-runner) "$ETC/worker-api.json"

echo "Configured runner $RUNNER_ID boot $BOOT_ID digest $RELEASE_DIGEST"
