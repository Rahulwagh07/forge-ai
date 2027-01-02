#!/usr/bin/env bash
set -euo pipefail
umask 077

scripts=$(cd "$(dirname "$0")" && pwd)
cd "$scripts/.."
inputs=$(realpath "${FORGE_BUILD_INPUTS:?}")
release=$(realpath -m "${1:?Supply an unused release directory}")
mkdir "$release"
if [[ -n ${FORGE_SIGNING_KEY_FILE:-} ]]; then
  key=$(openssl pkey -in "$FORGE_SIGNING_KEY_FILE" -pubout -outform DER | tail -c 32 | xxd -p -c64)
else
  key=$(jq -er '.GuestVerificationKey' ../../infra/aws/staging-runner-release.json)
fi

bash scripts/build-guest-release.sh "$release/image" \
  "$inputs/vmlinux" 1fd20d8cca2c2e332e42eb5594e5765f2d05bb960ad55235667d74b990b33942 \
  "$inputs/busybox" df12634c17fcdca839ae5dc47d7627b7558511f7645de7c99ccf097a0f28ed5b
bash scripts/build-ami-bundle.sh "$release/bundle" \
  "$inputs/firecracker.tgz" 1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd \
  "$inputs/awscli.zip" 2e57ed5587de3789d39841c0f309134ccc13a215af597c7739f7102deca30dad "$key"

cargo tree --locked -p forge-firecracker-guest -e normal --prefix none --format '{p}' |
  awk '{print $1, $2}' | sort -u | jq -Rn '[inputs | split(" ") |
    {type:"library", name:.[0], version:(.[1]|ltrimstr("v"))}]' > "$release/crates.json"
(
  cd "$release"
  sha256sum image/vmlinux image/rootfs.ext4 bundle/bundle.sha256 > checksums
  jq -n --arg revision "$(cat image/source-revision)" --rawfile outputs checksums \
    '{source_revision:$revision,sha256:$outputs}' > provenance.json
  jq -n --slurpfile crates crates.json --arg busybox "$(sha256sum "$inputs/busybox" | cut -d" " -f1)" \
    --arg kernel "$(sha256sum image/vmlinux | cut -d" " -f1)" \
    '{bomFormat:"CycloneDX",specVersion:"1.5",version:1,components:($crates[0]+[
      {type:"application",name:"busybox",hashes:[{alg:"SHA-256",content:$busybox}]},
      {type:"operating-system",name:"vmlinux",hashes:[{alg:"SHA-256",content:$kernel}]}
    ])}' > sbom.json
  sha256sum image/source-revision sbom.json provenance.json >> checksums
)

test_binary=$(cargo test --locked --release -p forge-firecracker-runner --test jailer_isolation \
  --no-run --message-format=json | jq -sr 'map(select(.target.name=="jailer_isolation" and .executable!=null)) | .[0].executable')
[[ -x $test_binary ]]
printf '%s\n' "$test_binary" > "$release/test-binary"
