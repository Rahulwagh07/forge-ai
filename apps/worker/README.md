# worker

Claims queued sessions, runs the agent loop, manages sandboxes and checkpoints, and writes events and diffs. The publisher runs as a separate process from the same code.

## Run

From the repo root:

```bash
cd apps/worker
bun run dev
```

The publisher:

```bash
cd apps/worker
bun run publisher
```

The worker needs `DATABASE_URL`, `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`, plus the API key for each model provider. Local sandboxes use Docker by default.
