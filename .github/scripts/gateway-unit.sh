#!/usr/bin/env bash
# Invoked inside the gateway mutex, after the mandatory integration discovery check.
set -euo pipefail
# Keep discovery authoritative and propagate even a partial find failure.
files=$(find packages/gateway/src -type f -name "*.test.ts" ! -name "*.integ.test.ts" -print0 |
  node .github/scripts/gateway-unit-plan.mjs "${GATEWAY_UNIT_SHARD-}")
[[ -n "$files" ]] || { echo "::error::empty gateway unit suite" >&2; exit 2; }
mapfile -t selected <<< "$files"
if [[ "${1:-}" == --list-shard ]]; then
  printf '%s\n' "${selected[@]}"
  exit 0
fi
exec npx tsx --test --test-concurrency=1 "${selected[@]}" "$@"
