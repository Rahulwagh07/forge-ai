# agent-core

The agent loop the worker runs. It handles prompts, model calls, tool execution, retries, guards and context compaction.

## Models

Routes come from `FORGE_MODELS` in `provider:model` form. Set the API key for each provider you configure.

## Tools

`readFile`, `editFile`, `writeFile`, `grep`, `find`, `listDir`, `runCommand`, `commitAndOpenPR` and `finishSession`. Ask mode runs read-only. Agent mode can write inside the sandbox.
