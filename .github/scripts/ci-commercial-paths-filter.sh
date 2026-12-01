#!/usr/bin/env bash
# OCV5-962: Pure git-diff path filter for commercial .github/workflows/v5-ci.yml.
# - On push / workflow_dispatch or any unverifiable/empty/shared-root diff, fails closed
#   by emitting `true` for every area.
# - On pull_request, inspects both `PR_BASE_SHA...PR_HEAD_SHA` and (when checked out on
#   GitHub's synthetic PR merge commit) `HEAD^1..HEAD`, using `--no-renames -z` so renames
#   out of code cannot bypass filters and no GitHub 3,000-file API truncation occurs.
set -euo pipefail

AREAS=(
  gateway
  storage
  web_react
  protocol
  channels
  commercial_integ
  node_agent_go
  browser
)

declare -A AREA_VAL=()
for area in "${AREAS[@]}"; do
  AREA_VAL["$area"]=false
done

emit_all() {
  local val="$1" area
  for area in "${AREAS[@]}"; do
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
      printf '%s=%s\n' "$area" "$val" >> "$GITHUB_OUTPUT"
    else
      printf '%s=%s\n' "$area" "$val"
    fi
  done
}

emit_current() {
  local area
  for area in "${AREAS[@]}"; do
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
      printf '%s=%s\n' "$area" "${AREA_VAL[$area]}" >> "$GITHUB_OUTPUT"
    else
      printf '%s=%s\n' "$area" "${AREA_VAL[$area]}"
    fi
  done
}

set_all_true() {
  local area
  for area in "${AREAS[@]}"; do
    AREA_VAL["$area"]=true
  done
}

is_hex40() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]]
}

classify_path() {
  local f="$1"
  case "$f" in
    package.json|package-lock.json|bun.lock|tsconfig.json|tsconfig.*.json|\
    .github/workflows/v5-ci.yml|.github/scripts/ci-commercial-paths-filter.sh|\
    .github/scripts/run-parallel.sh|scripts/test-mutex.sh)
      set_all_true
      return 0
      ;;
    packages/protocol/*)
      AREA_VAL[protocol]=true
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      AREA_VAL[web_react]=true
      AREA_VAL[browser]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/kernel/*)
      AREA_VAL[protocol]=true
      AREA_VAL[gateway]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/storage/*)
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/mcp-memory/*)
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      ;;
    packages/plugin-sdk/*)
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      ;;
    packages/gateway/*|claude-code-best/*)
      AREA_VAL[gateway]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/channels/*)
      AREA_VAL[channels]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/web-react/*|e2e/*)
      AREA_VAL[web_react]=true
      AREA_VAL[browser]=true
      ;;
    packages/commercial/node-agent/*)
      AREA_VAL[node_agent_go]=true
      ;;
    packages/commercial/*)
      AREA_VAL[commercial_integ]=true
      ;;
    .github/integ-tiers/*|.github/scripts/commercial-integ-gate.sh|\
    .github/scripts/integ-shard-budget.ts|scripts/check-integ-tiers.ts)
      AREA_VAL[commercial_integ]=true
      ;;
    scripts/check-gateway-test-discovery.ts)
      AREA_VAL[gateway]=true
      ;;
    scripts/lib/resolve-browser.mjs)
      AREA_VAL[browser]=true
      ;;
    scripts/check-v5-incident-regressions.ts|scripts/check-incident-ledger-superset.ts|\
    scripts/check-v5-e2e-selectors.ts|scripts/check-v5-tutorials.ts|\
    scripts/check-v5-cursor-sand-inference.ts|scripts/check-v5-ccb-mcp-availability.ts|\
    scripts/check-v5-cron-submit-boundary.ts|scripts/__tests__/cronSubmitBoundaryGate.test.ts|\
    scripts/check-v5-session-unavailable-rootfix.ts|scripts/check-v5-taskboard-commercial-gate.ts|\
    scripts/check-v5-delegate-billing-requestid.ts|scripts/check-v5-codex-chatgpt-ws.ts|\
    scripts/check-v5-advisor-1m-dup-picker.ts|*incidents.json|*tutorial-sync-history.jsonl)
      AREA_VAL[web_react]=true
      ;;
  esac
}

scan_diff_range() {
  local range="$1" require_non_empty="$2" tmp_list count=0 f
  tmp_list="$(mktemp)"
  if ! git diff --no-renames --name-only -z "$range" > "$tmp_list"; then
    rm -f "$tmp_list"
    return 1
  fi
  while IFS= read -r -d '' f; do
    count=$((count + 1))
    classify_path "$f"
  done < "$tmp_list"
  rm -f "$tmp_list"
  if [[ "$require_non_empty" == "1" && "$count" -eq 0 ]]; then
    return 1
  fi
  LAST_DIFF_COUNT="$count"
  return 0
}

event="${EVENT:-${GITHUB_EVENT_NAME:-}}"
pr_base_sha="$(printf '%s' "${PR_BASE_SHA:-}" | tr 'A-F' 'a-f')"
pr_head_sha="$(printf '%s' "${PR_HEAD_SHA:-}" | tr 'A-F' 'a-f')"

if [[ "$event" != "pull_request" ]] || ! is_hex40 "$pr_base_sha" || ! is_hex40 "$pr_head_sha"; then
  echo "[ci-paths-filter] event=${event:-<empty>} -> full run (all areas=true)" >&2
  emit_all true
  exit 0
fi

resolved_base="$(git rev-parse --verify "${pr_base_sha}^{commit}" 2>/dev/null || true)"
resolved_head="$(git rev-parse --verify "${pr_head_sha}^{commit}" 2>/dev/null || true)"
checked_out_head="$(git rev-parse --verify "HEAD^{commit}" 2>/dev/null || true)"

if [[ "$resolved_base" != "$pr_base_sha" || "$resolved_head" != "$pr_head_sha" || -z "$checked_out_head" ]]; then
  echo "[ci-paths-filter] unverifiable PR commits -> fail-closed (all areas=true)" >&2
  emit_all true
  exit 0
fi

is_merge_checkout=0
if [[ "$checked_out_head" != "$pr_head_sha" ]]; then
  head_p2="$(git rev-parse --verify "HEAD^2^{commit}" 2>/dev/null || true)"
  head_p1="$(git rev-parse --verify "HEAD^1^{commit}" 2>/dev/null || true)"
  if [[ "$head_p2" != "$pr_head_sha" || -z "$head_p1" ]]; then
    echo "[ci-paths-filter] HEAD does not match PR_HEAD_SHA or synthetic merge commit -> fail-closed (all areas=true)" >&2
    emit_all true
    exit 0
  fi
  is_merge_checkout=1
fi

LAST_DIFF_COUNT=0
if ! scan_diff_range "${pr_base_sha}...${pr_head_sha}" 1; then
  echo "[ci-paths-filter] git diff failed or empty -> fail-closed (all areas=true)" >&2
  emit_all true
  exit 0
fi
pr_count="$LAST_DIFF_COUNT"

if [[ "$is_merge_checkout" -eq 1 ]]; then
  if ! scan_diff_range "HEAD^1..HEAD" 0; then
    echo "[ci-paths-filter] synthetic merge diff failed -> fail-closed (all areas=true)" >&2
    emit_all true
    exit 0
  fi
fi

echo "[ci-paths-filter] PR diff (${pr_count} file(s)): gateway=${AREA_VAL[gateway]} storage=${AREA_VAL[storage]} web_react=${AREA_VAL[web_react]} protocol=${AREA_VAL[protocol]} channels=${AREA_VAL[channels]} commercial_integ=${AREA_VAL[commercial_integ]} node_agent_go=${AREA_VAL[node_agent_go]} browser=${AREA_VAL[browser]}" >&2
emit_current
