#!/usr/bin/env bash

prepare_migration() {
  local subnets group
  subnets=$(output "$foundation" AppSubnets)
  group=$(output "$foundation" MigrationSecurityGroupId)
  network=$(jq -nc --arg subnets "$subnets" --arg group "$group" \
    '{awsvpcConfiguration:{subnets:($subnets|split(",")),securityGroups:[$group],assignPublicIp:"DISABLED"}}')
  if [[ $compute != null ]]; then migration=$(output "$compute" MigrationTaskDefinitionArn); fi
}

register_migration() {
  local definition
  definition=$(aws ecs describe-task-definition --task-definition "$migration" \
    --query taskDefinition --output json | jq -ec --arg image "$FORGE_WORKER_IMAGE_URI" '
    del(.taskDefinitionArn,.revision,.status,.requiresAttributes,.compatibilities,
        .registeredAt,.registeredBy,.deregisteredAt) |
    select(any(.containerDefinitions[]; .name == "migration")) |
    (.containerDefinitions[] | select(.name == "migration")).image = $image')
  migration=$(aws ecs register-task-definition --cli-input-json "$definition" \
    --query taskDefinition.taskDefinitionArn --output text)
}

run_migrations() {
  local result task
  require_value MigrationTaskDefinitionArn "$migration"
  result=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE \
    --task-definition "$migration" --network-configuration "$network" --output json)
  task=$(jq -er 'select((.failures | length) == 0 and (.tasks | length) == 1) |
    .tasks[0].taskArn' <<<"$result") || die "Migration failed to launch: $result"
  aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  result=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" --output json)
  jq -e '.tasks[0].containers[] | select(.name == "migration") | .exitCode == 0' \
    <<<"$result" >/dev/null || die "Database migration failed: $result"
  echo "Database migrations completed: $task"
}
