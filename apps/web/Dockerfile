# Forge web control plane image. No secrets are baked in; runtime env arrives via ECS secrets.
FROM node:22-bookworm-slim AS base

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:$PATH"
WORKDIR /app

# Copy workspace manifests first for layer caching
COPY package.json bun.lock turbo.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY e2e-tests/package.json e2e-tests/package.json
COPY packages/agent-core/package.json packages/agent-core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/github/package.json packages/github/package.json
COPY packages/redis/package.json packages/redis/package.json
COPY packages/sandbox/package.json packages/sandbox/package.json
COPY packages/typescript-config/package.json packages/typescript-config/package.json

RUN bun install --frozen-lockfile

COPY . .

# Placeholder env for build-time codegen and page data collection only; real values come from ECS secrets at runtime.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build \
    REDIS_URL=redis://localhost:6379 \
    NEXTAUTH_SECRET=build-time-placeholder-secret-0123456789abcdef \
    NEXTAUTH_URL=http://localhost:3000 \
    GOOGLE_CLIENT_ID=build-placeholder \
    GOOGLE_CLIENT_SECRET=build-placeholder \
    GITHUB_APP_ID=build-placeholder \
    GITHUB_APP_PRIVATE_KEY=build-placeholder \
    GITHUB_WEBHOOK_SECRET=build-placeholder \
    GITHUB_APP_SLUG=forge-ai-swe

RUN bun run --cwd packages/db generate

RUN bunx turbo run build --filter=web

EXPOSE 3000
CMD ["bun", "run", "--cwd", "apps/web", "start"]
