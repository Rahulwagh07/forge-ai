#!/usr/bin/env bash
set -euo pipefail
umask 077

# Run the object upload and signed-manifest publish with separate AWS roles.
if (($# < 5)); then
  echo 'usage: publish-guest-release.sh objects BUCKET OWNER KMS_KEY IMAGE_DIRECTORY SBOM PROVENANCE NEW_MANIFEST' >&2
  echo '       publish-guest-release.sh manifest BUCKET OWNER KMS_KEY MANIFEST SIGNATURE TRUSTED_KEY' >&2
  exit 2
fi
mode=$1 bucket=$2 owner=$3 kms=$4
shift 4
[[ "$owner" =~ ^[0-9]{12}$ ]]
export AWS_PAGER=""

put_immutable() {
  local path=$1 object_key=$2 sha=$3 size=$4 checksum response
  checksum=$(printf '%s' "$sha" | xxd -r -p | base64 -w0)
  if ! response=$(aws s3api put-object --bucket "$bucket" --key "$object_key" \
    --expected-bucket-owner "$owner" --body "$path" --if-none-match '*' \
    --server-side-encryption aws:kms --ssekms-key-id "$kms" \
    --checksum-algorithm SHA256 --checksum-sha256 "$checksum"); then
    response=$(aws s3api head-object --bucket "$bucket" --key "$object_key" \
      --expected-bucket-owner "$owner" --checksum-mode ENABLED)
  fi
  jq -ce --arg checksum "$checksum" --arg kms "$kms" --argjson bytes "$size" '
    select(.ChecksumSHA256 == $checksum and .ServerSideEncryption == "aws:kms"
      and .SSEKMSKeyId == $kms and (.ContentLength == null or .ContentLength == $bytes))
    | .VersionId | select(type == "string" and length > 0 and . != "null")' <<< "$response"
}

sha() { sha256sum -- "$1" | cut -d ' ' -f1; }
object() {
  local path=$1 digest size version
  [[ -f "$path" && ! -L "$path" ]]
  digest=$(sha "$path")
  size=$(stat -c %s -- "$path")
  version=$(put_immutable "$path" "artifacts/sha256/$digest" "$digest" "$size")
  jq -cn --arg hex "$digest" --argjson bytes "$size" --argjson version_id "$version" '
    def nibble: . as $c | "0123456789abcdef" | index($c);
    {sha256: [range(0; 64; 2) as $i | (($hex[$i:$i+1] | nibble) * 16 + ($hex[$i+1:$i+2] | nibble))],
     bytes: $bytes, version_id: $version_id}'
}

case "$mode" in
  objects)
    (($# == 4))
    image=$1
    revision=$(cat -- "$image/source-revision")
    [[ "$revision" =~ ^[0-9a-f]{40}$ && ! -e "$4" ]]
    kernel=$(object "$image/vmlinux")
    rootfs=$(object "$image/rootfs.ext4")
    sbom=$(object "$2")
    provenance=$(object "$3")
    (set -o noclobber; jq -n --arg source_revision "$revision" --argjson kernel "$kernel" \
      --argjson rootfs "$rootfs" --argjson sbom "$sbom" --argjson provenance "$provenance" \
      '{version: 1, architecture: "x86_64", protocol_version: 1, firecracker_version: "1.18.0",
        source_revision: $source_revision, kernel: $kernel, rootfs: $rootfs, sbom: $sbom, provenance: $provenance}' > "$4")
    ;;
  manifest)
    (($# == 3))
    digest=$(sha "$1")
    forge-firecracker-artifacts describe . "$3" "$digest" "$1" "$2" >/dev/null
    manifest_version=$(put_immutable "$1" "manifests/sha256/$digest.json" "$digest" "$(stat -c %s -- "$1")")
    signature_version=$(put_immutable "$2" "manifests/sha256/$digest.sig" "$(sha "$2")" 64)
    jq -n --arg digest "$digest" --argjson manifest_version "$manifest_version" \
      --argjson signature_version "$signature_version" '{digest: $digest, manifest_version: $manifest_version, signature_version: $signature_version}'
    ;;
  *) exit 2 ;;
esac
