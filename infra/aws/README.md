# Forge AWS staging foundations

These CloudFormation templates cover durable checkpoint storage, application
image storage, and the staging compute plane. They take network and role
inputs from `foundation.yaml`. The application database is external (Neon);
runner release artifacts continue to use their own S3 bucket and KMS key.

| Template         | Resources                                                                                                               | Required inputs                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `artifacts.yaml` | Private versioned checkpoint bucket, checkpoint KMS key, scoped worker and publisher policies, immutable ECR repository | S3 endpoint ID and separate preprovisioned IAM roles |

Run the regional schema check from the repository root.

```bash
cfn-lint --regions ap-southeast-2 --template infra/aws/artifacts.yaml
```

Review the AWS Free account plan and credit balance before preparing an
approved staging change set. Verify service and feature availability in
Sydney independently of credit balance. Verify Neon point-in-time restore
and measure recovery before using this configuration for tenant traffic.

The session bucket accepts create-only uploads with the configured KMS key.
Only requests through the supplied S3 endpoint can read, write or delete
workspace object versions. Authorize the endpoint and workload IAM policies
together. Use isolated staging roles with no inherited S3 or KMS permissions.
Keep S3 Bucket Keys disabled so KMS access can be scoped to the workspace
object prefix. Preserve ready checkpoint versions for the approved recovery
window. Retained buckets and keys require deliberate cleanup when retiring
staging.

Use a dedicated Neon role for the application and a separate one for schema
migrations if you want tighter blast-radius separation. Require TLS
(`sslmode=require`) and keep the pooled endpoint for services. Database
ingress is implicit through the NAT gateway; the Firecracker hosts never
hold database credentials.

Configure image scanning at the ECR registry level and deploy the approved
image digest. Keep the current and previous approved digests available
through rollback. Complete private service links, workload identities, the
runner fleet, metrics and alarms before any staging rollout.

## Staging stack deployment order

All templates target one AWS account and region (default `ap-southeast-2`).
Validate locally before any deploy:

```bash
cfn-lint --regions ap-southeast-2 infra/aws/*.yaml
```

1. **`foundation.yaml`** — VPC, subnets, VPC endpoints, security groups, ECS
   task roles, application secrets, GitHub OIDC deploy role, VPC flow logs.
   Requires `GithubRepository` (owner/repo) and `GithubOidcThumbprint`.
   For repositories using immutable OIDC subjects, also set
   `GithubOidcSubjectPrefix` to the exact `sub_claim_prefix` returned by
   `gh api repos/OWNER/REPO/actions/oidc/customization/sub` (for example,
   `repo:octocat@123/forge@456`). The deploy role trusts that prefix with
   `:environment:staging` appended. Keep the stack parameters current after
   repository renames; a name-only subject does not match an immutable subject.
   Deploy once; it is the bootstrap stack.
2. **Database — Neon.** Create a Neon project in `ap-southeast-2` and copy
   the **pooled** connection string. Store it in the
   `forge/<env>/database-url` secret as
   `postgresql://user:pass@<host>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`.
   The migration task and all services read `DATABASE_URL` from that secret.
   Neon compute scales to zero when idle, which suits intermittent beta
   deployments; expect a cold-start delay on the first query after
   inactivity. If the pooler ever misbehaves for `migrate deploy`, point the
   migration task at the direct (non-pooled) endpoint instead.
3. **`artifacts.yaml`** — checkpoint bucket + KMS, ECR repository, scoped IAM
   policies for the worker and publisher task roles.
4. **Populate secrets.** Every `forge/<env>/*` secret created by foundation is
   created empty. Fill them before deploying compute:
   - `database-url`, `next-auth-secret`,
     `google-client-id`, `google-client-secret`,
     `github-app-id`, `github-app-private-key`, `github-app-client-id`,
     `github-app-client-secret`, `github-webhook-secret`, `opencode-api-key`
   - `runner-tls-ca`, `runner-client-cert`, `runner-client-key`: the mutual-TLS
     material the worker fleet uses to reach runner worker APIs. The server
     side uses `runner-server-cert`/`runner-server-key` with a SAN covering the
     regional private DNS names `RunnerFleet` dials, such as
     `*.ap-southeast-2.compute.internal`, issued by the same CA.
   - `worker-ed25519-key`: Ed25519 PEM the worker uses to sign admission
     requests; `worker-signing-pub` holds the matching public key hex.
   - `runner-drain-key` (private, operators only) and `runner-drain-pub`
     (public hex the runner accepts).
5. **Issue the public certificate.** Request an ACM certificate for
   `FORGE_DOMAIN_NAME` in the foundation region, validate via DNS, and pass
   the ARN to the compute deploy.
6. **`compute.yaml`** — ECS cluster, ALB, web/worker/publisher services,
   migration task definition, Redis. Deploy with `infra/aws/deploy-staging.sh`
   or `aws cloudformation deploy` using foundation/artifacts outputs plus the
   two immutable image digest URIs.
   The script creates services at zero tasks on the first deployment, runs
   `prisma migrate deploy` as a private ECS task, then starts the services.
   Subsequent deployments run migrations with the new worker image before
   updating services. A failed migration stops the rollout. Web and worker
   tasks use the Redis endpoint from this stack directly; the foundation
   `redis-url` secret is not required.
   Review and remove a failed `ROLLBACK_COMPLETE` compute stack before retrying.
7. **`runners.yaml`** — runner release bucket, KMS key, instance policy, launch
   template, ASG. Requires the approved runner AMI, the approved guest release
   parameters (`GuestDigest`, `GuestManifestVersion`, `GuestSignatureVersion`,
   `GuestKernelSha256`, `GuestRootfsSha256`, `GuestVerificationKey`,
   `GuestBucketName`, `GuestKmsKeyArn`, `GuestBucketOwner`) and the secret ARNs
   from foundation. Deploy with `deploy-runners.sh`, which uploads
   `runner-bootstrap.sh` to the content-addressed key
   `s3://forge-runner-releases-<env>-<account>/bootstrap/<sha256>/runner-bootstrap.sh`
   and points the launch template UserData at the same digest.
   The AMI's root snapshot is encrypted with a customer-managed KMS key; its key
   policy must allow `AWSServiceRoleForAutoScaling` (encrypt/decrypt/re-encrypt,
   generate-data-key, describe-key, create/list/revoke-grant) or ASG launches
   fail with `Client.InvalidKMSKey.InvalidState`.
   Pass `FORGE_RUNNER_DEPLOY_ROLE_ARN` to deploy through a scoped CloudFormation
   service role; without one, stack operations run as the caller.
8. **`monitoring.yaml`** — CloudWatch alarms and SNS notifications. Deploy last
   via `deploy-staging.sh monitoring` once compute and runners exist.

### GitHub Actions

- `ci.yml` runs typecheck and lint on every PR and push to `main`.
- `deploy.yml` builds and pushes the web and worker images to the
  `forge-application` ECR repository on `dev` and `main` and deploys the compute and
  monitoring stacks. It assumes the `forge-<env>-github-deploy` role via OIDC;
  configure `FORGE_DEPLOY_ROLE_ARN`, `FORGE_AWS_REGION`, `FORGE_CERTIFICATE_ARN`,
  `FORGE_DOMAIN_NAME`, `FORGE_APPROVED_RELEASES`, `FORGE_PUBLICATION_TARGET`
  and `FORGE_ALARM_EMAIL` as repository/environment variables. Builds run in
  parallel with registry layer caching, and components whose runtime inputs did
  not change reuse the currently deployed image digest, so infra-only pushes
  skip image builds entirely. When `FORGE_APPROVED_RELEASES` is unset the
  workflow falls back to `ApprovedRunnerRelease` in
  `staging-runner-release.json`.
- Runner fleet changes are deployed manually with
  `AWS_PROFILE=<profile> FORGE_RUNNER_DEPLOY_ROLE_ARN=<cfn-role> \
  infra/aws/deploy-runners.sh [release-json]` because they require a new
  approved AMI and guest release parameters. `FORGE_RUNNER_COUNT` (1-4)
  controls the ASG desired capacity.
