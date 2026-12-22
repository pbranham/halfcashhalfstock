#!/usr/bin/env bash
# halfcashhalfstock's one check list, run by cove's pre-push hook and by CI
# (.github/workflows/ci.yml -> pbranham/cove standard-ci.yml on a self-hosted ci runner).
# Same steps the old GitHub-hosted CI ran: lint, typecheck, test, build.
# Tests need no database or API keys (fetch and pg are mocked).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
npm ci --no-audit --no-fund
npm run lint
npm run typecheck
npm test
npm run build
echo "ci-local: all local checks passed."
