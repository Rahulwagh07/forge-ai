#!/usr/bin/env bash
set -euo pipefail

bundle=$(realpath -- "$1")
[[ "$bundle" == /tmp/forge-ami-bundle ]]
cd -- "$bundle"
sha256sum --check --strict bundle.sha256
command -v jq timeout flock systemd-tmpfiles python3
mkdir -m 0700 aws-cli
python3 -m zipfile -e aws-cli.zip aws-cli
chmod 0755 aws-cli/aws/dist/aws
bash aws-cli/aws/install --install-dir /opt/aws-cli --bin-dir /usr/local/bin
/usr/local/bin/aws --version

if ! id forge-runner >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin forge-runner
fi
install -d -m 0711 /var/lib/forge-firecracker
install -d -m 0700 /var/lib/forge-firecracker/cache /var/lib/forge-firecracker/state
install -d -m 0700 -o forge-runner -g forge-runner /var/lib/forge-firecracker/runner
install -d -m 0755 /etc/forge-firecracker /usr/local/libexec/forge-firecracker
install -m 0444 guest-signing-key /etc/forge-firecracker/guest-signing-key
install -m 0555 firecracker jailer /usr/local/libexec/forge-firecracker/
install -m 0555 forge-firecracker-artifacts forge-firecracker-jailer forge-firecracker-worker-api /usr/local/bin/
install -m 0555 fetch-guest-release.sh configure-cgroups.sh /usr/local/libexec/forge-firecracker/
install -m 0644 forge-firecracker-*.service /etc/systemd/system/
install -m 0644 forge-firecracker.conf /etc/tmpfiles.d/forge-firecracker.conf
systemd-tmpfiles --create /etc/tmpfiles.d/forge-firecracker.conf
systemctl enable forge-firecracker-worker-api.service
install -m 0444 bundle.sha256 /etc/forge-firecracker/ami-bundle.sha256
cd /
rm -rf -- "$bundle"
