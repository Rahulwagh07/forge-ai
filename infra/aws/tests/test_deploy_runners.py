"""Run the real controller against a stateful fake Auto Scaling group."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


AWS = Path(__file__).resolve().parents[1]
GUEST_PARAMS = {
    "GuestBucketName": ("FORGE_GUEST_BUCKET_NAME", "forge-guest-bucket"),
    "GuestBucketOwner": ("FORGE_GUEST_BUCKET_OWNER", "123456789012"),
    "GuestKmsKeyArn": (
        "FORGE_GUEST_KMS_KEY_ARN",
        "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000",
    ),
}
MOCK_AWS = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
def option(name):
    return args[args.index(name) + 1]

with open("calls", "a") as log:
    log.write(json.dumps(args) + "\n")
state = json.loads(Path("state").read_text())
operation = args[1]
if operation == "describe-stacks":
    if option("--stack-name").endswith("-foundation"):
        keys = """AppSubnets WorkerSecurityGroupId DatabaseUrlSecretArn RunnerSubnets RunnerSecurityGroupId RunnerApiPort
                  RunnerTaskRoleName RunnerInstanceProfileName RunnerCaSecretArn RunnerServerCertSecretArn
                  RunnerServerKeySecretArn WorkerSigningPubSecretArn RunnerDrainPubSecretArn"""
        outputs = dict.fromkeys(keys.split(), "fixture")
    elif os.environ["SCENARIO"] == "stopped" and not option("--stack-name").endswith("-runners"):
        sys.exit("ValidationError: Stack does not exist")
    elif option("--stack-name").endswith("-compute"):
        outputs = dict(DrainTaskDefinitionArn="drain-task")
    elif not state["exists"]:
        sys.exit("ValidationError: Stack does not exist")
    else:
        outputs = dict(WarmCount="1", ReleaseBucketName="bucket", LaunchTemplateId="lt-new", LaunchTemplateVersion="2")
    status = "CREATE_COMPLETE"
    if os.environ["SCENARIO"] == "rollback" and option("--stack-name").endswith("-runners") and not state.get("recovered"):
        status = "ROLLBACK_COMPLETE"
    if option("--output") == "text":
        print(status)
        sys.exit(0)
    print(json.dumps({"StackStatus":status,
                      "Parameters":[{"ParameterKey":"RunnerMinSize","ParameterValue":"1"},
                                    {"ParameterKey":"DemandScaleOut","ParameterValue":"true"}],
                      "Outputs":[{"OutputKey":k, "OutputValue":v} for k,v in outputs.items()]}))
elif operation == "get-caller-identity":
    print("123456789012")
elif operation == "describe-images":
    image = {"State": "available", "Architecture": "x86_64"}
    print(json.dumps({"Images": [] if os.environ["SCENARIO"] == "no-image" else [image]}))
elif operation == "get-parameter":
    assert args[0] == "ssm" and "--with-decryption" in args
    print("postgres://fixture")
elif operation == "deploy":
    state["exists"] = True
elif operation == "describe-auto-scaling-groups":
    paused = [{"ProcessName": "AlarmNotification"}] if os.environ["SCENARIO"] == "paused" else []
    print(json.dumps({"DesiredCapacity":len(state["hosts"]), "MaxSize":5, "SuspendedProcesses":paused, "Instances":[
        {"InstanceId":i, "LifecycleState":"InService", "HealthStatus":"Healthy",
         "ProtectedFromScaleIn":os.environ["SCENARIO"] != "unprotected",
         "LaunchTemplate":{"LaunchTemplateId":"lt-new","Version":v}}
        for i,v in state["hosts"].items()]}))
elif operation == "describe-scaling-activities":
    ended = "2099-01-01T00:00:00Z" if os.environ["SCENARIO"] == "cooldown" else "2020-01-01T00:00:00Z"
    print(json.dumps({"Activities":[{"StatusCode":"Successful","EndTime":ended}]}))
elif operation == "describe-instances":
    print("runner.compute.internal")
elif operation == "run-task":
    assert option("--task-definition") == "drain-task"
    env = json.loads(option("--overrides"))["containerOverrides"][0]["environment"]
    assert json.loads(env[0]["value"]) == dict(hostname="runner.compute.internal", runner_id="runner", boot_id="boot")
    print(json.dumps({"failures": [], "tasks": [{"taskArn": "task"}]}))
elif operation == "describe-tasks":
    if os.environ["SCENARIO"] == "changed":
        state["hosts"]["i-d1"] = "2"
    code = 1 if os.environ["SCENARIO"] == "occupied" else 0
    print(json.dumps({"tasks": [{"containers": [{"name":"drain","exitCode":code}]}]}))
elif operation == "set-desired-capacity":
    assert int(option("--desired-capacity")) == len(state["hosts"]) + 1 <= 5
    state["next"] += 1
    state["hosts"]["i-b%d" % state["next"]] = "2"
elif operation == "describe-services":
    count = state.get("web", 1)
    print(json.dumps({"services":[dict(desiredCount=count,runningCount=count,pendingCount=0)]}))
elif operation == "update-service":
    assert option("--service") == "web"
    state["web"] = int(option("--desired-count"))
elif operation == "update-stack":
    assert option("--stack-name") == "forge-staging-runners"
    assert {p["ParameterKey"]:p["ParameterValue"] for p in json.loads(option("--parameters"))} == {
        "RunnerMinSize":"0","DemandScaleOut":"false"}
elif operation == "delete-stack":
    if os.environ["SCENARIO"] == "rollback":
        assert option("--stack-name") == "forge-staging-runners"
        state["exists"] = False
        state["recovered"] = True
    elif option("--stack-name") == "forge-staging-runners":
        assert not state["hosts"] and state.get("web", 0) == 0
    else:
        assert not state["hosts"] and state["web"] == 0
        assert option("--stack-name") in ("forge-staging-monitoring","forge-staging-compute")
elif operation == "list-object-versions":
    objects = [] if state.get("release_bucket_empty") else [{"Key":"bootstrap/archive.tar","VersionId":"release-version"}]
    print(json.dumps({"Versions": objects, "DeleteMarkers": []}))
elif operation == "delete-objects":
    assert option("--bucket") == "bucket"
    assert json.loads(option("--delete"))["Objects"] == [{"Key":"bootstrap/archive.tar","VersionId":"release-version"}]
    state["release_bucket_empty"] = True
    print(json.dumps({"Errors": []}))
elif operation == "terminate-instance-in-auto-scaling-group":
    assert "--should-decrement-desired-capacity" in args
    del state["hosts"][option("--instance-id")]
elif operation == "cp" and args[3] == "-":
    if os.environ["SCENARIO"] == "missing": sys.exit(1)
    sys.stdout.write("broken" if os.environ["SCENARIO"] == "corrupt" else "fixture")
elif operation not in ("cp","wait","suspend-processes","resume-processes"):
    sys.exit("Unexpected call: " + str(args))
Path("state").write_text(json.dumps(state))
'''

MOCK_DOCKER = r'''#!/bin/bash
read -r url
[[ $url == postgres://fixture ]] || exit 1
sql=$(cat)
if [[ $sql == *Publication* ]]; then
  if [[ $SCENARIO == race && -f checked ]]; then echo f; exit; fi
  touch checked
  if [[ $SCENARIO == queued ]]; then echo f; else echo t; fi
elif [[ $sql == *"SET state = 'RETIRED'"* ]]; then
  echo '["db","retire"]' >> calls
elif [[ $sql == *json_agg* ]]; then
  echo '["db","draining-state"]' >> calls
  if [[ $SCENARIO == drained ]]; then echo '["i-c1"]'; else echo '[]'; fi
elif [[ $sql == *DRAINING* ]]; then
  echo '["db","drain"]' >> calls
  [[ "$*" == *"account=123456789012"* && "$*" == *"region="* ]] || exit 1
  if [[ $SCENARIO == queued && "$*" == *automatic=true* ]]; then echo keep; exit; fi
  if [[ $SCENARIO == unknown ]]; then exit 3; fi
  if [[ $SCENARIO == busy ]]; then echo '{"active":1}'
  else echo '{"active":0,"runner_id":"runner","boot_id":"boot"}'; fi
elif [[ $sql == *lastReadyAt* ]]; then
  [[ "$*" == *"release=$EXPECTED_RELEASE"* ]] || exit 1
  echo '["db","enrollment"]' >> calls
  for arg in "$@"; do
    if [[ $arg == ids=* ]]; then
      ids=${arg#ids=}
      if [[ $SCENARIO == wrong ]]; then echo 0; else wc -w <<<"$ids"; fi
    fi
  done
elif [[ $sql != "SELECT 1;" ]]; then exit 1
fi
'''


class DeployRunnersTests(unittest.TestCase):
    def deploy(self, scenario="existing", old=1, current=0, desired=1, success=True, env=None, automatic=False, shutdown=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for tool, contents in (("aws", MOCK_AWS), ("docker", MOCK_DOCKER)):
                (root / tool).write_text(contents)
                (root / tool).chmod(0o755)
            hosts = {f"i-a{i}": "1" for i in range(old)}
            hosts.update({f"i-c{i}": "2" for i in range(current)})
            state = root / "state"
            state.write_text(json.dumps(dict(exists=scenario != "new", hosts=hosts, next=0)))
            self.release = json.loads((AWS / "staging-runner-release.json").read_text())
            self.release["RunnerBinSha256"] = hashlib.sha256(b"fixture").hexdigest()
            (root / "release.json").write_text(json.dumps(self.release))
            command = ["bash", str(AWS / "deploy-runners.sh")]
            if automatic:
                command.append("--scale-in")
            if shutdown:
                command.append("--shutdown")
            result = subprocess.run(
                [*command, "release.json"], cwd=root,
                env={
                    **os.environ, "PATH": f"{root}:{os.environ['PATH']}",
                    "SCENARIO": scenario, "FORGE_RUNNER_COUNT": str(desired),
                    "FORGE_RUNNER_ARCHIVE": "",
                    "FORGE_SHUTDOWN_ACCOUNT": "123456789012",
                    "FORGE_RUNNER_REFRESH_POLL_SECONDS": "0",
                    "FORGE_RUNNER_ENROLLMENT_POLL_SECONDS": "0",
                    "FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS": "2",
                    "FORGE_RUNNER_DRAIN_TIMEOUT_SECONDS": "0",
                    "EXPECTED_RELEASE": self.release["ApprovedRunnerRelease"],
                    **{name: value for name, value in GUEST_PARAMS.values()},
                    **(env or {}),
                }, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(result.returncode == 0, success, result.stderr)
            if success and shutdown:
                self.assertFalse(json.loads(state.read_text())["hosts"])
            elif success and not automatic:
                self.assertIn("approved release enrolled", result.stdout)
                self.assertEqual(list(json.loads(state.read_text())["hosts"].values()), ["2"] * desired)
            calls = root / "calls"
            self.calls = ([json.loads(line) for line in calls.read_text().splitlines()]
                          if calls.exists() else [])
            return [call[1] for call in self.calls]

    def test_shutdown_verifies_each_boot_before_retiring_the_last_host(self):
        ops = self.deploy(old=1, current=1, shutdown=True)
        self.assertEqual(ops.count("run-task"), 2)
        self.assertEqual(ops.count("retire"), 2)
        self.assertEqual(ops.count("delete-stack"), 3)
        self.assertLess(ops.index("update-service"), ops.index("run-task"))
        self.assertLess(ops.index("terminate-instance-in-auto-scaling-group"), ops.index("delete-stack"))
        self.assertLess(ops.index("delete-objects"), ops.index("delete-stack"))
        self.assertNotIn("set-desired-capacity", ops)
        self.assertNotIn("resume-processes", ops)

    def test_shutdown_refuses_work_or_unverified_hosts(self):
        for scenario in ("queued", "unknown", "occupied", "unprotected"):
            ops = self.deploy(scenario, shutdown=True, success=False)
            self.assertNotIn("terminate-instance-in-auto-scaling-group", ops)
            self.assertNotIn("delete-stack", ops)

    def test_shutdown_restores_web_if_work_arrives(self):
        ops = self.deploy("race", shutdown=True, success=False)
        self.assertEqual(ops.count("update-service"), 2)
        self.assertNotIn("update-stack", ops)
        self.assertNotIn("delete-stack", ops)

    def test_shutdown_checks_account_and_handles_stopped_staging(self):
        ops = self.deploy(shutdown=True, success=False, env={"FORGE_SHUTDOWN_ACCOUNT": "000000000000"})
        self.assertNotIn("update-service", ops)
        ops = self.deploy("stopped", old=0, shutdown=True)
        self.assertEqual(ops.count("delete-stack"), 1)
        self.assertNotIn("get-parameter", ops)

    def test_automatic_scale_in_is_bounded(self):
        ops = self.deploy(old=0, current=4, automatic=True)
        self.assertEqual(ops.count("terminate-instance-in-auto-scaling-group"), 1)
        self.assertLess(ops.index("describe-tasks"), ops.index("terminate-instance-in-auto-scaling-group"))
        self.assertNotIn("deploy", ops)
        self.assertNotIn("set-desired-capacity", ops)

    def test_automatic_scale_in_skips_unsafe_fleets(self):
        for scenario, size in (("floor", 1), ("queued", 2), ("cooldown", 2), ("wrong", 2),
                               ("paused", 2), ("unprotected", 2)):
            with self.subTest(scenario=scenario):
                ops = self.deploy(scenario, old=0, current=size, automatic=True)
                self.assertNotIn("run-task", ops)
                self.assertNotIn("terminate-instance-in-auto-scaling-group", ops)

    def test_invalid_surge_capacity_fails_before_aws_calls(self):
        for maximum in ("2", "6", "bad"):
            self.assertEqual(self.deploy(desired=2, env={"FORGE_RUNNER_MAX_SIZE": maximum},
                                         success=False), [])

    def test_snapshot_restore_is_opt_in(self):
        self.deploy(env={"FORGE_RUNNER_SNAPSHOT_RESTORE": "true"})
        deploy = next(call for call in self.calls if call[1] == "deploy")
        self.assertIn("SnapshotRestore=true", deploy)

    def test_retry_removes_a_rolled_back_runner_stack_before_redeploy(self):
        ops = self.deploy("rollback")
        self.assertLess(ops.index("delete-stack"), ops.index("deploy"))

    def test_replacements_enroll_before_each_drain(self):
        ops = self.deploy(old=4, desired=4)
        self.assertLess(ops.index("cp"), ops.index("deploy"))
        self.assertEqual(ops.count("drain"), 4)
        self.assertEqual(ops.count("retire"), 4)
        for _ in range(4):
            for op in ("set-desired-capacity", "enrollment", "drain", "run-task", "describe-tasks", "enrollment",
                       "terminate-instance-in-auto-scaling-group", "wait", "retire"):
                ops = ops[ops.index(op) + 1:]

    def test_unchanged_fleet_skips_replacement(self):
        ops = self.deploy(old=0, current=1)
        self.assertNotIn("drain", ops)
        self.assertNotIn("set-desired-capacity", ops)

    def test_scale_in_targets_only_drained_instance(self):
        ops = self.deploy(old=0, current=2)
        self.assertLess(ops.index("drain"), ops.index("terminate-instance-in-auto-scaling-group"))
        self.assertEqual(ops.count("drain"), 1)

    def test_resume_after_surge(self):
        ops = self.deploy(old=1, current=1)
        self.assertNotIn("set-desired-capacity", ops)
        self.assertEqual(ops.count("drain"), 1)

    def test_replaces_a_previously_drained_current_host(self):
        ops = self.deploy("drained", old=0, current=2, desired=2)
        self.assertEqual(ops.count("set-desired-capacity"), 1)
        self.assertEqual(ops.count("drain"), 1)
        self.assertEqual(ops.count("retire"), 1)

    def test_fleet_change_after_verified_drain_stops_termination(self):
        ops = self.deploy("changed", old=0, current=2, automatic=True, success=False)
        self.assertIn("describe-tasks", ops)
        self.assertNotIn("terminate-instance-in-auto-scaling-group", ops)

    def test_busy_or_unknown_boot_is_never_terminated(self):
        for scenario in ("busy", "unknown", "occupied"):
            ops = self.deploy(scenario, success=False)
            self.assertIn("drain", ops)
            self.assertNotIn("terminate-instance-in-auto-scaling-group", ops)

    def test_wrong_release_preserves_old_fleet(self):
        ops = self.deploy("wrong", success=False)
        self.assertIn("enrollment", ops)
        self.assertNotIn("drain", ops)
        self.assertEqual(ops[-1], "resume-processes")

    def test_rollout_preserves_operator_alarm_suspension(self):
        ops = self.deploy("paused")
        self.assertNotIn("suspend-processes", ops)
        self.assertNotIn("resume-processes", ops)

    def test_unverified_binary_leaves_scaling_and_template_untouched(self):
        for scenario in ("missing", "corrupt"):
            ops = self.deploy(scenario, success=False)
            self.assertNotIn("suspend-processes", ops)
            self.assertNotIn("deploy", ops)

    def test_missing_ami_stops_before_secrets_or_fleet_changes(self):
        ops = self.deploy("no-image", success=False)
        self.assertEqual(ops[-1], "describe-images")
        self.assertNotIn("get-parameter", ops)

    def test_initial_stack_creates_bucket_before_launch(self):
        ops = self.deploy("new", old=0)
        deploy = self.calls[ops.index("deploy")]
        self.assertIn("RunnerRoleName=fixture", deploy)
        self.assertIn("RunnerTlsCaSecretArn=fixture", deploy)
        for key, value in self.release.items():
            if key != "ApprovedRunnerRelease":
                self.assertIn(f"{key}={value}", deploy)
        for key, (_, value) in GUEST_PARAMS.items():
            self.assertIn(f"{key}={value}", deploy)
        self.assertLess(ops.index("deploy"), ops.index("cp"))
        self.assertLess(ops.index("cp"), ops.index("set-desired-capacity"))
        self.assertNotIn("drain", ops)

    def test_guest_settings_are_required(self):
        ops = self.deploy(env={"FORGE_GUEST_KMS_KEY_ARN": ""}, success=False)
        self.assertEqual(ops, [])

    def test_existing_empty_fleet(self):
        ops = self.deploy(old=0)
        self.assertLess(ops.index("cp"), ops.index("deploy"))
        self.assertNotIn("drain", ops)


if __name__ == "__main__":
    unittest.main()
