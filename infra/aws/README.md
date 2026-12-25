# AWS deployment

Forge runs web, worker and publisher on ECS Fargate. Firecracker sandboxes run on EC2. CloudFormation creates the network, application roles, secrets, storage, services and monitoring. Set up the account once, then deploy through GitHub Actions.

## Prerequisites

- Fork or copy this repository and enable GitHub Actions. Create a `staging` environment under Settings > Environments and allow deployments from `main`.
- Use Linux x86-64 or WSL with Bash, AWS CLI v2, GitHub CLI, Docker, `jq`, Python 3, OpenSSL, Rust, a C/C++ toolchain, CMake, `pkg-config`, `xxd`, `unzip` and `e2fsprogs`. AMI builds need Packer 1.14.3+ and private SSH access to the builder. Guest verification needs `/dev/kvm`.
- Choose one AWS region and two availability zones. Check EC2 On-Demand vCPU and Fargate quotas for builds, runners and rollout surge capacity. Verify that your runner instance type exposes `/dev/kvm` before building its AMI.
- Create a reachable PostgreSQL database, such as Neon, with a TLS connection URL. ECS and the machine running `deploy-runners.sh` must both reach it. The templates do not create PostgreSQL.
- Own a domain. Request an ACM public certificate in the deployment region, add its DNS validation record and wait for `Issued`.
- Create a GitHub App and Google OAuth web client for `https://<domain>`. Use `/api/auth/callback/google` for Google and `/api/github/callback` for both GitHub App setup and OAuth callback URLs. Set the GitHub webhook URL to `/api/webhooks/github`. Give the app repository Contents, Pull requests and Administration read/write permissions, plus Metadata read access. Install it on the publication repository. Enable installation and installation repository webhook events.
- Obtain an OpenCode or Hoonify API key. The default model uses OpenCode.

Setup creates paid NAT, VPC endpoints, Fargate services, Redis, a load balancer and EC2 instances. Charges start before the application is ready.

## Account setup

Sign in with an administrative setup identity using `aws login` or your configured AWS profile. CI uses OIDC. From the repository root, export your account and repository settings.

```bash
export AWS_REGION=ap-southeast-2
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export FORGE_AVAILABILITY_ZONES=ap-southeast-2a,ap-southeast-2b
export FORGE_GITHUB_REPOSITORY=owner/repo
export FORGE_TEMPLATE_BUCKET=forge-templates-$AWS_ACCOUNT_ID-$AWS_REGION
export FORGE_GUEST_BUCKET_NAME=forge-guests-$AWS_ACCOUNT_ID-$AWS_REGION
export FORGE_GUEST_BUCKET_OWNER=$AWS_ACCOUNT_ID
```

In S3, create both buckets in this region with Block Public Access enabled and Bucket owner enforced. Enable versioning on the guest bucket. In KMS, create a symmetric encryption key for guest artifacts, retain the default account administration policy and enable rotation. Export the new key ARN.

```bash
export FORGE_GUEST_KMS_KEY_ARN="arn:aws:kms:<region>:<account>:key/<id>"
```

Set guest bucket default encryption to this key. Keep the bucket, key and deployment in the same account. Publishers need `s3:PutObject`, `s3:GetObject`, `s3:GetObjectVersion`, `s3:ListBucket`, `kms:GenerateDataKey` and `kms:Decrypt`. Scope access to the guest bucket and key. The runner stack grants its instance role guest read and decrypt access. Do not add bucket or key policy denies that block it. Foundation creates the S3 gateway endpoint.

In IAM, create `forge-staging-runner-deploy` as a [CloudFormation service role](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html). Its trust policy must allow `cloudformation.amazonaws.com` to call `sts:AssumeRole`. Attach `AmazonEC2FullAccess`, `AutoScalingFullAccess`, `AmazonS3FullAccess`, `AWSKeyManagementServicePowerUser` and `CloudWatchLogsFullAccess` for the resources in [runners.yaml](runners.yaml). These managed policies are broad. Scope them to the deployment before granting other operators access.

Add an inline policy granting the IAM permissions below. Replace `<account>` and prefix each action with `iam:`.

| Resource | Actions |
| --- | --- |
| `arn:aws:iam::<account>:policy/forge-staging-runner-instance` | `CreatePolicy`, `CreatePolicyVersion`, `DeletePolicy`, `DeletePolicyVersion`, `GetPolicy`, `GetPolicyVersion`, `ListPolicyVersions`, `ListEntitiesForPolicy`, `TagPolicy`, `UntagPolicy` |
| Foundation `RunnerTaskRoleArn` output | `GetRole`, `AttachRolePolicy`, `DetachRolePolicy`, `ListAttachedRolePolicies`, `PassRole` |

The KMS managed policy only covers key creation and inspection. Add `kms:PutKeyPolicy`, `kms:EnableKeyRotation`, `kms:DisableKeyRotation`, `kms:UpdateKeyDescription`, `kms:ScheduleKeyDeletion` and `kms:CancelKeyDeletion` on `arn:aws:kms:<region>:<account>:key/*`, restricted by `aws:ResourceTag/Application=forge-staging-runners`.

Finish the second statement after foundation creates the runner role. Limit `PassRole` to `iam:PassedToService=ec2.amazonaws.com` in a separate statement. The setup identity needs permission to pass the deployment role to CloudFormation. Create the Auto Scaling service-linked role in IAM if absent, and allow the setup identity to create ECS, ElastiCache and load balancing service-linked roles on first use.

```bash
export FORGE_RUNNER_DEPLOY_ROLE_ARN=arn:aws:iam::$AWS_ACCOUNT_ID:role/forge-staging-runner-deploy
gh auth login
gh api repos/$FORGE_GITHUB_REPOSITORY/actions/oidc/customization/sub
```

If the OIDC response includes `sub_claim_prefix`, export its exact value as `FORGE_GITHUB_OIDC_SUBJECT_PREFIX` before deploying foundation. New repositories using immutable subjects need `repo:owner@OWNER_ID/repo@REPO_ID`. Obtain IDs with `gh api users/owner --jq .id` and `gh api repos/owner/repo --jq .id`. Leave the variable unset only for the legacy `repo:owner/repo` format. See [GitHub OIDC setup](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws). Foundation creates the GitHub OIDC provider. If the account already has a provider for `token.actions.githubusercontent.com`, adapt `templates/deployment.yaml` to reference it before deployment.

```bash
bash infra/aws/deploy-staging.sh foundation
bash infra/aws/deploy-staging.sh artifacts
aws cloudformation describe-stacks --stack-name forge-staging-foundation \
  --query 'Stacks[0].Outputs' --output table
```

Save the outputs and finish the runner deployment role permissions above.

## Secrets

Populate Secrets Manager under `forge/staging/`. [templates/secrets.yaml](templates/secrets.yaml) lists every name. Keep credentials and private keys outside Git.

| Secrets | Value |
| --- | --- |
| `database-url` | PostgreSQL URL with TLS |
| `google-client-id`, `google-client-secret` | Google OAuth credentials |
| `github-app-id`, `github-app-client-id`, `github-app-client-secret` | GitHub App credentials |
| `github-app-private-key` | GitHub App PEM private key |
| `nextauth-secret`, `github-webhook-secret` | Generated by foundation. Copy the webhook secret into the GitHub App settings |
| `opencode-api-key`, `hoonify-api-key` | Keys for the providers you use |
| `runner-tls-ca` | Private fleet CA certificate in PEM format |
| `runner-tls-cert`, `runner-tls-key` | Worker client certificate with `clientAuth` and its PEM key |
| `runner-server-cert`, `runner-server-key` | Runner certificate with `serverAuth` and its PEM key |
| `worker-ed25519-key`, `runner-drain-key` | Separate Ed25519 PEM private keys |
| `worker-signing-pub`, `runner-drain-pub` | Matching raw 32-byte public keys as 64 lowercase hex characters |

Generate each Ed25519 pair locally with OpenSSL.

```bash
umask 077
openssl genpkey -algorithm ED25519 -out worker.pem
openssl pkey -in worker.pem -pubout -outform DER | tail -c 32 | xxd -p -c 32
```

Repeat for `drain.pem` and an offline `guest-signing.pem`. Keep the printed public keys with their corresponding private keys. The guest signing private key stays with the release publisher and does not go into Secrets Manager.

For TLS, use OpenSSL to create a fleet CA and worker/server CSRs.

```bash
openssl req -x509 -newkey rsa:3072 -nodes -keyout ca.key -out ca.pem \
  -days 365 -subj /CN=forge-fleet-ca
openssl req -new -newkey rsa:3072 -nodes -keyout client.key -out client.csr \
  -subj /CN=forge-worker
openssl req -new -newkey rsa:3072 -nodes -keyout server.key -out server.csr \
  -subj /CN=forge-runner
printf 'extendedKeyUsage=clientAuth\n' > client.ext
printf 'extendedKeyUsage=serverAuth\nsubjectAltName=DNS:*.ap-southeast-2.compute.internal\n' > server.ext
openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 90 -extfile client.ext -out client.pem
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 90 -extfile server.ext -out server.pem
```

Replace the server DNS suffix with the actual EC2 private DNS suffix in your region. Upload `ca.pem`, `client.pem`, `client.key`, `server.pem` and `server.key` to the corresponding secrets. Keep the CA private key offline and renew certificates before expiry. Upload PEM files using `file://` to preserve their formatting.

```bash
aws secretsmanager put-secret-value --secret-id forge/staging/worker-ed25519-key \
  --secret-string file://worker.pem
```

## Runner release

Use your own release, following the [Firecracker build guide](../../services/firecracker/ami/README.md). Do not reuse the checked-in AMI, guest versions or release digest.

1. Obtain a Firecracker-compatible x86-64 kernel, static BusyBox, Firecracker v1.18.0 archive and AWS CLI v2 archive. Verify upstream checksums.
2. Run `bash services/firecracker/scripts/build-guest-release.sh NEW_OUTPUT_DIR VMLINUX KERNEL_SHA256 STATIC_BUSYBOX BUSYBOX_SHA256` with your files and a new output directory.
3. Run `bash services/firecracker/scripts/build-ami-bundle.sh NEW_OUTPUT_DIR FIRECRACKER_ARCHIVE ARCHIVE_SHA256 AWS_CLI_ZIP AWS_CLI_SHA256 GUEST_PUBLIC_KEY_HEX`. Put the bundle's `forge-firecracker-artifacts` on `PATH` and export `GUEST_PUBLIC_KEY_HEX` as the raw guest signing public key.
4. Produce and review the guest SBOM and build provenance. Upload using `bash services/firecracker/scripts/publish-guest-release.sh objects BUCKET OWNER KMS_KEY IMAGE_DIRECTORY SBOM PROVENANCE NEW_MANIFEST`. Use your guest bucket and key. Verify the guest on a trusted KVM host before signing.
5. Sign the exact manifest signing input with the offline guest key, then publish the manifest and signature.

```bash
forge-firecracker-artifacts signing-input manifest.json > signing-input.bin
openssl pkeyutl -sign -rawin -inkey guest-signing.pem \
  -in signing-input.bin -out manifest.sig
bash services/firecracker/scripts/publish-guest-release.sh manifest \
  "$FORGE_GUEST_BUCKET_NAME" "$FORGE_GUEST_BUCKET_OWNER" "$FORGE_GUEST_KMS_KEY_ARN" \
  manifest.json manifest.sig "$GUEST_PUBLIC_KEY_HEX"
```

Use separate object upload and manifest promotion AWS roles, scoped to `artifacts/` and `manifests/` respectively. Save the returned manifest digest and S3 version IDs.

Create a temporary builder security group allowing SSH only from the Packer machine. Choose a foundation subnet reachable over private networking, and run Packer in that VPC or through a VPN. Allow outbound access for provisioning. Choose an approved Ubuntu x86-64 source AMI with systemd, `jq`, `unzip`, `flock` and `timeout`. Create a symmetric KMS key for encrypted EBS snapshots and add the [Auto Scaling key policy statements](https://docs.aws.amazon.com/autoscaling/ec2/userguide/key-policy-requirements-EBS-encryption.html) for `AWSServiceRoleForAutoScaling`.

Create a private `runner.pkrvars.hcl` pointing to your builder resources and bundle.

```hcl
region            = "ap-southeast-2"
source_ami        = "ami-<ubuntu-image>"
subnet_id         = "subnet-<builder-subnet>"
security_group_id = "sg-<builder-ssh-group>"
kms_key_id        = "arn:aws:kms:<region>:<account>:key/<ebs-key>"
release_name      = "my-first-release"
bundle_directory  = "/absolute/path/to/bundle"
```

```bash
packer init services/firecracker/ami/runner.pkr.hcl
packer validate -var-file=runner.pkrvars.hcl services/firecracker/ami/runner.pkr.hcl
packer build -var-file=runner.pkrvars.hcl services/firecracker/ami/runner.pkr.hcl
```

Replace the deployment-specific values in `infra/aws/staging-runner-release.json` using the release outputs below.

| Field | Source |
| --- | --- |
| `EnvironmentName` | `staging` |
| `AmiId`, `InstanceType` | New regional AMI ID and verified KVM-capable instance type |
| `GuestDigest`, `GuestManifestVersion`, `GuestSignatureVersion` | Manifest publisher output |
| `GuestKernelSha256`, `GuestRootfsSha256` | SHA-256 of guest `vmlinux` and `rootfs.ext4` |
| `GuestVerificationKey` | Raw guest signing public key as lowercase hex |
| `RunnerBinSha256` | Empty string to use the AMI binaries, or SHA-256 of a replacement binary archive |
| `ApprovedRunnerRelease` | Combined release digest computed below |

Compute `ApprovedRunnerRelease` using the exact bundle and guest files that will boot. The calculation below matches `HelperConfig::release_digest`, including its domain prefixes.

```bash
python3 - /absolute/path/to/bundle /absolute/path/to/guest manifest.json <<'PY'
import hashlib, pathlib, sys
bundle, guest, manifest = map(pathlib.Path, sys.argv[1:])
digest = lambda path: hashlib.sha256(path.read_bytes()).digest()
assets = b''.join(digest(path) for path in (
    bundle / 'jailer', bundle / 'firecracker', guest / 'vmlinux', guest / 'rootfs.ext4'))
release = hashlib.sha256(b'forge-jailer-release-v1\0' + assets).digest()
print(hashlib.sha256(b'forge-jailer-cached-release-v1\0' + release + digest(manifest)).hexdigest())
PY
```

If replacing AMI binaries, package the three files at the archive root and pin the archive's SHA-256.

```bash
tar -C /absolute/path/to/bundle -czf forge-runner-bin.tar.gz \
  forge-firecracker-artifacts forge-firecracker-jailer forge-firecracker-worker-api
sha256sum forge-runner-bin.tar.gz
```

Keep the exact pinned archive. Remove the temporary builder security group and any build resources left after Packer finishes.

## GitHub variables

Set these under Settings > Secrets and variables > Actions > Variables at repository scope. Build and deploy jobs use the `staging` environment, but the runner job reads repository variables.

| Variable | Value |
| --- | --- |
| `FORGE_DEPLOY_ROLE_ARN` | Foundation `GithubDeployRoleArn` output |
| `FORGE_AWS_REGION` | Deployment region |
| `FORGE_DOMAIN_NAME` | Public hostname without `https://` |
| `FORGE_CERTIFICATE_ARN` | Issued regional ACM certificate ARN |
| `FORGE_PUBLICATION_TARGET` | `repoId:owner/repo:branch`. Get the numeric ID with `gh api repos/owner/repo --jq .id` |
| `FORGE_GUEST_BUCKET_NAME` | Your versioned guest bucket |
| `FORGE_GUEST_BUCKET_OWNER` | Your AWS account ID |
| `FORGE_GUEST_KMS_KEY_ARN` | Guest artifact key ARN |
| `FORGE_APPROVED_RELEASES` | Your `ApprovedRunnerRelease` digest |
| `FORGE_ALARM_EMAIL` | Email for CloudWatch alarms |
| `FORGE_GITHUB_APP_SLUG` | Your app slug, default `forge-ai-swe` |

Optional variables are `FORGE_MODELS` (comma-separated provider:model values, default `opencode:mimo-v2.6-flash`), `FORGE_RUNNER_COUNT` (1-4), `FORGE_WEB_COUNT` (0-4), `FORGE_WORKER_COUNT` (0-4) and `FORGE_PUBLISHER_COUNT` (0-2). Services default to one instance on first deployment.

## Deploy

Commit the release JSON and push to `main`. [deploy.yml](../../.github/workflows/deploy.yml) builds and pushes images, runs database migrations, deploys ECS services and alarms, then rolls the runner fleet. Build and deploy jobs use the `staging` OIDC subject. The runner job uses the `main` branch subject.

If `RunnerBinSha256` is nonempty, upload the archive once after the ECS deployment and database migrations complete. Run the command below with the setup identity, guest variables and runner deployment role exported.

```bash
FORGE_RUNNER_ARCHIVE=/absolute/path/to/forge-runner-bin.tar.gz \
  bash infra/aws/deploy-runners.sh
```

This creates or reuses the release bucket, uploads the archive and enrolls runners. Retry the failed runner job if CI reached it before the upload. An empty `RunnerBinSha256` uses the AMI binaries and needs no upload.

Read `LoadBalancerDnsName` from the compute stack outputs. Point your hostname to it using a CNAME, or a Route 53 alias for an apex domain. Confirm the alarm subscription email. Open `https://<domain>`, sign in, connect the GitHub App and run a session. Verify healthy ECS services and successful enrollment of the approved runner release.

Application changes now deploy on each push to `main`. Run foundation and artifacts changes locally with the setup identity. Keep guest versions and AMIs while active releases need them. After manual resource deletion, repair the affected CloudFormation stacks and restore or replace secrets, keys and release artifacts before deploying again.
