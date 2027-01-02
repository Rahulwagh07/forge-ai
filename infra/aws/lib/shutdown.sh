#!/usr/bin/env bash

stop_web_when_idle() {
  local count
  check_database_access
  [[ $(runner_db < "$DIR/sql/idle.sql") == t ]] || die "Sessions or publications are still pending"
  count=$(aws ecs describe-services --cluster "$cluster" --services web --output json |
    jq -er '.services[0].desiredCount | numbers')
  aws ecs update-service --cluster "$cluster" --service web --desired-count 0 >/dev/null
  aws ecs wait services-stable --cluster "$cluster" --services web
  aws ecs describe-services --cluster "$cluster" --services web --output json |
    jq -e '.services[0] | .runningCount == 0 and .desiredCount == 0 and .pendingCount == 0' >/dev/null ||
    die "Web service is still accepting requests"
  if [[ $(runner_db < "$DIR/sql/idle.sql") != t ]]; then
    aws ecs update-service --cluster "$cluster" --service web --desired-count "$count" >/dev/null
    die "Work arrived while stopping web. Retry once idle."
  fi
}

disable_runner_demand() {
  local parameters
  if jq -e '.params | .RunnerMinSize == "0" and .DemandScaleOut == "false"' <<<"$1" >/dev/null; then
    return
  fi
  parameters=$(jq -ec '.params | keys | map(
    {ParameterKey: .} + (
      if . == "RunnerMinSize" then {ParameterValue:"0"}
      elif . == "DemandScaleOut" then {ParameterValue:"false"}
      else {UsePreviousValue:true} end
    ))' <<<"$1")
  aws cloudformation update-stack --stack-name "$name" --use-previous-template \
    --parameters "$parameters" --capabilities CAPABILITY_NAMED_IAM
  aws cloudformation wait stack-update-complete --stack-name "$name"
}

shutdown_staging() {
  local deployed compute group id
  deployed=$(stack "$name" optional)
  compute=$(stack "$cluster-compute" optional)
  group=$(describe_group)
  if [[ $deployed == null ]]; then
    [[ $group == null ]] || die "Unmanaged runner group"
  else
    fleet_is_ready <<<"$group" || die "Fleet is changing, unhealthy or unprotected"
    [[ $compute != null || $(jq -r '.DesiredCapacity' <<<"$group") == 0 ]] ||
      die "Cannot drain hosts without the compute stack"
  fi
  if [[ $compute != null ]]; then stop_web_when_idle; fi
  if [[ $deployed != null ]]; then
    disable_runner_demand "$deployed"
    deployed=$(stack "$name")
    version=$(output "$deployed" LaunchTemplateVersion)
    template=$(output "$deployed" LaunchTemplateId)
    wait_for_capacity any
    while (( capacity > 0 )); do
      id=$(jq -er '.[0].id' <<<"$fleet")
      drain_and_retire_runner "$id"
    done
    empty_release_bucket
    aws cloudformation delete-stack --stack-name "$name"
    aws cloudformation wait stack-delete-complete --stack-name "$name"
  fi
  if [[ $(stack "$cluster-monitoring" optional) != null ]]; then
    aws cloudformation delete-stack --stack-name "$cluster-monitoring"
    aws cloudformation wait stack-delete-complete --stack-name "$cluster-monitoring"
  fi
  if [[ $compute != null ]]; then
    aws cloudformation delete-stack --stack-name "$cluster-compute"
    aws cloudformation wait stack-delete-complete --stack-name "$cluster-compute"
  fi
}

empty_release_bucket() {
  local bucket response objects request
  bucket=$(output "$deployed" ReleaseBucketName)

  while true; do
    response=$(aws s3api list-object-versions --bucket "$bucket" --max-items 1000 \
      --no-paginate --output json)
    objects=$(jq -c '[.Versions[]?, .DeleteMarkers[]?] | map({Key, VersionId})' <<<"$response")
    if [[ $objects == '[]' ]]; then return 0; fi

    request=$(jq -cn --argjson objects "$objects" '{Objects:$objects,Quiet:true}')
    aws s3api delete-objects --bucket "$bucket" --delete "$request" --output json |
      jq -e '(.Errors // []) | length == 0' >/dev/null || die "Failed to empty runner release bucket $bucket"
  done
}
