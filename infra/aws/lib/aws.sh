#!/usr/bin/env bash

export AWS_PAGER=""
export AWS_REGION="${AWS_REGION:-ap-southeast-2}"

die() {
  echo "$*" >&2
  exit 1
}

require_value() {
  [[ -n "$2" && "$2" != None && "$2" != null ]] || die "Missing required value: $1"
}

stack() {
  local result
  if ! result=$(aws cloudformation describe-stacks --stack-name "$1" \
      --query 'Stacks[0]' --output json 2>&1); then
    if [[ ${2:-} == optional && $result == *ValidationError*'does not exist'* ]]; then
      echo null
      return
    fi
    die "$result"
  fi
  jq -ec '
    if (.StackStatus | IN("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"))
    then {
      outputs: (.Outputs // [] | map({key:.OutputKey,value:.OutputValue}) | from_entries),
      params: (.Parameters // [] | map({key:.ParameterKey,value:.ParameterValue}) | from_entries)
    } else error("Stack unavailable: \(.StackName) \(.StackStatus)") end
  ' <<<"$result"
}

output() {
  jq -er --arg key "$2" '
    .outputs[$key] | select(. != null and . != "" and . != "None")
    // error("Missing stack output: \($key)")
  ' <<<"$1"
}

# A parameter can use the output name directly or specify Parameter=Output.
append_outputs() {
  local -n destination=$1
  local source_stack=$2 mapping value
  shift 2

  for mapping in "$@"; do
    value=$(output "$source_stack" "${mapping#*=}")
    destination+=("${mapping%%=*}=$value")
  done
}

stack_deploy() {
  local name=$1 template=$2 role=$3
  shift 3
  local options=()
  if [[ -n "$role" ]]; then options+=(--role-arn "$role"); fi
  aws cloudformation deploy --stack-name "$name" --template-file "$DIR/$template.yaml" \
    --no-fail-on-empty-changeset "${options[@]}" --parameter-overrides "$@"
}

verify_runner_image() {
  local ami
  ami=$(jq -er '.AmiId' "$1")
  aws ec2 describe-images --image-ids "$ami" --output json |
    jq -e '.Images | length == 1 and .[0].State == "available" and .[0].Architecture == "x86_64"' >/dev/null ||
    die "Runner AMI $ami is unavailable or incompatible in $AWS_REGION"
}

run_private_task() {
  local cluster=$1 foundation=$2 container=$3 definition=$4 security_group=$5
  local subnets group network result task
  shift 5
  subnets=$(output "$foundation" AppSubnets)
  group=$(output "$foundation" "$security_group")
  network=$(jq -nc --arg subnets "$subnets" --arg group "$group" '
    {awsvpcConfiguration: {
      subnets: ($subnets | split(",")), securityGroups: [$group], assignPublicIp: "DISABLED"
    }}')
  result=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE \
    --task-definition "$definition" --network-configuration "$network" --output json "$@")
  task=$(jq -er 'select(.failures == [] and (.tasks | length) == 1) |
    .tasks[0].taskArn' <<<"$result") || die "Could not launch $container"
  aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  result=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" --output json)
  jq -e --arg name "$container" '
    (.failures // []) == [] and (.tasks | length) == 1 and
    [.tasks[0].containers[] | select(.name == $name) | .exitCode] == [0]
  ' <<<"$result" >/dev/null || die "$container failed: $task"
}
