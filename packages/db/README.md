# db

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.3.14. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Local query baseline

Set `FORGE_MEASURE_DB=1` on both the web and worker processes in the local
Docker-backed test environment. Each process emits `db_query_sample` records
with statement count, total duration, and maximum duration per five-second
window. These counters omit SQL text and parameters and are disabled in production.

Run one fixture workload at a time and record its start and end times. Capture an
idle window before it so polling overhead is visible. Compare the same fixture,
worker count, and viewer count before and after changing the session path. Use
separate PostgreSQL statistics for server-side lock waits, rows, and WAL.

Run the 20-tool, 100-file fixture with
`FORGE_MEASURE_DB=1 bun run test:e2e --grep '100-file diff'`.

The first local Ubuntu WSL run completed the fixture in 33.1 seconds. The
worker emitted 243 query events totaling about 329 ms of client-observed
query time. The busiest five-second window contained 210 events. This is
a single Docker-backed run with one worker and one browser, including
background polling. It is a reference sample for the worker, with no web
or server-side PostgreSQL timings included.
