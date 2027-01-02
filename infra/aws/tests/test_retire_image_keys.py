import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "retire-image-keys.sh"
ACCOUNT = "123456789012"
PREFIX = f"arn:aws:kms:ap-southeast-2:{ACCOUNT}:key/"

AWS = r'''#!/bin/bash
set -eu
case $2 in
  get-caller-identity) echo 123456789012 ;;
  describe-stacks)
    if [[ $CASE == running ]]; then echo '{"StackStatus":"CREATE_COMPLETE"}'
    else echo "ValidationError: Stack does not exist" >&2; exit 1; fi ;;
  describe-auto-scaling-groups) echo '{"AutoScalingGroups":[]}' ;;
  list-object-versions)
    if [[ $CASE == version ]]; then echo '{"Versions":[{}]}'; else echo '{}'; fi ;;
  list-multipart-uploads)
    if [[ $CASE == upload ]]; then echo '{"Uploads":[{}]}'; else echo '{}'; fi ;;
  describe-key)
    state=Enabled
    if [[ $CASE == pending ]]; then state=PendingDeletion; fi
    echo '{"KeyMetadata":{"Arn":"'"$4"'","KeyState":"'"$state"'","KeyManager":"CUSTOMER",
      "MultiRegion":false,"KeyUsage":"ENCRYPT_DECRYPT"}}' ;;
  describe-volumes)
    if [[ $CASE == denied ]]; then exit 1; fi
    echo '{"Volumes":[]}' ;;
  describe-snapshots)
    if [[ $CASE == snapshot ]]; then
      echo '{"Snapshots":[{"KmsKeyId":"'"$FORGE_RUNNER_EBS_KEY_ARN"'"}]}'
    else echo '{"Snapshots":[]}'; fi ;;
  schedule-key-deletion) echo "$4 $6" >> calls ;;
  *) exit 2 ;;
esac
'''


class RetireImageKeysTests(unittest.TestCase):
    def retirement(self, scenario, success):
        with tempfile.TemporaryDirectory() as directory:
            aws = Path(directory) / "aws"
            aws.write_text(AWS)
            aws.chmod(0o755)
            result = subprocess.run(
                ["bash", str(SCRIPT)], cwd=directory, timeout=10, capture_output=True,
                env={
                    "PATH": f"{directory}:{os.environ['PATH']}", "CASE": scenario,
                    "FORGE_STAGING_ACCOUNT": ACCOUNT, "FORGE_GUEST_BUCKET_NAME": "fixture",
                    "FORGE_GUEST_KMS_KEY_ARN": PREFIX + "guest",
                    "FORGE_RUNNER_EBS_KEY_ARN": PREFIX + "runner",
                },
            )
            self.assertEqual(result.returncode == 0, success, result.stderr)
            calls = Path(directory) / "calls"
            return calls.read_text().splitlines() if calls.exists() else []

    def test_checks_both_keys_before_scheduling_either(self):
        for scenario in ("running", "version", "upload", "denied", "snapshot"):
            with self.subTest(scenario=scenario):
                self.assertEqual(self.retirement(scenario, False), [])

    def test_recovery_window_and_repeat_cleanup(self):
        self.assertEqual(self.retirement("clear", True), [PREFIX + "guest 30", PREFIX + "runner 30"])
        self.assertEqual(self.retirement("pending", True), [])
