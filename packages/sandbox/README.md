# sandbox

The interface the worker runs sessions in. Docker is the local provider, Firecracker is the production one.

## Docker

The default provider. Build the image from the repo root:

```bash
bun run sandbox:image
```

## Firecracker

On Linux or Ubuntu WSL, set `SANDBOX_PROVIDER=firecracker` and point `FORGE_FIRECRACKER_CONFIG` at a private JSON file:

```json
{
  "runnerId": "<enrolled runner UUID>",
  "bootId": "<enrolled boot UUID>",
  "socket": "/run/forge-firecracker/worker/runner.sock",
  "releaseSha256": "<approved release digest>",
  "keyFile": "/path/to/private/worker-ed25519.pem"
}
```

The runner must already be enrolled with the signed guest release in its verified cache. The worker fetches the repo while the guest boots, then sends files over vsock. The guest has no network and never sees GitHub credentials.

Ask mode gets a read-only checkout. Agent mode can write files when checkpoint storage is configured. Stop and completion destroy the guest. Resume builds a fresh guest from the pinned checkout and the latest verified checkpoint.
