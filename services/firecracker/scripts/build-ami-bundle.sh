#!/usr/bin/env bash
set -euo pipefail
umask 077

if (($# == 6)); then
  archive=$(realpath -- "$2")
  aws_cli=$(realpath -- "$4")
  key=$6
  [[ "$key" =~ ^[a-f0-9]{64}$ ]]
  printf '%s  %s\n' "$3" "$archive" "$5" "$aws_cli" | sha256sum --check --strict
elif (($# != 2)) || [[ $2 != --runner-only ]]; then
  echo 'usage: build-ami-bundle.sh NEW_OUTPUT_DIR FIRECRACKER_ARCHIVE ARCHIVE_SHA256 AWS_CLI_ZIP AWS_CLI_SHA256 GUEST_PUBLIC_KEY_HEX' >&2
  echo '       build-ami-bundle.sh NEW_OUTPUT_DIR --runner-only' >&2
  exit 2
fi
output=$(realpath -m -- "$1")
workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -- "$output"
cd -- "$workspace"
export CARGO_TARGET_DIR
CARGO_TARGET_DIR=$(realpath -m -- "${CARGO_TARGET_DIR:-$workspace/target}")
programs=(forge-firecracker-artifacts forge-firecracker-jailer forge-firecracker-worker-api)
for program in "${programs[@]}"; do
  cargo rustc --locked --release --target x86_64-unknown-linux-gnu -p forge-firecracker-runner --bin "$program" -- -C target-feature=+crt-static -C strip=symbols
  install -m 0555 -- "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/$program" "$output/$program"
done
if (($# == 2)); then
  cd -- "$output"
  tar --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - "${programs[@]}" | gzip -n > forge-runner-bin.tar.gz
  sha256sum forge-runner-bin.tar.gz
  exit
fi
for program in firecracker jailer; do
  tar -xOzf "$archive" "release-v1.18.0-x86_64/$program-v1.18.0-x86_64" > "$output/$program"
  chmod 0555 -- "$output/$program"
done
install -m 0444 -- "$aws_cli" "$output/aws-cli.zip"
install -m 0555 -- scripts/fetch-guest-release.sh ami/{provision,configure-cgroups}.sh "$output/"
install -m 0444 -- ami/forge-firecracker-*.service ami/forge-firecracker.conf "$output/"
printf '%s\n' "$key" > "$output/guest-signing-key"
files=("$output/"*)
(
  cd -- "$output"
  for path in "${files[@]}"; do sha256sum -- "${path##*/}"; done > bundle.sha256
)
