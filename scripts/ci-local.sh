#!/usr/bin/env bash
# halfcashhalfstock's one check list; CI (.github/workflows/ci.yml) runs this file.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
npm ci --no-audit --no-fund --loglevel=error
npm run lint
npm run typecheck
npm test
npm run build
echo "ci-local: all local checks passed."
