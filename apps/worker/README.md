# worker

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.3.14. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Fenced worker cutover

1. Stop admission or pause the web deployment. Drain and stop every legacy
   worker. Confirm no legacy session is running and confirm its Docker workloads
   have stopped before migrating.
2. Apply the reviewed database migrations separately. Deploy the matching web
   and worker release together. The worker refuses startup when a legacy
   running session still has generation zero.
3. Confirm a queued session gets one attempt, progress persists, stop targets
   that attempt, and the attempt ends. Then restore normal admission.

An expired attempt keeps its claim until recovery verifies its sandbox has
stopped. A stale worker cannot renew its lease or persist results. An operator
must reconcile the sandbox and pending external operations before releasing a
stuck attempt. The Docker development runtime does not provide Firecracker's
independent execution deadline.

For rollback, pause admission and stop all fenced workers. Verify all attempts
have ended and their workloads have stopped before starting any legacy worker.
Keep the additive attempt schema in place. The GitHub repository identity
migration has additional rollback constraints in the web README.
