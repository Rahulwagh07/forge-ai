import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class DeployTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copy(Path(__file__).with_name("deploy.sh"), self.root)
        self.web = "123456789012.dkr.ecr.us-east-1.amazonaws.com/forge@sha256:" + "a" * 64
        self.worker = self.web[:-64] + "b" * 64
        self.previous = "WEB_IMAGE=previous-web\nWORKER_IMAGE=previous-worker\n"
        (self.root / "release.env").write_text(self.previous)
        for command, body in {
            "aws": "echo fixture-token\n",
            "docker": r'''if [[ $1 == login ]]; then
    read -r token
    [[ $token == fixture-token ]]
    exit
fi
while [[ $1 != --env-file ]]; do shift; done
file=$2
shift 4
printf '%s %s\n' "$1" "$file" >> calls
[[ $1 != up || $file == release.env || ${FAIL_UP:-0} == 0 ]]
''',
        }.items():
            path = self.root / command
            path.write_text("#!/usr/bin/env bash\n" + body)
            path.chmod(0o700)

    def deploy(self, fail=False):
        return subprocess.run(
            ["bash", "deploy.sh", self.web, self.worker],
            cwd=self.root,
            env={**os.environ, "PATH": f"{self.root}:{os.environ['PATH']}", "FAIL_UP": str(int(fail))},
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_success_records_new_digest_pair_after_health_check(self):
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "release.env").read_text(),
                         f"WEB_IMAGE={self.web}\nWORKER_IMAGE={self.worker}\n")
        self.assertEqual(
            [line.split()[0] for line in (self.root / "calls").read_text().splitlines()],
            ["pull", "run", "up"],
        )

    def test_unhealthy_update_restarts_previous_images(self):
        result = self.deploy(fail=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual((self.root / "release.env").read_text(), self.previous)
        self.assertEqual((self.root / "calls").read_text().splitlines()[-1], "up release.env")


if __name__ == "__main__":
    unittest.main()
