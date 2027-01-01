#!/usr/bin/env bash
set -euo pipefail
umask 077

scripts=$(cd "$(dirname "$0")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture"/{bundle,image}
install -m 755 "${1:?Expected artifact verifier}" "$fixture/bundle/forge-firecracker-artifacts"
cd "$fixture"
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_REGION=ap-southeast-2 FORGE_GUEST_BUCKET_OWNER=123456789012 FORGE_GUEST_BUCKET_NAME=fixture
export FORGE_GUEST_KMS_KEY_ARN="arn:aws:kms:$AWS_REGION:$FORGE_GUEST_BUCKET_OWNER:key/test"
export FORGE_PUBLISHER_PROFILE=publisher FORGE_PROMOTER_PROFILE=promoter
export GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 GITHUB_SHA=0123456789012345678901234567890123456789
export FORGE_SIGNING_KEY_FILE="$fixture/test.pem"
openssl genpkey -algorithm ed25519 -out "$FORGE_SIGNING_KEY_FILE"
openssl pkey -in test.pem -pubout -outform DER | tail -c32 | xxd -p -c64 > bundle/guest-signing-key
echo "$GITHUB_SHA" > image/source-revision
for file in bundle/{jailer,firecracker} image/{vmlinux,rootfs.ext4} sbom.json provenance.json; do
  echo "$file" > "$file"
done
(cd bundle && sha256sum -- * > bundle.sha256)
sha256sum image/* bundle/bundle.sha256 sbom.json provenance.json > checksums

aws() {
  case "$1 $2" in
    "sts get-caller-identity")
      if [[ $4 == Account ]]; then
        echo "$FORGE_GUEST_BUCKET_OWNER"
      else
        echo "arn:aws:sts::$FORGE_GUEST_BUCKET_OWNER:assumed-role/$AWS_PROFILE/test"
      fi ;;
    "kms describe-key") echo Enabled ;;
    "s3api put-object")
      [[ $5 == --key && ${11} == --if-none-match && ${12} == '*' ]] || return 1
      case "$AWS_PROFILE:$6" in
        publisher:artifacts/*|promoter:manifests/*) echo "$6" >> uploads ;;
        *) return 1 ;;
      esac
      jq -n --arg checksum "${!#}" --arg kms "$FORGE_GUEST_KMS_KEY_ARN" \
        '{ChecksumSHA256:$checksum,ServerSideEncryption:"aws:kms",SSEKMSKeyId:$kms,VersionId:"fixture"}' ;;
    "ec2 wait") return 0 ;;
    "ec2 describe-images")
      echo '{"Images":[{"Public":false,"ImdsSupport":"v2.0","Architecture":"x86_64","BlockDeviceMappings":[{"Ebs":{"Encrypted":true}}]}]}' ;;
    *) return 1 ;;
  esac
}
packer() {
  if [[ $1 == build ]]; then
    echo '{"builds":[{"artifact_id":"ap-southeast-2:ami-0123456789abcdef0"}]}' > forge-runner-ami.json
  fi
}
export -f aws packer
if FORGE_PROMOTER_PROFILE=publisher bash "$scripts/publish-release.sh" .; then exit 1; fi
[[ ! -e uploads ]]
bash "$scripts/publish-release.sh" .
[[ $(wc -l < uploads) == 6 ]]
jq -e '.GuestSignatureVersion=="fixture" and (.ApprovedRunnerRelease | test("^[a-f0-9]{64}$"))' release.json
printf ' ' >> manifest.json
if bundle/forge-firecracker-artifacts describe . "$(cat bundle/guest-signing-key)" \
  "$(sha256sum manifest.json | cut -d" " -f1)" manifest.json manifest.sig; then exit 1; fi
