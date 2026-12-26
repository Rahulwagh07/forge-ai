#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
exec 9>.deploy.lock
flock -w 30 9

web=${1:?Provide the web image digest URI}
worker=${2:?Provide the worker image digest URI}
image_pattern='^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$'
for image in "$web" "$worker"; do
  [[ $image =~ $image_pattern ]] || { echo "Expected immutable ECR image URI" >&2; exit 1; }
done
candidate=$(mktemp .release.XXXXXX)
trap 'rm -f -- "$candidate"' EXIT
printf 'WEB_IMAGE=%s\nWORKER_IMAGE=%s\n' "$web" "$worker" > "$candidate"

for registry in "$(cut -d/ -f1 <<<"$web")" "$(cut -d/ -f1 <<<"$worker")"; do
  region=$(cut -d. -f4 <<<"$registry")
  aws ecr get-login-password --region "$region" |
    docker login --username AWS --password-stdin "$registry" >/dev/null
done

compose() {
  local release=$1
  shift
  docker compose --project-name forge --env-file "$release" -f compose.yaml "$@"
}

compose "$candidate" pull
compose "$candidate" run --rm --no-deps worker bun run --cwd /app/packages/db migrate:deploy
if compose "$candidate" up -d --wait --wait-timeout 180; then
  mv -f -- "$candidate" release.env
  exit 0
fi

if [[ -f release.env ]]; then
  echo "Deployment failed. Restoring the previous release." >&2
  compose release.env up -d --wait --wait-timeout 180
else
  compose "$candidate" stop
fi
exit 1
