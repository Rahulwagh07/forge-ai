# Exercise runner release ordering with a fake AWS CLI.

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


MOCK_AWS = r'''#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
with open(os.environ["AWS_CALLS"], "a") as log:
    log.write(json.dumps(args) + "\n")
operation = args[:2]
query = args[args.index("--query") + 1] if "--query" in args else ""
if operation == ["cloudformation", "describe-stacks"]:
    stack = args[args.index("--stack-name") + 1]
    if stack.endswith("-foundation"):
        print(json.dumps([
            {"OutputKey": "RunnerSubnets", "OutputValue": "subnet-a,subnet-b"},
            {"OutputKey": "RunnerSecurityGroupId", "OutputValue": "sg-runner"},
            {"OutputKey": "RunnerTaskRoleName", "OutputValue": "runner-role"},
            {"OutputKey": "RunnerInstanceProfileName", "OutputValue": "runner-profile"},
            {"OutputKey": "RunnerCaSecretArn", "OutputValue": "arn:ca"},
            {"OutputKey": "RunnerServerCertSecretArn", "OutputValue": "arn:cert"},
            {"OutputKey": "RunnerServerKeySecretArn", "OutputValue": "arn:key"},
            {"OutputKey": "WorkerSigningPubSecretArn", "OutputValue": "arn:worker"},
            {"OutputKey": "RunnerDrainPubSecretArn", "OutputValue": "arn:drain"},
        ]))
    elif "StackStatus" in query:
        if os.environ["SCENARIO"] == "new":
            print("ValidationError: Stack with id does not exist", file=sys.stderr)
            sys.exit(1)
        print("UPDATE_COMPLETE")
    else:
        print("runner-bucket")
elif operation == ["cloudformation", "describe-stack-resource"]:
    print("sg-endpoint")
elif operation == ["ec2", "describe-security-groups"]:
    print(json.dumps([]))
elif operation == ["autoscaling", "describe-auto-scaling-groups"]:
    if "DesiredCapacity" in query:
        print("None" if os.environ["SCENARIO"] == "new" else os.environ["CURRENT"])
    elif "LifecycleState" in query:
        count = int(os.environ["DESIRED"])
        print(" ".join(f"i-{index:017d}" for index in range(1, count + 1)) or "None")
elif operation == ["autoscaling", "start-instance-refresh"]:
    print("refresh-1")
elif operation == ["autoscaling", "describe-instance-refreshes"]:
    print("Successful")
elif operation == ["ec2", "describe-instances"]:
    print(json.dumps([
        {"Key": "forge:enrolled-release", "Value": os.environ["EXPECTED_RELEASE"]},
        {"Key": "forge:enrolled-boot-id", "Value": "boot-fixture"},
    ]))
'''

class DeployRunnersTests(unittest.TestCase):
    release = "a" * 64

    def deploy(self, scenario, current="1", desired="1"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            aws = root / "aws"
            aws.write_text(MOCK_AWS)
            aws.chmod(0o755)
            release = root / "release.json"
            release.write_text(json.dumps({
                "EnvironmentName": "staging",
                "ApprovedRunnerRelease": self.release,
                "AmiId": "ami-12345678",
                "InstanceType": "c7i-flex.large",
                "GuestBucketName": "guest-bucket",
                "GuestBucketOwner": "123456789012",
                "GuestKmsKeyArn": "arn:kms",
                "GuestDigest": self.release,
                "GuestManifestVersion": "version-1",
                "GuestSignatureVersion": "version-1",
                "GuestKernelSha256": self.release,
                "GuestRootfsSha256": self.release,
                "GuestVerificationKey": self.release,
            }))
            calls_file = root / "calls.jsonl"
            result = subprocess.run(
                ["bash", "infra/aws/deploy-runners.sh", str(release)],
                cwd=Path(__file__).parents[3],
                env={
                    **os.environ,
                    "PATH": f"{root}:{os.environ['PATH']}",
                    "SCENARIO": scenario,
                    "CURRENT": current,
                    "DESIRED": desired,
                    "FORGE_RUNNER_COUNT": desired,
                    "FORGE_RUNNER_REFRESH_POLL_SECONDS": "0",
                    "FORGE_RUNNER_ENROLLMENT_POLL_SECONDS": "0",
                    "FORGE_RUNNER_ENROLLMENT_TIMEOUT_SECONDS": "10",
                    "AWS_CALLS": str(calls_file),
                    "EXPECTED_RELEASE": self.release,
                },
                capture_output=True,
                text=True,
            )
            calls = [json.loads(line) for line in calls_file.read_text().splitlines()]
            return result, calls

    @staticmethod
    def position(calls, operation, predicate=lambda _: True):
        return next(i for i, call in enumerate(calls) if call[:2] == operation and predicate(call))

    def test_existing_fleet_uploads_before_template_switch_and_waits_for_refresh(self):
        result, calls = self.deploy("existing")
        self.assertEqual(result.returncode, 0, result.stderr)
        upload = self.position(calls, ["s3", "cp"])
        first_deploy = self.position(calls, ["cloudformation", "deploy"])
        refresh = self.position(calls, ["autoscaling", "start-instance-refresh"])
        refresh_done = self.position(calls, ["autoscaling", "describe-instance-refreshes"])
        enrollment = self.position(calls, ["ec2", "describe-instances"])
        self.assertLess(upload, first_deploy)
        self.assertLess(first_deploy, refresh)
        self.assertLess(refresh, refresh_done)
        self.assertLess(refresh_done, enrollment)
        self.assertIn("approved release enrolled", result.stdout)

    def test_initial_stack_uses_zero_capacity_to_create_bucket(self):
        result, calls = self.deploy("new", current="0")
        self.assertEqual(result.returncode, 0, result.stderr)
        first_deploy = self.position(calls, ["cloudformation", "deploy"])
        upload = self.position(calls, ["s3", "cp"])
        self.assertLess(first_deploy, upload)
        self.assertIn("FleetDesiredSize=0", calls[first_deploy])
        self.assertFalse(any(call[:2] == ["autoscaling", "start-instance-refresh"] for call in calls))

    def test_existing_empty_fleet_uploads_before_template_update(self):
        result, calls = self.deploy("existing-zero", current="0")
        self.assertEqual(result.returncode, 0, result.stderr)
        upload = self.position(calls, ["s3", "cp"])
        first_deploy = self.position(calls, ["cloudformation", "deploy"])
        self.assertLess(upload, first_deploy)
        self.assertFalse(any(call[:2] == ["autoscaling", "start-instance-refresh"] for call in calls))


if __name__ == "__main__":
    unittest.main()
