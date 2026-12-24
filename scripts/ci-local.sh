#!/usr/bin/env bash
# This repo's one check list, run by BOTH cove's pre-push hook and CI
# (pbranham/cove standard-ci.yml, called from .github/workflows/ci.yml).
# Add or change a check here, never in the workflow.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

npm ci
npm run lint
npm run typecheck
npm test
npm run build

echo "ci-local: all local checks passed."
