# Forge worker image: session consumer, publisher, and runner ops (drain/retire).
# Requires the AWS CLI at runtime for EC2 fleet discovery and checkpoint S3 access.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip jq \
    && rm -rf /var/lib/apt/lists/*

# AWS CLI v2 for `aws ec2 describe-instances` and S3 checkpoint operations.
# Version and archive checksum are pinned so rebuilds are reproducible.
ARG AWS_CLI_VERSION=2.42.3
ARG AWS_CLI_SHA256=09a4a71458061ce4e6e8c1ddbeb5d128c219ef7c9906b7b92c3b542944c025c8
RUN curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_CLI_VERSION}.zip" -o /tmp/awscliv2.zip \
    && echo "${AWS_CLI_SHA256}  /tmp/awscliv2.zip" | sha256sum -c - \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install --bin-dir /usr/local/bin --install-dir /usr/local/aws-cli \
    && rm -rf /tmp/awscliv2.zip /tmp/aws

# Bun runtime, pinned to the repository's packageManager version and verified
# against the release checksum instead of piping a mutable installer script.
ARG BUN_VERSION=1.3.14
ARG BUN_SHA256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f
RUN curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
    && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
    && unzip -q /tmp/bun.zip -d /tmp \
    && install -m 0755 /tmp/bun-linux-x64/bun /usr/local/bin/bun \
    && rm -rf /tmp/bun.zip /tmp/bun-linux-x64

WORKDIR /app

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

RUN bun install --frozen-lockfile --filter worker --filter forge --filter "@repo/*"

COPY . .
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build \
    bun run --cwd packages/db generate

# Runtime stage: only the worker workspace, its workspace packages, and the
# installed dependency tree. Build tools and unrelated apps stay out.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runtime

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git jq \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /usr/local/aws-cli /usr/local/aws-cli
# /usr/local/bin/aws in the build stage is a symlink into the aws-cli bundle;
# COPY would dereference it and orphan libpython, so link it explicitly.
RUN ln -sfn /usr/local/aws-cli/v2/current/bin/aws /usr/local/bin/aws
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app
COPY package.json bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY apps/worker/package.json apps/worker/package.json
COPY --from=build /app/apps/worker/node_modules ./apps/worker/node_modules
COPY apps/worker/src apps/worker/src
COPY apps/worker/entrypoint.sh apps/worker/entrypoint.sh
# Copy from the build stage so generated artifacts (e.g. the Prisma client)
# are included; the build context does not contain them.
COPY --from=build /app/packages ./packages

ENV NODE_ENV=production
RUN install -d -m 0700 -o node -g node /run/forge
WORKDIR /app/apps/worker
USER node
ENTRYPOINT ["/bin/bash", "/app/apps/worker/entrypoint.sh"]
CMD ["bun", "run", "start"]
