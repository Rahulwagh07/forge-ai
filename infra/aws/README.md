# Forge AWS staging foundations

These CloudFormation templates cover durable checkpoint storage, application
image storage, and the staging database. They take network and role inputs
from separate staging infrastructure. Runner release artifacts continue to
use their own S3 bucket and KMS key.

| Template         | Resources                                                                                                               | Required inputs                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `artifacts.yaml` | Private versioned checkpoint bucket, checkpoint KMS key, scoped worker and publisher policies, immutable ECR repository | S3 endpoint ID and separate preprovisioned IAM roles                                                        |
| `database.yaml`  | Private encrypted RDS PostgreSQL, TLS enforcement, managed administrator secret, seven days of automated backups        | Private database subnets spanning two AZs, task security groups, approved engine version and instance class |

Run the regional schema check from the repository root.

```bash
cfn-lint --regions ap-southeast-2 --template infra/aws/artifacts.yaml infra/aws/database.yaml
```

Review the AWS Free account plan and credit balance before preparing an
approved staging change set. Verify service and feature availability in
Sydney independently of credit balance. The database is a single-AZ staging
instance. Test point-in-time restore and measure recovery before using this
configuration for tenant traffic.

The session bucket accepts create-only uploads with the configured KMS key.
Only requests through the supplied S3 endpoint can read, write or delete
workspace object versions. Authorize the endpoint and workload IAM policies
together. Use isolated staging roles with no inherited S3 or KMS permissions.
Keep S3 Bucket Keys disabled so KMS access can be scoped to the workspace
object prefix. Preserve ready checkpoint versions for the approved recovery
window. Retained buckets and keys require deliberate cleanup when retiring
staging.

Use the database administrator secret only during privileged bootstrap.
Create purpose-specific database identities for application tasks and schema
migrations. Require clients to verify the RDS certificate and endpoint.
Allow database ingress from the application and migration task groups.
Place the Firecracker hosts outside these groups.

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
   Deploy once; it is the bootstrap stack.
2. **Database — RDS or Neon.** `database.yaml` deploys a private encrypted
   RDS PostgreSQL instance when you want everything inside the VPC. For an
   external managed Postgres such as Neon, skip `database.yaml` entirely:
   create a Neon project in `ap-southeast-2`, copy the **pooled** connection
   string, and store it in the `forge/<env>/database-url` secret as
   `postgresql://user:pass@<host>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`.
   The migration task and all services read `DATABASE_URL` from that secret,
   so no template changes are needed. Neon compute scales to zero when idle,
   which suits intermittent beta deployments; expect a cold-start delay on
   the first query after inactivity.
3. **`artifacts.yaml`** — checkpoint bucket + KMS, ECR repository, scoped IAM
   policies for the worker and publisher task roles.
4. **Populate secrets.** Every `forge/<env>/*` secret created by foundation is
   created empty. Fill them before deploying compute:
   - `database-url`, `redis-url` (endpoint + credentials), `next-auth-secret`,
     `google-client-id`, `google-client-secret`,
     `github-app-id`, `github-app-private-key`, `github-app-client-id`,
     `github-app-client-secret`, `github-webhook-secret`, `opencode-api-key`
   - `runner-tls-ca`, `runner-client-cert`, `runner-client-key`: the mutual-TLS
     material the worker fleet uses to reach runner worker APIs. The server
     side uses `runner-server-cert`/`runner-server-key` with a
     `*.compute.internal` SAN issued by the same CA.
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
7. **`runners.yaml`** — runner release bucket, KMS key, instance policy, launch
   template, ASG. Requires the approved runner AMI, the approved guest release
   parameters (`GuestDigest`, `GuestManifestVersion`, `GuestSignatureVersion`,
   `GuestKernelSha256`, `GuestRootfsSha256`, `GuestVerificationKey`,
   `GuestBucketName`, `GuestKmsKeyArn`, `GuestBucketOwner`) and the secret ARNs
   from foundation. Upload `runner-bootstrap.sh` to
   `s3://forge-runner-releases-<env>-<account>/bootstrap/runner-bootstrap.sh`
   before the first instance launch; instances fetch it during UserData.
8. **`monitoring.yaml`** — CloudWatch alarms and SNS notifications. Deploy last
   via `deploy-staging.sh monitoring` once compute and runners exist.

### GitHub Actions

- `ci.yml` runs typecheck and lint on every PR and push to `main`.
- `deploy.yml` builds and pushes the web and worker images to the
  `forge-application` ECR repository on `main` and deploys the compute and
  monitoring stacks. It assumes the `forge-<env>-github-deploy` role via OIDC;
  configure `FORGE_DEPLOY_ROLE_ARN`, `FORGE_AWS_REGION`, `FORGE_CERTIFICATE_ARN`,
  `FORGE_DOMAIN_NAME`, `FORGE_APPROVED_RELEASES`, `FORGE_PUBLICATION_TARGET`
  and `FORGE_ALARM_EMAIL` as repository/environment variables.
- Runner fleet changes are deployed manually with `runners.yaml` because they
  require a new approved AMI and guest release parameters.
