#!/bin/bash
# Everything a change must pass, from a fresh clone. Same checks as `npm run ci`, with the independent ones in parallel.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

# Install when node_modules is missing or older than the lockfile.
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --no-audit --no-fund || exit 1
fi

logs=$(mktemp -d) || exit 1
trap 'rm -rf "$logs"' EXIT

npm run typecheck > "$logs/typecheck" 2>&1 & typecheck=$!
npm run lint > "$logs/lint" 2>&1 & lint=$!
npm run build > "$logs/build" 2>&1 & build=$!

failed=0
wait "$typecheck" || { cat "$logs/typecheck"; echo "FAILED: typecheck"; failed=1; }
wait "$lint" || { cat "$logs/lint"; echo "FAILED: lint"; failed=1; }
wait "$build" || { cat "$logs/build"; echo "FAILED: build"; failed=1; }
[ "$failed" -eq 0 ] || exit 1

# After the build: the CLI tests run dist/cli.js.
npm test || { echo "FAILED: tests"; exit 1; }
echo "All checks passed"
