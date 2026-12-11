#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${FORGE_GUEST_BUCKET:?}" "${FORGE_GUEST_BUCKET_OWNER:?}" "${FORGE_GUEST_KMS_KEY:?}"
: "${FORGE_GUEST_MANIFEST_SHA256:?}" "${FORGE_GUEST_MANIFEST_VERSION:?}" "${FORGE_GUEST_SIGNATURE_VERSION:?}"
export AWS_PAGER=""
[[ "$FORGE_GUEST_BUCKET_OWNER" =~ ^[0-9]{12}$ && "$FORGE_GUEST_MANIFEST_SHA256" =~ ^[a-f0-9]{64}$ ]]
[[ "$FORGE_GUEST_MANIFEST_VERSION" != null && "$FORGE_GUEST_SIGNATURE_VERSION" != null ]]
directory=/var/lib/forge-firecracker
cache=$directory/cache
key=$(cat /etc/forge-firecracker/guest-signing-key)
exec 9>"$directory/cache-fetch.lock"
flock --exclusive --timeout 240 9
if forge-firecracker-artifacts check "$cache" "$key" "$FORGE_GUEST_MANIFEST_SHA256" 2>/dev/null; then
  exit 0
fi
work=$directory/cache-fetch
rm -rf -- "$work"
mkdir -m 0700 -- "$work"
trap 'rm -rf -- "$work"' EXIT

get() {
  local object_key=$1 version=$2 limit=$3 destination=$4
  timeout 90s aws s3api get-object --bucket "$FORGE_GUEST_BUCKET" \
    --expected-bucket-owner "$FORGE_GUEST_BUCKET_OWNER" --key "$object_key" --version-id "$version" \
    --range "bytes=0-$limit" --cli-connect-timeout 5 --cli-read-timeout 20 "$destination" |
    jq -e --arg version "$version" --arg kms "$FORGE_GUEST_KMS_KEY" 'select(.VersionId == $version and .ServerSideEncryption == "aws:kms" and .SSEKMSKeyId == $kms)' >/dev/null
}

manifest="manifests/sha256/$FORGE_GUEST_MANIFEST_SHA256"
get "$manifest.json" "$FORGE_GUEST_MANIFEST_VERSION" 16384 "$work/manifest.json"
get "$manifest.sig" "$FORGE_GUEST_SIGNATURE_VERSION" 64 "$work/manifest.sig"
forge-firecracker-artifacts describe "$cache" "$key" "$FORGE_GUEST_MANIFEST_SHA256" "$work/manifest.json" "$work/manifest.sig" > "$work/approved.json"
for pair in kernel:vmlinux rootfs:rootfs.ext4; do
  name=${pair%%:*} file=${pair#*:}
  hash=$(jq -r --arg name "$name" '.[$name].sha256[]' "$work/approved.json" | xargs printf '%02x')
  version=$(jq -r --arg name "$name" '.[$name].version_id' "$work/approved.json")
  bytes=$(jq -r --arg name "$name" '.[$name].bytes' "$work/approved.json")
  get "artifacts/sha256/$hash" "$version" "$bytes" "$work/$file"
done
forge-firecracker-artifacts install "$cache" "$key" "$FORGE_GUEST_MANIFEST_SHA256" "$work/manifest.json" "$work/manifest.sig" "$work"
