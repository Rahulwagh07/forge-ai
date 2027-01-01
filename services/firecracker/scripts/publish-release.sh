#!/usr/bin/env bash
set -euo pipefail
umask 077

scripts=$(cd "$(dirname "$0")" && pwd)
release=$(realpath "${1:?Expected the tested release directory}")
template="$scripts/../ami/runner.pkr.hcl"
cd "$release"
sha256sum --check checksums
(cd bundle && sha256sum --check --quiet bundle.sha256)
export PATH="$PATH:$release/bundle"
[[ $(command -v forge-firecracker-artifacts) == "$release/bundle/forge-firecracker-artifacts" ]]

owner=${FORGE_GUEST_BUCKET_OWNER:?}
bucket=${FORGE_GUEST_BUCKET_NAME:?}
kms=${FORGE_GUEST_KMS_KEY_ARN:?}
region=${AWS_REGION:?}
revision=$(cat image/source-revision)
[[ $revision == "${GITHUB_SHA:?}" && $revision =~ ^[a-f0-9]{40}$ ]]
[[ $owner =~ ^[0-9]{12}$ && $kms == "arn:aws:kms:$region:$owner:key/"* ]]
[[ -z ${AWS_ACCESS_KEY_ID:-} && -z ${AWS_SECRET_ACCESS_KEY:-} ]]
[[ $(aws sts get-caller-identity --query Account --output text) == "$owner" ]]
role_name() {
  local arn
  arn=$(AWS_PROFILE="$1" aws sts get-caller-identity --query Arn --output text)
  [[ $arn =~ ^arn:aws:sts::${owner}:assumed-role/([^/]+)/[^/]+$ ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}"
}
publisher=$(role_name "${FORGE_PUBLISHER_PROFILE:?}")
promoter=$(role_name "${FORGE_PROMOTER_PROFILE:?}")
if [[ $publisher == "$promoter" ]]; then
  echo "Publication and promotion require distinct AWS roles" >&2
  exit 1
fi
[[ $(aws kms describe-key --key-id "$kms" --query KeyMetadata.KeyState --output text) == Enabled ]]
key=$(cat bundle/guest-signing-key)
signer=${FORGE_SIGNING_KEY_FILE:?}
[[ $(openssl pkey -in "$signer" -pubout -outform DER | tail -c 32 | xxd -p -c64) == "$key" ]]

export PKR_VAR_region="$region" PKR_VAR_bundle_directory="$release/bundle"
export PKR_VAR_release_name="staging-${revision:0:12}-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
export PKR_VAR_kms_key_id
PKR_VAR_kms_key_id=$(aws kms describe-key --key-id alias/aws/ebs --query KeyMetadata.Arn --output text)
packer init "$template"
packer validate "$template"

publish() {
  local profile=$1 mode=$2
  shift 2
  AWS_PROFILE="$profile" bash "$scripts/publish-guest-release.sh" "$mode" "$bucket" "$owner" "$kms" "$@"
}

publish "$FORGE_PUBLISHER_PROFILE" objects image sbom.json provenance.json manifest.json
forge-firecracker-artifacts signing-input manifest.json > manifest.payload
openssl pkeyutl -sign -rawin -inkey "$signer" -in manifest.payload -out manifest.sig
publish "$FORGE_PROMOTER_PROFILE" manifest manifest.json manifest.sig "$key" > versions.json
digest=$(forge-firecracker-artifacts bundle-digest bundle manifest.json)

packer build -on-error=cleanup "$template"
ami=$(jq -er --arg region "$region" '.builds[-1].artifact_id | split(":") |
  select(.[0]==$region) | .[1] | select(test("^ami-[a-f0-9]{17}$"))' forge-runner-ami.json)
aws ec2 wait image-available --owners self --image-ids "$ami"
aws ec2 describe-images --owners self --image-ids "$ami" --output json |
  jq -e '.Images | length == 1 and .[0].Public == false and .[0].ImdsSupport == "v2.0"
    and .[0].Architecture == "x86_64" and (.[0].BlockDeviceMappings | any(.Ebs.Encrypted))
    and all(.[0].BlockDeviceMappings[] | select(.Ebs); .Ebs.Encrypted)' >/dev/null
jq -n --arg ami "$ami" --arg release "$digest" --arg key "$key" --slurpfile versions versions.json \
  --arg kernel "$(sha256sum image/vmlinux | cut -d' ' -f1)" \
  --arg rootfs "$(sha256sum image/rootfs.ext4 | cut -d' ' -f1)" \
  '{EnvironmentName:"staging",AmiId:$ami,InstanceType:"c7i-flex.xlarge",RunnerBinSha256:"",
    GuestDigest:$versions[0].digest, GuestManifestVersion:$versions[0].manifest_version,
    GuestSignatureVersion:$versions[0].signature_version, GuestKernelSha256:$kernel,
    GuestRootfsSha256:$rootfs, GuestVerificationKey:$key, ApprovedRunnerRelease:$release}' > release.json
