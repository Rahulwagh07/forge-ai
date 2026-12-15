#!/usr/bin/env bash
# Print an immutable image URI when the build can be reused. Empty output requests a build.
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"
component=$1
case "$component" in
  web) parameter=WebImageUri ;;
  worker) parameter=WorkerImageUri ;;
  *) die "Unknown image: $component" ;;
esac

lookup_tag() {
  local digest
  if ! digest=$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" \
      --image-ids "imageTag=$component-$GITHUB_SHA" \
      --query 'imageDetails[0].imageDigest' --output text 2>&1); then
    if [[ $digest == *ImageNotFoundException* ]]; then return; fi
    die "$digest"
  fi
  [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]] || die "Invalid ECR digest"
  echo "$REGISTRY/$ECR_REPOSITORY@$digest"
}

if [[ $GITHUB_EVENT_NAME != workflow_dispatch ]]; then
  compute=$(stack forge-staging-compute optional)
  uri=$(jq -r --arg key "$parameter" '.params[$key] // ""' <<<"$compute")
  if [[ $uri == "$REGISTRY/$ECR_REPOSITORY@sha256:"* ]]; then
    tags=$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" \
      --image-ids "imageDigest=${uri##*@}" --query 'imageDetails[0].imageTags' --output text)
    for tag in $tags; do
      [[ $tag =~ ^$component-([a-f0-9]{40})$ ]] || continue
      sha=${BASH_REMATCH[1]}
      git cat-file -e "$sha^{commit}" 2>/dev/null || continue
      if git diff --quiet "$sha" "$GITHUB_SHA" -- package.json bun.lock turbo.json \
          .dockerignore packages/ "apps/$component/" 'apps/*/package.json' e2e-tests/package.json; then
        echo "$uri"
        exit 0
      elif [[ $? -gt 1 ]]; then
        die "Failed to compare $component image inputs"
      fi
    done
  fi
fi
lookup_tag
