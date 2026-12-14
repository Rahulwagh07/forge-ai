# Forge worker image: session consumer, publisher, and runner ops (drain/retire).
# Requires the AWS CLI at runtime for EC2 fleet discovery and checkpoint S3 access.
FROM node:22-bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip jq \
    && rm -rf /var/lib/apt/lists/*

# AWS CLI v2 for `aws ec2 describe-instances` and S3 checkpoint operations
RUN curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install --bin-dir /usr/local/bin --install-dir /usr/local/aws-cli \
    && rm -rf /tmp/awscliv2.zip /tmp/aws

RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:$PATH"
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

RUN bun install --frozen-lockfile

COPY . .
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build \
    bun run --cwd packages/db generate

WORKDIR /app/apps/worker
ENTRYPOINT ["/bin/bash", "/app/apps/worker/entrypoint.sh"]
CMD ["bun", "run", "start"]
