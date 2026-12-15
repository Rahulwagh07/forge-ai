#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
shellcheck -a -x -P SCRIPTDIR deploy-*.sh resolve-image.sh check.sh runner/*.sh
cfn-lint -r ap-southeast-2 -t ./*.yaml templates/*.yaml
python3 -B -m unittest discover -s tests
