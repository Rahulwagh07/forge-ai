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
