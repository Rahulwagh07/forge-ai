"""Exercise rollout ordering with a fake AWS CLI; no AWS resources are used."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


AWS = Path(__file__).resolve().parents[1]
MOCK_GIT = r'''#!/bin/bash
if [[ $1 == cat-file ]]; then exit 0; fi
[[ $1 == diff && "$*" == *bun.lock* && "$*" == *apps/web/* ]] || exit 2
[[ $SCENARIO == unchanged ]]
'''


MOCK_AWS = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import re
import sys

args = sys.argv[1:]
with open(os.environ["AWS_CALLS"], "a") as log:
    log.write(json.dumps(args) + "\n")
scenario = os.environ["SCENARIO"]
operation = args[:2]
if operation == ["cloudformation", "describe-stacks"]:
    stack = args[args.index("--stack-name") + 1]
    if stack == "forge-staging-foundation" and scenario == "initial-foundation":
        print("ValidationError: Stack with id forge-staging-foundation does not exist", file=sys.stderr)
        sys.exit(1)
    if stack.endswith("-compute"):
        if scenario in ("bootstrap", "migration-failure", "launch-failure") and "deploy" not in Path(os.environ["AWS_CALLS"]).read_text():
            print("ValidationError: Stack does not exist", file=sys.stderr)
            sys.exit(1)
        if scenario == "access-denied":
            print("AccessDenied: not authorized", file=sys.stderr)
            sys.exit(1)
    template = Path(os.environ["TEMPLATES"]) / (stack.split("-")[-1] + ".yaml")
    keys = re.findall(r"^  (\w+):", template.read_text().split("\nOutputs:\n")[1], re.M)
    values = {"AppSubnets": "subnet-a,subnet-b",
              "MigrationSecurityGroupId": "sg-migration",
              "MigrationTaskDefinitionArn": "arn:migration",
              "HoonifyApiKeySecretArn": "arn:secret:hoonify",
              "OpenCodeApiKeySecretArn": "arn:secret:opencode",
              "WebServiceName": "web", "WorkerServiceName": "worker", "PublisherServiceName": "publisher",
              "RedisReplicationGroupId": "forge-staging"}
    print(json.dumps({
        "StackStatus": "UPDATE_COMPLETE",
        "Outputs": [{"OutputKey": k, "OutputValue": values.get(k, "fixture")}
                    for k in keys if k != os.getenv("MISSING")],
        "Parameters": [
            {"ParameterKey": "WorkerDesiredCount", "ParameterValue": "3"},
            {"ParameterKey": "WebImageUri", "ParameterValue": "registry/app@sha256:deployed"},
        ],
    }))
elif operation == ["ec2", "describe-availability-zones"]:
    names = args[args.index("--zone-names") + 1:args.index("--output")]
    print(json.dumps({"AvailabilityZones": [
        {"ZoneName": name, "State": "unavailable" if scenario == "zone-unavailable" and name == names[-1] else "available"}
        for name in names
    ]}))
elif operation == ["kms", "describe-key"]:
    assert args[args.index("--key-id") + 1] == "alias/aws/s3"
    print("managed-key")
elif operation == ["s3api", "list-object-versions"]:
    print(json.dumps({"Versions": [{}] if scenario == "stored" else []}))
elif operation == ["s3api", "list-multipart-uploads"]:
    print(json.dumps({"Uploads": [{}] if scenario == "upload" else []}))
elif operation == ["ecr", "describe-images"]:
    if any(arg.startswith("imageDigest=") for arg in args):
        print("web-" + "1".zfill(40))
    elif scenario == "retry":
        print("sha256:" + "2".zfill(64))
    elif scenario == "unavailable":
        sys.exit("Service unavailable")
    else:
        sys.exit("ImageNotFoundException")
elif operation == ["elasticache", "describe-replication-groups"]:
    print("forge-staging-001")
elif operation == ["ssm", "describe-parameters"]:
    secret_id = args[args.index("--parameter-filters") + 1].split("Values=")[1]
    failures = set(filter(None, os.environ.get("SECRET_LOOKUP_FAILURES", "").split(",")))
    if secret_id in failures:
        print("AccessDenied: not authorized", file=sys.stderr)
        sys.exit(1)
    unpopulated = set(filter(None, os.environ.get("UNPOPULATED_SECRETS", "").split(",")))
    print("[]" if secret_id in unpopulated else json.dumps([{"Type": "SecureString"}]))
elif operation == ["ecs", "describe-task-definition"]:
    print(json.dumps({"family": "migration", "revision": 1,
        "taskDefinitionArn": "arn:old", "status": "ACTIVE",
        "containerDefinitions": [{"name": "migration", "image": "old"}]}))
elif operation == ["ecs", "register-task-definition"]:
    print("arn:new-migration")
elif operation == ["ecs", "run-task"]:
    print(json.dumps({"failures": [{"reason": "capacity"}], "tasks": []}
        if scenario == "launch-failure" else
        {"failures": [], "tasks": [{"taskArn": "arn:task"}]}))
elif operation == ["ecs", "describe-tasks"]:
    print(json.dumps({"tasks": [{"containers": [{"name": "migration",
        "exitCode": 1 if scenario == "migration-failure" else 0}]}]}))
'''


class DeployStagingTests(unittest.TestCase):
    def rollout(self, scenario, extra_env=None, target="compute", script="deploy-staging.sh"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, content in (("aws", MOCK_AWS), ("git", MOCK_GIT)):
                path = root / name
                path.write_text(content)
                path.chmod(0o755)
            calls_file = root / "calls.jsonl"
            result = subprocess.run(
                ["bash", str(AWS / script), target],
                env={
                    **os.environ,
                    "TEMPLATES": str(AWS),
                    "AWS_REGION": "ap-southeast-2",
                    "PATH": f"{root}:{os.environ['PATH']}",
                    "SCENARIO": scenario,
                    "AWS_CALLS": str(calls_file),
                    "FORGE_WEB_IMAGE_URI": "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/web@sha256:" + "b" * 64,
                    "FORGE_WORKER_IMAGE_URI": "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/worker@sha256:" + "a" * 64,
                    "FORGE_CERTIFICATE_ARN": "arn:aws:acm:ap-southeast-2:123456789012:certificate/fixture",
                    "FORGE_DOMAIN_NAME": "staging.example.com",
                    "FORGE_APPROVED_RELEASES": "a" * 64,
                    "FORGE_PUBLICATION_TARGET": "12:org/repo:main",
                    **(extra_env or {}),
                },
                capture_output=True,
                text=True,
            )
            calls = (
                [json.loads(line) for line in calls_file.read_text().splitlines()]
                if calls_file.exists()
                else []
            )
            return result, calls

    def test_nested_outputs_exist(self):
        template = (AWS / "foundation.yaml").read_text()
        stacks = dict(re.findall(
            r"^  (\w+):\n    Type: AWS::CloudFormation::Stack\n    Properties:\n      TemplateURL: (.+)",
            template, re.M,
        ))
        self.assertEqual(set(stacks), {"Network", "Roles", "Deployment"})
        parameters = re.findall(r"parameter/forge/\$\{EnvironmentName\}/([a-z0-9-]+)", template.split("\nOutputs:\n")[1])
        self.assertEqual(len(set(parameters)), 20)
        self.assertNotIn("secretsmanager:", template)
        for stack, key in re.findall(r"!GetAtt (\w+)\.Outputs\.(\w+)", template):
            outputs = (AWS / stacks[stack]).read_text().split("\nOutputs:\n")[1]
            self.assertIn(f"  {key}:\n", outputs)

    def test_foundation_ids_do_not_require_cloudformation_ec2_lookups(self):
        foundation = (AWS / "foundation.yaml").read_text()
        network = (AWS / "templates" / "network.yaml").read_text()
        deployment = (AWS / "templates" / "deployment.yaml").read_text()

        self.assertIn("AvailabilityZones:\n    Type: CommaDelimitedList", foundation)
        self.assertIn("AvailabilityZones:\n    Type: CommaDelimitedList", network)
        self.assertIn("PublicSubnetId:\n    Type: String\n    AllowedPattern: '^subnet-", deployment)
        self.assertIn("VpcId:\n    Type: String\n    AllowedPattern: '^vpc-", deployment)

    def test_package_before_deploy(self):
        env = {"FORGE_TEMPLATE_BUCKET": "test", "FORGE_GITHUB_REPOSITORY": "org/repo",
               "FORGE_RUNNER_DEPLOY_ROLE_ARN": "arn:aws:iam::123456789012:role/runner-cfn",
               "FORGE_AVAILABILITY_ZONES": "a,a"}
        result, calls = self.rollout("initial-foundation", env, "foundation")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(calls)
        env["FORGE_AVAILABILITY_ZONES"] = "a,b"
        result, calls = self.rollout("initial-foundation", env, "foundation")
        self.assertEqual(result.returncode, 0, result.stderr)
        zone_check, stack_lookup, package, deploy = calls
        self.assertEqual(zone_check[:2], ["ec2", "describe-availability-zones"])
        self.assertEqual(stack_lookup[:2], ["cloudformation", "describe-stacks"])
        self.assertEqual(package[1], "package")
        self.assertEqual(deploy[1], "deploy")
        self.assertNotIn("--role-arn", deploy)
        self.assertEqual(package[package.index("--output-template-file") + 1],
                         deploy[deploy.index("--template-file") + 1])

    def test_existing_foundation_uses_cloudformation_service_role(self):
        env = {"FORGE_TEMPLATE_BUCKET": "test", "FORGE_GITHUB_REPOSITORY": "org/repo",
               "FORGE_RUNNER_DEPLOY_ROLE_ARN": "arn:aws:iam::123456789012:role/runner-cfn",
               "FORGE_AVAILABILITY_ZONES": "a,b"}
        result, calls = self.rollout("setup", env, "foundation")
        self.assertEqual(result.returncode, 0, result.stderr)
        deploy = calls[-1]
        self.assertEqual(deploy[deploy.index("--role-arn") + 1], "fixture")

    def test_unavailable_zone_stops_before_template_upload(self):
        env = {"FORGE_TEMPLATE_BUCKET": "test", "FORGE_GITHUB_REPOSITORY": "org/repo",
               "FORGE_RUNNER_DEPLOY_ROLE_ARN": "arn:aws:iam::123456789012:role/runner-cfn",
               "FORGE_AVAILABILITY_ZONES": "a,b"}
        result, calls = self.rollout("zone-unavailable", env, "foundation")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][:2], ["ec2", "describe-availability-zones"])

    def test_artifacts_switch_empty_bucket_to_managed_key(self):
        result, calls = self.rollout("setup", target="artifacts")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("CheckpointEncryptionKeyArn=managed-key", calls[-1])
        self.assertIn("CheckpointEndpointId=fixture", calls[-1])

    def test_checkpoint_key_switch_refuses_stored_data_and_uploads(self):
        for scenario in ("stored", "upload"):
            result, calls = self.rollout(scenario, target="artifacts")
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(any(c[1] == "deploy" for c in calls))

    def test_image_resolution(self):
        env = {"REGISTRY": "registry", "ECR_REPOSITORY": "app",
               "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": "a" * 40}
        for case, uri in {
            "bootstrap": "", "changed": "", "unchanged": "registry/app@sha256:deployed",
            "retry": "registry/app@sha256:" + "2".zfill(64),
            "access-denied": None, "unavailable": None,
        }.items():
            with self.subTest(case=case):
                result, _ = self.rollout(case, env, "web", "lib/resolve-image.sh")
                self.assertEqual(result.returncode == 0, uri is not None, result.stderr)
                self.assertEqual(result.stdout.strip(), uri or "")

    def test_invalid_inputs_stop_before_migration(self):
        for env in ({"FORGE_PUBLICATION_TARGET": ""}, {"FORGE_WORKER_IMAGE_URI": "latest"},
                    {"FORGE_APPROVED_RELEASES": "bad"}, {"MISSING": "WebTaskRoleArn"},
                    {"FORGE_WORKER_COUNT": "5"}):
            with self.subTest(env=env):
                result, calls = self.rollout("update", env)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any(c[1] in ("deploy", "run-task", "register-task-definition") for c in calls))

    def test_validate_only_reads_once_per_stack(self):
        result, calls = self.rollout("update", target="validate")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sum(c[1] == "describe-stacks" for c in calls), 3)
        self.assertTrue(all(c[1] in ("describe-stacks", "describe-parameters") for c in calls))

    def test_all_refreshes_outputs_before_monitoring(self):
        result, calls = self.rollout("update", target="all")
        self.assertEqual(result.returncode, 0, result.stderr)
        deploys = [c for c in calls if c[1] == "deploy"]
        self.assertEqual(len(deploys), 2)
        self.assertIn("forge-staging-compute", deploys[0])
        self.assertIn("forge-staging-monitoring", deploys[1])
        self.assertEqual(calls[calls.index(deploys[0]) + 1][1], "describe-stacks")
        self.assertEqual(sum(c[1] == "describe-stacks" for c in calls), 4)

    def test_monitoring_uses_compute_outputs(self):
        result, calls = self.rollout("update", target="monitoring")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("RedisClusterId=forge-staging-001", calls[-1])
        self.assertIn("ServiceNames=web,worker,publisher", calls[-1])
        self.assertIn("TargetGroupArnSuffix=fixture", calls[-1])
        self.assertIn("forge-staging", calls[-2])
        self.assertFalse(any(c[0] == "rds" for c in calls))

    def test_preserve_counts_unless_overridden(self):
        result, calls = self.rollout("update", {"FORGE_WEB_COUNT": "2", "FORGE_WORKER_AUTO_SCALING": "true"})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ExecutionRoleArn=fixture", calls[-1])
        self.assertIn("CheckpointKmsKeyArn=fixture", calls[-1])
        self.assertIn("WorkerDesiredCount=3", calls[-1])
        self.assertIn("WebDesiredCount=2", calls[-1])
        self.assertIn("WorkerAutoScaling=true", calls[-1])

    def test_bootstrap_migrates_before_starting_services(self):
        result, calls = self.rollout("bootstrap")
        self.assertEqual(result.returncode, 0, result.stderr)
        deploys = [c for c in calls if c[:2] == ["cloudformation", "deploy"]]
        self.assertEqual(len(deploys), 2)
        for service in ("Web", "Worker", "Publisher"):
            self.assertIn(f"{service}DesiredCount=1", deploys[0])
            self.assertIn(f"{service}DesiredCount=1", deploys[1])
        self.assertIn("StartServices=false", deploys[0])
        self.assertIn("StartServices=true", deploys[1])
        migration = next(c for c in calls if c[:2] == ["ecs", "run-task"])
        self.assertLess(calls.index(deploys[0]), calls.index(migration))
        self.assertLess(calls.index(migration), calls.index(deploys[1]))
        network = json.loads(migration[migration.index("--network-configuration") + 1])
        self.assertEqual(network["awsvpcConfiguration"]["assignPublicIp"], "DISABLED")

    def test_failed_bootstrap_keeps_requested_counts_for_retry(self):
        result, calls = self.rollout("migration-failure", {"FORGE_WORKER_COUNT": "3"})
        self.assertNotEqual(result.returncode, 0)
        initial = next(c for c in calls if c[1] == "deploy")
        self.assertIn("WorkerDesiredCount=3", initial)
        self.assertIn("StartServices=false", initial)
        result, calls = self.rollout("update")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("WorkerDesiredCount=3", calls[-1])
        self.assertIn("StartServices=true", calls[-1])

    def test_update_migrates_new_image_before_replacing_services(self):
        result, calls = self.rollout("update")
        self.assertEqual(result.returncode, 0, result.stderr)
        registration = next(c for c in calls if c[:2] == ["ecs", "register-task-definition"])
        definition = json.loads(registration[registration.index("--cli-input-json") + 1])
        self.assertEqual(definition["containerDefinitions"][0]["image"], "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/worker@sha256:" + "a" * 64)
        self.assertNotIn("taskDefinitionArn", definition)
        self.assertNotIn("revision", definition)
        deploys = [c for c in calls if c[:2] == ["cloudformation", "deploy"]]
        self.assertEqual(len(deploys), 1)
        migration_check = next(c for c in calls if c[:2] == ["ecs", "describe-tasks"])
        self.assertLess(calls.index(migration_check), calls.index(deploys[0]))

    def test_failed_migration_keeps_bootstrap_services_stopped(self):
        for scenario in ("migration-failure", "launch-failure"):
            with self.subTest(scenario=scenario):
                result, calls = self.rollout(scenario)
                self.assertNotEqual(result.returncode, 0)
                deploys = [c for c in calls if c[:2] == ["cloudformation", "deploy"]]
                self.assertEqual(len(deploys), 1)
                self.assertIn("StartServices=false", deploys[0])

    def test_model_catalog_follows_application_route_rules(self):
        invalid = [
            "hoonify:/foo",
            "opencode:a b",
            "hoonify:model\nopencode:model",
            "hoonify:" + "a" * 161,
            "hoonify:model,,opencode:other",
            "hoonify:model,",
            "hoonify:-model",
            "HOONIFY:model",
        ]
        for models in invalid:
            with self.subTest(models=models):
                result, calls = self.rollout("update", {"FORGE_MODELS": models})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Invalid FORGE_MODELS", result.stderr)
                self.assertFalse(
                    any(c[:2] == ["cloudformation", "deploy"] for c in calls)
                )

        for models in ("hoonify:" + "a" * 160, "opencode:mimo-v2.6-flash"):
            with self.subTest(models=models):
                result, calls = self.rollout("update", {"FORGE_MODELS": models})
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_model_catalog_keeps_credentials_for_saved_sessions(self):
        result, calls = self.rollout(
            "update", {"FORGE_MODELS": "hoonify:glm-5,opencode:mimo-v2.6-flash"}
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        deploy = next(c for c in calls if c[:2] == ["cloudformation", "deploy"])
        self.assertIn("ModelCatalog=hoonify:glm-5,opencode:mimo-v2.6-flash", deploy)
        self.assertIn("HoonifyApiKeySecretArn=arn:secret:hoonify", deploy)
        self.assertIn("OpenCodeApiKeySecretArn=arn:secret:opencode", deploy)

        result, calls = self.rollout("update", {"FORGE_MODELS": "hoonify:glm-5"})
        self.assertEqual(result.returncode, 0, result.stderr)
        deploy = next(c for c in calls if c[:2] == ["cloudformation", "deploy"])
        self.assertIn("ModelCatalog=hoonify:glm-5", deploy)
        self.assertIn("HoonifyApiKeySecretArn=arn:secret:hoonify", deploy)
        self.assertIn("OpenCodeApiKeySecretArn=arn:secret:opencode", deploy)

    def test_unpopulated_secrets_are_omitted_unless_catalog_needs_them(self):
        env = {
            "FORGE_MODELS": "opencode:mimo-v2.6-flash",
            "UNPOPULATED_SECRETS": "arn:secret:hoonify",
        }
        result, calls = self.rollout("update", env)
        self.assertEqual(result.returncode, 0, result.stderr)
        deploy = next(c for c in calls if c[:2] == ["cloudformation", "deploy"])
        self.assertIn("OpenCodeApiKeySecretArn=arn:secret:opencode", deploy)
        self.assertIn("HoonifyApiKeySecretArn=", deploy)

        result, calls = self.rollout(
            "update",
            {"FORGE_MODELS": "hoonify:glm-5",
             "UNPOPULATED_SECRETS": "arn:secret:hoonify"},
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Missing required value: HoonifyApiKeySecretArn", result.stderr)
        self.assertFalse(any(c[:2] == ["cloudformation", "deploy"] for c in calls))

    def test_secret_lookup_failures_abort_the_deploy(self):
        # A failed lookup must not silently drop a credential saved sessions need.
        result, calls = self.rollout(
            "update",
            {"FORGE_MODELS": "hoonify:glm-5",
             "SECRET_LOOKUP_FAILURES": "arn:secret:opencode"},
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Failed to inspect secret arn:secret:opencode", result.stderr)
        self.assertFalse(any(c[:2] == ["cloudformation", "deploy"] for c in calls))

    def test_access_denial_is_not_treated_as_a_missing_stack(self):
        result, calls = self.rollout("access-denied")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("AccessDenied", result.stderr)
        self.assertFalse(any(c[:2] == ["cloudformation", "deploy"] for c in calls))


if __name__ == "__main__":
    unittest.main()

