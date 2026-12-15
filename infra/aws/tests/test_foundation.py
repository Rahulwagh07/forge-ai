import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

AWS = Path(__file__).resolve().parents[1]


class FoundationTests(unittest.TestCase):
    def test_nested_outputs_exist(self):
        template = (AWS / "foundation.yaml").read_text()
        stacks = dict(re.findall(
            r"^  (\w+):\n    Type: AWS::CloudFormation::Stack\n    Properties:\n      TemplateURL: (.+)",
            template, re.M,
        ))
        self.assertEqual(len(stacks), 4)
        for stack, key in re.findall(r"!GetAtt (\w+)\.Outputs\.(\w+)", template):
            outputs = (AWS / stacks[stack]).read_text().split("\nOutputs:\n")[1]
            self.assertIn(f"  {key}:\n", outputs)

    def test_package_before_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            aws = Path(directory) / "aws"
            aws.write_text("""#!/usr/bin/env python3
import json, sys
print(json.dumps(sys.argv[1:]))
""")
            aws.chmod(0o755)
            env = {**os.environ, "PATH": f"{directory}:{os.environ['PATH']}",
                   "FORGE_TEMPLATE_BUCKET": "test", "FORGE_GITHUB_REPOSITORY": "org/repo"}
            for zones in ("a,a", "a,b"):
                result = subprocess.run(
                    ["bash", str(AWS / "deploy-foundation.sh")],
                    env={**env, "FORGE_AVAILABILITY_ZONES": zones}, capture_output=True, text=True,
                )
                if zones == "a,a":
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(result.stdout)
                    continue
                self.assertEqual(result.returncode, 0, result.stderr)
                package, deploy = map(json.loads, result.stdout.splitlines())
                self.assertEqual(package[1], "package")
                self.assertEqual(deploy[1], "deploy")
                self.assertEqual(package[package.index("--output-template-file") + 1],
                                 deploy[deploy.index("--template-file") + 1])


if __name__ == "__main__":
    unittest.main()
