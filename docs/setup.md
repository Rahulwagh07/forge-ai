# Local setup

What you need:

- Bun 1.3.14+
- Node 18+
- Docker
- A GitHub App and Google OAuth credentials

## Environment

Create `.env` at the repo root and fill these in:

```bash
DATABASE_URL=
REDIS_URL=
NEXTAUTH_SECRET=
NEXTAUTH_URL=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_APP_ID=
GITHUB_APP_PRIVATE_KEY=
GITHUB_APP_CLIENT_ID=
GITHUB_APP_CLIENT_SECRET=
GITHUB_WEBHOOK_SECRET=
```

Add the API key for your model provider. In the GitHub App settings, set both the setup URL and OAuth callback URL to `/api/github/callback` on the Forge origin. The connect flow installs the app and binds the installation to the signed-in user. Linking an organization needs GitHub to confirm active admin membership. If your app slug is not `forge-ai-swe`, set `GITHUB_APP_SLUG`.

## Steps

From the repo root:

```bash
bun install
docker compose up -d
bun run sandbox:image
```

Set up the database:

```bash
cd packages/db
bun run generate
bun run migrate
```

Start each service from the repo root, in its own terminal:

```bash
cd apps/web && bun run dev          # web on http://localhost:3000
cd apps/worker && bun run dev       # worker
cd apps/worker && bun run publisher # publisher
```

Open http://localhost:3000.

## Firecracker locally

Sessions use Docker by default. To run them in Firecracker on Linux/KVM or Ubuntu WSL, see [packages/sandbox](../packages/sandbox/README.md#firecracker) and [services/firecracker/ami](../services/firecracker/ami/README.md).
