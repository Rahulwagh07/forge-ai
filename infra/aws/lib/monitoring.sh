#!/usr/bin/env bash

deploy_monitoring() {
  local key value group redis web worker publisher
  local params=("EnvironmentName=$env_name" "AlarmEmail=${FORGE_ALARM_EMAIL:-}" "AsgName=$cluster-runners")
  for key in LoadBalancerArnSuffix TargetGroupArnSuffix ClusterName; do
    value=$(output "$compute" "$key")
    params+=("$key=$value")
  done
  web=$(output "$compute" WebServiceName)
  worker=$(output "$compute" WorkerServiceName)
  publisher=$(output "$compute" PublisherServiceName)
  params+=("ServiceNames=$web,$worker,$publisher")
  group=$(output "$compute" RedisReplicationGroupId)
  redis=$(aws elasticache describe-replication-groups --replication-group-id "$group" \
    --query "ReplicationGroups[0].MemberClusters[0]" --output text)
  require_value RedisClusterId "$redis"
  params+=("RedisClusterId=$redis")
  stack_deploy "$cluster-monitoring" monitoring "$role" "${params[@]}"
}
