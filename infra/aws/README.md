# AWS deployment

Forge runs web, worker and publisher on ECS Fargate. Session sandboxes run on EC2 hosts in an Auto Scaling group using Firecracker. CloudFormation creates the network, IAM roles, secrets, storage, services and monitoring.

## First setup

Sign in to AWS and export:

```bash
export AWS_REGION=ap-southeast-2
export FORGE_AVAILABILITY_ZONES=ap-southeast-2a,ap-southeast-2b
export FORGE_TEMPLATE_BUCKET="<existing S3 bucket>"
export FORGE_GITHUB_REPOSITORY="<owner/repo>"
export FORGE_RUNNER_DEPLOY_ROLE_ARN="<CloudFormation role ARN for runners>"
```

From the repo root:

```bash
bash infra/aws/deploy-staging.sh foundation
bash infra/aws/deploy-staging.sh artifacts
```

Fill in the secrets in Secrets Manager under `forge/<env>/`. `templates/secrets.yaml` lists them.

## GitHub variables

Set these as repository variables under Settings > Secrets and variables > Actions > Variables:

| Variable                   | Value                                                  |
| -------------------------- | ------------------------------------------------------ |
| `FORGE_DEPLOY_ROLE_ARN`    | `GithubDeployRoleArn` output from the foundation stack |
| `FORGE_AWS_REGION`         | `ap-southeast-2`                                       |
| `FORGE_DOMAIN_NAME`        | public hostname for the web app                        |
| `FORGE_CERTIFICATE_ARN`    | ACM certificate ARN for that domain                    |
| `FORGE_PUBLICATION_TARGET` | `repoId:owner/repo:branch`                             |
| `FORGE_GUEST_BUCKET_NAME`  | bucket holding the guest images                        |
| `FORGE_GUEST_BUCKET_OWNER` | AWS account id that owns the bucket                    |
| `FORGE_GUEST_KMS_KEY_ARN`  | KMS key ARN for the guest images                       |
| `FORGE_APPROVED_RELEASES`  | your `ApprovedRunnerRelease` digest                    |
| `FORGE_ALARM_EMAIL`        | email for CloudWatch alarms                            |

## Runner release

`infra/aws/staging-runner-release.json` pins the guest release and runner AMI for this deployment. On a new AWS account those values belong to the original builder. Build your own guest release and AMI with [services/firecracker/ami](../../services/firecracker/ami/README.md), replace every field in the file, and set `FORGE_APPROVED_RELEASES` to your new `ApprovedRunnerRelease` digest.

## Deploy

Push to `main` starts `.github/workflows/deploy.yml`. It builds new web and worker container images, pushes them to ECR, runs database migrations, and updates the ECS services (web, worker and publisher) and their CloudWatch alarms.

Then it rolls the runner fleet. The runner job reads the AMI, instance type and guest release details from `staging-runner-release.json`, updates the runners stack, and replaces EC2 instances one at a time. Each new instance has to boot and enroll that exact release before the old one is drained and removed.

If the runner archive is missing on the first deploy, export `FORGE_GUEST_BUCKET_NAME`, `FORGE_GUEST_BUCKET_OWNER` and `FORGE_GUEST_KMS_KEY_ARN` and run:

```bash
FORGE_RUNNER_ARCHIVE=/path/to/forge-runner-bin.tar.gz bash infra/aws/deploy-runners.sh
```

Then retry the failed job.
