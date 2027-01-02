# Forge web control plane image. No secrets are baked in; runtime env arrives via ECS secrets.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip \
    && rm -rf /var/lib/apt/lists/*

# Bun runtime, pinned to the repository's packageManager version and verified
# against the release checksum instead of piping a mutable installer script.
ARG BUN_VERSION=1.3.14
ARG BUN_SHA256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f
RUN curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
    && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
    && unzip -q /tmp/bun.zip -d /tmp \
    && install -m 0755 /tmp/bun-linux-x64/bun /usr/local/bin/bun \
    && ln -s bun /usr/local/bin/bunx \
    && rm -rf /tmp/bun.zip /tmp/bun-linux-x64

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

# Runtime stage: Next standalone output plus static assets only. No source,
# workspace dev dependencies, or build tools ship in the final image.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public
RUN install -d -o node -g node /app/apps/web/.next/cache

EXPOSE 3000
USER node
CMD ["node", "apps/web/server.js"]
