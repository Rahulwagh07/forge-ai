import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "resolve-image.sh"
MOCK_AWS = r'''#!/bin/bash
case "$2" in
  describe-stacks)
    if [[ $CASE == new ]]; then echo "ValidationError: stack does not exist" >&2; exit 1; fi
    if [[ $CASE == denied ]]; then echo AccessDenied >&2; exit 1; fi
    echo '{"StackStatus":"CREATE_COMPLETE","Parameters":[{"ParameterKey":"WebImageUri","ParameterValue":"registry/app@sha256:deployed"}]}'
    ;;
  describe-images)
    if [[ "$*" == *imageDigest=* ]]; then
      printf 'web-%040d\n' 1
    elif [[ $CASE == retry ]]; then
      printf 'sha256:%064d\n' 2
    elif [[ $CASE == unavailable ]]; then
      echo "Service unavailable" >&2; exit 1
    else
      echo ImageNotFoundException >&2; exit 1
    fi
    ;;
  *) exit 2 ;;
esac
'''

MOCK_GIT = r'''#!/bin/bash
if [[ $1 == cat-file ]]; then exit 0; fi
[[ $1 == diff && "$*" == *bun.lock* && "$*" == *apps/web/* ]] || exit 2
[[ $CASE == unchanged ]]
'''


class ImageTests(unittest.TestCase):
    def test_image_resolution(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name, source in [("aws", MOCK_AWS), ("git", MOCK_GIT)]:
                path = Path(tmp) / name
                path.write_text(source)
                path.chmod(0o755)
            for case, uri in {
                "new": "", "changed": "", "unchanged": "registry/app@sha256:deployed",
                "retry": "registry/app@sha256:" + "2".zfill(64),
                "denied": None, "unavailable": None,
            }.items():
                with self.subTest(case=case):
                    result = subprocess.run(
                        ["bash", str(SCRIPT), "web"], capture_output=True, text=True,
                        env={**os.environ, "PATH": f"{tmp}:{os.environ['PATH']}",
                             "REGISTRY": "registry", "ECR_REPOSITORY": "app",
                             "CASE": case, "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": "a" * 40},
                    )
                    self.assertEqual(result.returncode == 0, uri is not None, result.stderr)
                    self.assertEqual(result.stdout.strip(), uri or "")


if __name__ == "__main__":
    unittest.main()
