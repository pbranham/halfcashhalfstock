#!/bin/sh
# Vercel ignoreCommand wrapper. Exit 0 skips the deploy; exit 1 builds.
# Production deploys with no release notes are skipped quietly (no failed-build email).
# Previews are not gated. There is no skip flag.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# This file may live in scripts/ (repo) or next to the shared guard.
if [ -f "$HERE/require_release_notes.py" ]; then
  TOOL="$HERE/require_release_notes.py"
elif [ -f "$HERE/../require_release_notes.py" ]; then
  TOOL="$HERE/../require_release_notes.py"
else
  if [ "${VERCEL_ENV:-}" = "production" ]; then
    echo "release-notes: production deploy cancelled (require_release_notes.py is missing)" >&2
    exit 0
  fi
  echo "release-notes: require_release_notes.py is missing; not production, building" >&2
  exit 1
fi

if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
else
  if [ "${VERCEL_ENV:-}" = "production" ]; then
    echo "release-notes: production deploy cancelled (python3 is required to check notes)" >&2
    exit 0
  fi
  echo "release-notes: python3 not found; not production, building" >&2
  exit 1
fi

exec "$PY" "$TOOL" vercel-ignore
