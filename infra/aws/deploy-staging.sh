#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
source "$DIR/lib/aws.sh"
source "$DIR/lib/compute.sh"
source "$DIR/lib/migrations.sh"
source "$DIR/lib/monitoring.sh"

main() {
  local target=${1:-all}
  case "$target" in
    compute|monitoring|all|validate) ;;
    *) die "Usage: $0 [compute|monitoring|all|validate]" ;;
  esac

  env_name=${FORGE_ENV:-staging}
  [[ $env_name =~ ^[a-z][a-z0-9-]{0,20}$ ]] || die "Invalid FORGE_ENV"
  cluster="forge-$env_name"
  if [[ $target != monitoring ]]; then validate_inputs; fi
  foundation=$(stack "$cluster-foundation")
  role=$(output "$foundation" CloudFormationDeployRoleArn)
  compute=$(stack "$cluster-compute" optional)

  if [[ $target != monitoring ]]; then
    prepare_compute
    if [[ $target == validate ]]; then
      echo "Validated inputs for $cluster-compute"
      return
    fi
    deploy_compute
  fi
  if [[ $target == all ]]; then compute=$(stack "$cluster-compute"); fi
  if [[ $target == all || $target == monitoring ]]; then deploy_monitoring; fi
}

main "$@"
