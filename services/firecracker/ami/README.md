# Firecracker runner releases

Guest artifacts live in a versioned S3 bucket. Each deployment pins the runner AMI and guest manifest digest together. The worker API starts only after the runner verifies the selected guest and reports the same digest.

The release file in `infra/aws/` belongs to the deployment that built it. A new deployment runs this flow with its own bucket, KMS key, signing key and AMI, then updates that file.

## Build and publish a guest

1. Build on a trusted Linux x86-64 machine with `services/firecracker/scripts/build-guest-release.sh` and the pinned kernel and static BusyBox.
2. Upload objects with `services/firecracker/scripts/publish-guest-release.sh objects` and the private bucket, account id, KMS key ARN, guest output, evidence files and a new manifest path.
3. Verify the guest on real KVM. Review the SBOM and provenance, then sign the manifest with Ed25519.
4. Promote the manifest with `services/firecracker/scripts/publish-guest-release.sh manifest`. Save the printed digest and S3 version ids for enrollment.

Bucket policies and the VPC endpoint are provisioned separately. Runners need `s3:GetObjectVersion` and KMS decrypt access for the approved artifacts.

## Build the runner AMI

Run `services/firecracker/scripts/build-ami-bundle.sh` with the approved Firecracker v1.18.0 archive, AWS CLI v2 archive, their SHA-256 digests and the raw Ed25519 public key. Use the output as Packer's `bundle_directory`.

The source AMI must be an approved Ubuntu x86-64 image with systemd and `jq`, `unzip`, `flock` and `timeout`. Packer uses a private SSH address, IMDSv2 and encrypted EBS. Run `packer init` and `packer validate` before building.

## Enroll and boot

Provision three files from the control plane:

- `cache.env` sets the guest bucket, owner, KMS key, manifest digest and S3 version ids.
- `helper.json` selects the enrolled boot, runner user, cgroup parent, state directory, guest cache and verification key.
- `worker-api.json` points at the helper socket, worker socket directory and journal path, and sets the release digest plus worker and drain keys.

Keep cache and VM state on the same local block filesystem. The cache holds two immutable releases so rollback can reuse verified bytes.
