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
