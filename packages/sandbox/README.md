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

Ask mode runs with a read-only checkout. Agent mode adds bounded regular-file
writes and edits when checkpoint storage is configured. It keeps shell commands
and GitHub publication disabled. The worker saves and verifies the changed files
at write boundaries, then commits checkpoint metadata and the corresponding tool
result together in PostgreSQL. Stop and completion destroy the guest. Resume
rebuilds the pinned checkout in a fresh guest and reapplies the latest verified
changes. The workspace checkpoint carries file data and identity, never guest
memory, processes, or credentials.

For WSL development and tests, add `checkpoints` to the worker JSON:

```json
{
  "type": "local",
  "directory": "/private/worker-checkpoints",
  "keyFile": "/private/worker-checkpoint-key.hex"
}
```

Create the directory with mode `0700` and use a mode `0600` worker-owned file
containing a 32-byte AES key as 64 hex characters. Production rejects the local
backend. For production, configure `type: "s3"`, a separate private versioned
`bucket`, its 12-digit `owner`, AWS `region`, the full `kmsKeyArn`, and the
absolute path to AWS CLI v2 as `cli`. The worker role needs conditional writes,
version-scoped reads and deletion in `workspace/v1/`, and access to the selected
KMS key. Superseding a checkpoint or deleting a session queues cleanup in
PostgreSQL. The worker deletes each queued object by exact version.
Configuration for production lifecycle cleanup of unreferenced uploads requires
qualification with the deployed bucket.

The worker keeps the host reserved if guest cleanup cannot be confirmed.
Recovery of an abandoned runner reservation requires the fleet reconciler.

Run the browser startup gate from a configured test environment. Use a production web build and keep the checkout in the Linux filesystem when running from WSL:

```bash
SANDBOX_PROVIDER=firecracker bun run test:e2e tests/agent-chat/firecracker-startup.spec.ts tests/agent-chat/firecracker-stop-resume.spec.ts
```

The fixture supplies model responses. The browser verifies a successful real
repository read from Firecracker through the application's durable event stream.

The startup test attaches `firecracker-startup.json` with browser and worker
timing marks. These show submission, queue claim, GitHub authentication, shallow
fetch, guest boot, archive transfer and unpack, model request, first tool result,
and durable delivery to the browser. Checkout and guest boot can overlap. The
test enables `FORGE_TRACE_STARTUP=1` for its worker. The timing log carries
timestamps, transfer sizes, and session identity.

Firecracker workers use Redis queue notifications after PostgreSQL commits.
PostgreSQL still owns task selection and reservations, and the existing poll
continues when a notification is missed or Redis is unavailable.
