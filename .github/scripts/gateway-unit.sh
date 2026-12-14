#!/usr/bin/env bash
# Invoked inside the gateway mutex, after the mandatory integration discovery check.
set -euo pipefail
files=$(find packages/gateway/src -type f -name "*.test.ts" ! -name "*.integ.test.ts")
[[ -n "$files" ]] || { echo "::error::empty gateway unit suite" >&2; exit 2; }
case "${GATEWAY_UNIT_SHARD-}" in
  '') mapfile -t selected <<< "$files" ;; # Preserve the default local order.
  1/2|2/2|[1-5]/5)
    sorted=$(LC_ALL=C sort <<< "$files")
    mapfile -t all <<< "$sorted"
    selected=()
    for ((i=${GATEWAY_UNIT_SHARD%/*}-1; i<${#all[@]}; i+=${GATEWAY_UNIT_SHARD#*/})); do
      selected+=("${all[i]}")
    done
    (( ${#selected[@]} )) || { echo "::error::empty gateway shard" >&2; exit 2; }
    ;;
  *) echo "::error::invalid GATEWAY_UNIT_SHARD (expected K/2 or K/5)" >&2; exit 2 ;;
esac
if [[ "${1:-}" == --list-shard ]]; then
  printf '%s\n' "${selected[@]}"
  exit 0
fi
exec npx tsx --test --test-concurrency=1 "${selected[@]}" "$@"
