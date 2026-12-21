# Forge

Forge is a coding agent that works in your repository. It reads the code, plans the change, edits files, runs the tests and hands you a pull request. Every run gets its own Firecracker VM.

![Forge workspace showing an agent session, its diff and a draft pull request review](docs/hero-dark.png)

## What it does

- Ask mode answers questions without changing files.
- Agent mode edits code, runs commands and tests, and fixes failures.
- Run several sessions on the same repo from any branch.
- Watch tool calls, diffs and status updates live.
- Steer a run, stop it, or resume later from a saved workspace checkpoint.
- Approve the final diff before Forge pushes a branch and opens a PR.
- Each session runs in its own Firecracker VM.

## Architecture

![Forge architecture](docs/architecture.png)

Forge runs three services on ECS Fargate: a Next.js web app, a worker and a publisher. Each session runs in a Firecracker VM on an EC2 runner. The guest has no network, so the worker fetches the repo and sends files over vsock. Checkpoints go to encrypted S3 storage.

## Setup

Local setup is in [docs/setup.md](docs/setup.md).

## Deploy

Forge runs on AWS with CloudFormation. A new deployment needs its own Firecracker guest release, runner AMI and release pins. See [infra/aws/README.md](infra/aws/README.md) for setup.

## Docs

- [Local setup](docs/setup.md)
- [AWS deployment](infra/aws/README.md)
- [Firecracker releases](services/firecracker/ami/README.md)
- [Sandbox providers](packages/sandbox/README.md)
- [Worker](apps/worker/README.md)
- [Web app](apps/web/README.md)
- [Database](packages/db/README.md)
- [Agent loop](packages/agent-core/README.md)
