# web

Next.js app for the Forge UI, auth, repo sync, session APIs and the live SSE stream. In AWS it runs on ECS Fargate behind an HTTPS load balancer.

## Run

From the repo root:

```bash
cd apps/web
bun run dev
```

Open http://localhost:3000. Env vars and local setup are in [docs/setup.md](../../docs/setup.md).
