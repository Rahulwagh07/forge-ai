# Forge AWS Infrastructure

Forge runs the web app, worker and publisher on ECS Fargate. EC2 instances run Firecracker sandboxes.

## One-time setup

1. Sign in to AWS and export these variables in your shell. Replace the placeholders with your staging values.

   ```bash
   export AWS_REGION=ap-southeast-2
   export FORGE_AVAILABILITY_ZONES=ap-southeast-2a,ap-southeast-2b
   export FORGE_TEMPLATE_BUCKET="<existing S3 bucket name>"
   export FORGE_GITHUB_REPOSITORY="<owner/repo>"
   export FORGE_RUNNER_DEPLOY_ROLE_ARN="<CloudFormation service role ARN for runners>"
   ```

2. From the repository root, create the network, IAM roles and secrets, then the storage and image repository.

   ```bash
   bash infra/aws/deploy-staging.sh foundation
   bash infra/aws/deploy-staging.sh artifacts
   ```

3. In AWS Secrets Manager, fill in the [required secrets](templates/secrets.yaml) under `forge/staging/`.
4. In GitHub, open **Settings > Environments > staging**. Set `FORGE_DEPLOY_ROLE_ARN` to the foundation stack's `GithubDeployRoleArn` output. Add `FORGE_DOMAIN_NAME`, `FORGE_CERTIFICATE_ARN` and `FORGE_PUBLICATION_TARGET` (`repoId:owner/repo:branch`).

## Deploy

Push to `main`. [GitHub Actions](../../.github/workflows/deploy.yml) builds or reuses the web and worker images, runs database migrations, updates ECS and CloudWatch, then deploys the [pinned runner release](staging-runner-release.json).

If the runner archive is missing on the first deployment, run `FORGE_RUNNER_ARCHIVE=/path/to/forge-runner-bin.tar.gz bash infra/aws/deploy-runners.sh` with the matching archive, then retry the failed job.
