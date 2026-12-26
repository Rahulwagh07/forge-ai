#!/bin/bash
# Materializes ECS-injected secrets into the protected files the worker fleet
# loader requires, then execs the container command.
set -euo pipefail

RUN=/run/forge
mkdir -p "$RUN"
chmod 700 "$RUN"

write_secret() {
  local path=$1 var=$2
  [ -n "${!var:-}" ] || return 0
  printf '%s' "${!var}" > "$path"
  chmod 600 "$path"
}

s3_store() {
  jq -n \
    --arg bucket "$FORGE_CHECKPOINT_BUCKET" \
    --arg owner "$FORGE_FLEET_ACCOUNT" \
    --arg region "$FORGE_FLEET_REGION" \
    --arg kms "$FORGE_CHECKPOINT_KMS_ARN" \
    --arg cli "$FORGE_AWS_CLI" \
    '{type:"s3",bucket:$bucket,owner:$owner,region:$region,kmsKeyArn:$kms,cli:$cli}'
}

if [ -n "${FORGE_FIRECRACKER_CONFIG:-}" ]; then
  write_secret "$RUN/ca.pem" FORGE_RUNNER_CA
  write_secret "$RUN/cert.pem" FORGE_RUNNER_CERT
  write_secret "$RUN/key.pem" FORGE_RUNNER_KEY
  write_secret "$RUN/worker-ed25519.pem" FORGE_WORKER_ED25519
  jq -n \
    --arg account "$FORGE_FLEET_ACCOUNT" \
    --arg region "$FORGE_FLEET_REGION" \
    --arg cli "$FORGE_AWS_CLI" \
    --argjson port "$FORGE_FLEET_PORT" \
    --argjson slots "${FORGE_MAX_SANDBOXES_PER_RUNNER:-1}" \
    --arg filter "Name=${FORGE_FLEET_TAG_KEY},Values=${FORGE_FLEET_TAG_VALUE}" \
    --arg ca "$RUN/ca.pem" \
    --arg cert "$RUN/cert.pem" \
    --arg key "$RUN/key.pem" \
    --arg workerKey "$RUN/worker-ed25519.pem" \
    --arg releases "$FORGE_APPROVED_RELEASES" \
    --argjson checkpoints "$(s3_store)" \
    '{
      fleet: {account:$account, region:$region, awsCli:$cli, port:$port, maxSandboxesPerRunner:$slots,
              instanceFilters:[$filter]},
      tls: {caFile:$ca, certFile:$cert, keyFile:$key},
      workerKeyFile: $workerKey,
      approvedReleases: ($releases | split(",")),
      checkpoints: $checkpoints
    }' > "$RUN/fleet.json"
  chmod 600 "$RUN/fleet.json"
fi

if [ -n "${FORGE_PUBLISHER_CHECKPOINTS:-}" ]; then
  s3_store > "$RUN/publisher-checkpoints.json"
  chmod 600 "$RUN/publisher-checkpoints.json"
fi

exec "$@"
