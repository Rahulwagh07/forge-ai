#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"

prefix="forge-${FORGE_ENV:-staging}"
foundation=$(stack "$prefix-foundation")
endpoint=$(output "$foundation" S3EndpointId)
worker=$(output "$foundation" WorkerTaskRoleName)
publisher=$(output "$foundation" PublisherTaskRoleName)
stack_deploy "$prefix-artifacts" artifacts "" "CheckpointEndpointId=$endpoint" \
  "WorkerRoleName=$worker" "PublisherRoleName=$publisher" --capabilities CAPABILITY_IAM
