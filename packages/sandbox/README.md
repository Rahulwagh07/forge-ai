# sandbox

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.3.14. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Single-host Firecracker worker

On Linux or Ubuntu WSL, set `SANDBOX_PROVIDER=firecracker` and point
`FORGE_FIRECRACKER_CONFIG` at a private JSON file owned by the worker Unix user.
The runner must already be enrolled and have the approved signed guest in its
verified cache. Apply the database migrations before starting the worker.

```json
{
  "runnerId": "<enrolled runner UUID>",
  "bootId": "<enrolled boot UUID>",
  "socket": "/run/forge-firecracker/worker/runner.sock",
  "releaseSha256": "<release digest from forge-firecracker-artifacts release-digest>",
  "keyFile": "/path/to/private/worker-ed25519.pem"
}
```

Use mode `0600` on both files. The runner uses the corresponding worker public
key. Each active attempt reserves the host transactionally. The guest is
cold-booted from the local cache while the worker fetches the repository. The
worker sends bounded regular files over vsock and records the resolved commit
for subsequent Ask attempts. Symlinks and submodules are omitted. Installation
credentials stay in the worker, and the guest has no network interface.

This slice supports Ask sessions. The worker destroys the guest on completion,
and keeps the host reserved if cleanup cannot be confirmed. Recovery of an
abandoned reservation, Agent-mode writes, checkpoints, and publication require
the subsequent implementation work.

Run the browser startup gate from a configured test environment. Use a production web build and keep the checkout in the Linux filesystem when running from WSL:

```bash
SANDBOX_PROVIDER=firecracker bun run test:e2e tests/agent-chat/firecracker-startup.spec.ts
```

The fixture supplies model responses. The browser verifies a successful real
repository read from Firecracker through the application's durable event stream.
