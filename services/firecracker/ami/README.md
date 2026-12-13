# Firecracker runner releases

The release separates guest artifacts in versioned S3 from the EC2 runner AMI. A deployment pins the approved AMI and guest manifest digest together. The worker API starts only after the jailer verifies the selected guest and the runner reports the same release digest.

## Build, sign, and publish a guest

1. Build on a trusted Linux x86-64 checkout. Use `scripts/build-guest-release.sh` with an approved kernel and static BusyBox, each pinned by SHA-256. Generate SBOM and provenance for those exact build outputs using the build environment's approved scanners and attestation tooling.
2. With the object upload role, run `scripts/publish-guest-release.sh objects` with the private versioned bucket, its account ID, the full KMS key ARN, the guest output directory, the evidence files, and a new manifest path. The command records each object's S3 VersionId and SHA-256 in the manifest.
3. Verify the guest through real KVM and review the SBOM and provenance before signing. Keep the Ed25519 private key in the signing environment. The manifest signs its exact bytes with a domain prefix.

```bash
forge-firecracker-artifacts signing-input manifest.json > manifest.signing-input
openssl pkeyutl -sign -rawin -inkey ed25519-private.pem \
  -in manifest.signing-input -out manifest.sig
```

4. With the promotion role, run `scripts/publish-guest-release.sh manifest` with the bucket, account ID, full KMS key ARN, manifest, detached signature, and trusted raw Ed25519 public key in hex. Save the printed manifest digest and the two S3 version IDs for enrollment. Bucket policies and the VPC endpoint are provisioned separately. Grant the runner `s3:GetObjectVersion` and scoped KMS decrypt access to the approved artifacts.

## Build the runner AMI

Run `scripts/build-ami-bundle.sh` with the approved Firecracker v1.18.0 release archive, AWS CLI v2 archive, their SHA-256 digests, and the raw Ed25519 public key in hex. Use the resulting directory as Packer's `bundle_directory`.

The source must be an approved Ubuntu x86-64 AMI with systemd, tracking for its installed OS packages, and `jq`, `unzip`, `flock`, and `timeout` available. Supply its exact AMI ID, private subnet and build security group, region, and EBS KMS key. Packer uses a private SSH address, IMDSv2, and encrypted EBS. Run `packer init` and `packer validate` from this directory before an approved AWS build. Record the manifest output alongside the tested host profile and guest release.

## Enroll and boot

Provision these files on each instance using the control-plane enrollment identity.

- `/etc/forge-firecracker/cache.env` sets `FORGE_GUEST_BUCKET`, `FORGE_GUEST_BUCKET_OWNER`, `FORGE_GUEST_KMS_KEY`, `FORGE_GUEST_MANIFEST_SHA256`, `FORGE_GUEST_MANIFEST_VERSION`, and `FORGE_GUEST_SIGNATURE_VERSION`. The KMS value is the full key ARN. Configure the instance role and region for the private S3 endpoint.
- Root-owned `helper.json` selects the enrolled boot, the `forge-runner` UID from the AMI, the dedicated `/sys/fs/cgroup/forge-firecracker` parent, state directory `/var/lib/forge-firecracker/state`, and a private helper socket under `/run/forge-firecracker`. Set `guest_cache.directory` to `/var/lib/forge-firecracker/cache`, `guest_cache.manifest_sha256` to the approved digest, and `guest_cache.verification_key` to the baked public key. Supply pinned artifact digests in `release` and use the baked `firecracker` and `jailer` paths under `/usr/local/libexec/forge-firecracker`. The helper selects the kernel and root filesystem paths from the verified cache.
- `worker-api.json` uses the same boot and helper socket, the private `/run/forge-firecracker/worker` socket directory, and `/var/lib/forge-firecracker/runner` for its journal. Set its release digest from `forge-firecracker-artifacts release-digest /etc/forge-firecracker/helper.json` and supply the worker and drain verification keys. Encode digests and keys as 32-byte JSON arrays. Give the unprivileged runner read access to this configuration.

The cache and jail state must reside on the same local block filesystem. The cache retains two immutable releases so an approved rollback can reuse verified bytes. When full, it rejects further installs. Remove a retired release only after draining the host and confirming no VM uses it. An invalid cache entry blocks startup and requires operator repair.

## Drain and replace an enrolled boot

The worker records readiness in PostgreSQL after its signed admission request
succeeds against the configured runner socket. Keep the runner ID stable and
give each new boot a fresh boot ID. An earlier boot holds the runner identity
until it is retired. An expired readiness report stops new reservations and
does not release existing ones.

Run the drain command from `apps/worker` with the original boot's
`FORGE_FIRECRACKER_CONFIG` and the authorized PostgreSQL connection. Supply
the separate drain key in a private file owned by the operator process.

```bash
bun run drain-runner /absolute/path/to/drain-key.pem
```

The command disables database admission before contacting the runner. Keep the
original boot and its reconciler reachable while outstanding attempts finish.
Exit code 2 means the drain is in progress. Run the command again after
cleanup. A successful exit confirms an empty runner inventory and no live
database reservations. The replacement can then enroll through its own
configured worker. PostgreSQL retains the old boot identity to reject delayed
readiness reports. A permanently unreachable host requires separate verified
termination evidence before any reservation can be released.

## Compare cached boot with a golden snapshot

Run the ignored benchmark on a disposable Linux x86-64 KVM host with the pinned
Firecracker binary and a verified guest cache owned by the benchmark user. The
selection JSON uses the same `directory`, `manifest_sha256`, and
`verification_key` fields as `guest_cache` in the helper config.

```bash
cd services/firecracker
export FORGE_BENCH_GUEST_SELECTION=/absolute/path/to/selection.json
export FORGE_BENCH_FIRECRACKER=/absolute/path/to/firecracker
# Use the digest of the binary extracted from the approved, verified archive.
export FORGE_BENCH_FIRECRACKER_SHA256="approved-binary-sha256"
cargo test --release --locked -p forge-firecracker-runner --lib \
  compare_cached_cold_boot_and_golden_restore -- --ignored --nocapture
```

The benchmark alternates forty boots and forty restores with the same image,
one vCPU, and 256 MiB of memory. It measures the vsock handshake and first
successful command from VMM launch, plus a separate 1 MiB upload over vsock.
Each run checks for an empty guest workspace, a unique request ID and marker,
and loopback-only networking. The test creates a private snapshot from an
untouched guest and checks that its contents remain unchanged across restores.
It uses the guest's current tmpfs workspace. The dedicated benchmark launches
the VMM directly and excludes jailer setup, scheduling, and repository checkout.
