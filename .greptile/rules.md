# Forge Code Review Rules

## Stack & Conventions

- TypeScript monorepo managed with **bun workspaces** and **turbo**. Never introduce npm/yarn lockfiles or package managers — `bun.lock` is the only lockfile.
- Linting is **oxlint**; formatting is **prettier** (enforced via `lint` script and husky pre-commit). Match the existing code style.
- `apps/web` is Next.js — follow App Router conventions already in use. `apps/worker` and `packages/*` are plain TypeScript run by bun.

## Agent Safety (highest priority)

This product runs an AI agent that reads and modifies user code inside sandboxes. Changes that affect this boundary deserve extra scrutiny:

- Flag anything that executes agent-controlled input on the host, outside the sandbox.
- Flag changes that weaken sandbox isolation (network access, filesystem mounts, seccomp, namespaces).
- Session/steering APIs must keep per-session isolation — no shared mutable state between sessions.
- Secrets and GitHub credentials must never be exposed to the agent's environment beyond what a task requires.

## General

- Async code must handle errors; don't swallow rejections silently.
- No `console.log` in library code — use the existing logging approach.
- DB access goes through `packages/db` (Prisma). Don't create parallel data-access paths.
- New dependencies should be justified; prefer what's already in the workspace.
