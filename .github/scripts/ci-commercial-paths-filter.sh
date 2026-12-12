#!/usr/bin/env bash
# OCV5-962: Fail-closed pure git-diff path filter for commercial .github/workflows/v5-ci.yml.
# - On push / workflow_dispatch or any unverifiable/empty/unknown diff, fails closed
#   by emitting `true` for every area.
# - On pull_request, inspects both `PR_BASE_SHA...PR_HEAD_SHA` and (when checked out on
#   GitHub's synthetic PR merge commit) `HEAD^1..HEAD`, using `--no-renames -z` so renames
#   out of code cannot bypass filters and no GitHub 3,000-file API truncation occurs.
# - Strict allowlist: ONLY explicitly verified harmless paths may leave all areas `false`.
#   Any unknown code/config/root file (e.g. bunfig.toml, package.json, tsconfig*.json)
#   falls through to `*` -> all areas `true`.
set -euo pipefail

AREAS=(
  gateway
  storage
  web_react
  incidents
  protocol
  client_core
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
    # 1. Explicit shared root / CI orchestration inputs -> always full run
    package.json|package-lock.json|bun.lock|bunfig.toml|tsconfig.json|tsconfig.*.json|\
    .github/workflows/v5-ci.yml|.github/scripts/ci-commercial-paths-filter.sh|\
    .github/scripts/ci-same-tree-evidence.sh|.github/scripts/run-parallel.sh|\
    scripts/test-mutex.sh)
      set_all_true
      return 0
      ;;

    # 2. Explicit harmless / non-v5-CI paths (all filtered areas remain false;
    #    typecheck, lint, v5-ops, commercial-unit still run unconditionally).
    #    OCV5-962 (B2): NEVER blanket-exempt broad code/test/deploy directories
    #    like scripts/lib/*, scripts/__tests__/*, or deploy/*; unknown files must
    #    fall through to `*` -> fail-closed full run.
    docs/*|README.md|CHANGELOG.md|LICENSE|AGENTS.md|.gitignore|.editorconfig|\
    .claude/*|.github/CODEOWNERS|.github/ISSUE_TEMPLATE/*|\
    .github/PULL_REQUEST_TEMPLATE*|.github/pull_request_template*|\
    evals/*|apps/desktop/*|apps/mobile/*|\
    .github/known-failures/*|.github/workflows/v5-commercial-gate-receipts.yml|\
    .github/workflows/v5-integ-nightly.yml|\
    .github/workflows/v5-desktop.yml|\
    .github/workflows/v5-mobile.yml|.github/workflows/v5-server-release.yml|.github/scripts/*.test.*|\
    .github/scripts/ci-classify.mjs|.github/scripts/check-known-failures-policy.mjs|\
    .github/scripts/diff-known-failures.sh|.github/scripts/commercial-unit-gate.sh)
      return 0
      ;;

    # 3. Scoped package & runtime dependency graph (transitive dependents included)
    packages/protocol/*)
      AREA_VAL[protocol]=true
      AREA_VAL[client_core]=true
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      AREA_VAL[web_react]=true
      AREA_VAL[incidents]=true
      AREA_VAL[browser]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/client-core/*)
      AREA_VAL[client_core]=true
      AREA_VAL[web_react]=true
      AREA_VAL[incidents]=true
      AREA_VAL[browser]=true
      ;;
    packages/kernel/*)
      AREA_VAL[protocol]=true
      AREA_VAL[gateway]=true
      AREA_VAL[incidents]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/storage/*)
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      AREA_VAL[incidents]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/mcp-memory/*)
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[incidents]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/plugin-sdk/*)
      AREA_VAL[gateway]=true
      AREA_VAL[channels]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/gateway/*|claude-code-best/*)
      AREA_VAL[gateway]=true
      AREA_VAL[incidents]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/channels/*)
      AREA_VAL[channels]=true
      AREA_VAL[incidents]=true
      AREA_VAL[commercial_integ]=true
      ;;
    packages/cli/*)
      # gateway tests directly execute packages/cli/scripts/run-container-gateway.sh
      AREA_VAL[gateway]=true
      AREA_VAL[commercial_integ]=true
      ;;
    e2e/session-display/incident-waivers.json|e2e/session-display/incidents.json)
      # Consumed by check:v5:incidents (suite web-react fast incidents lane) and v5-ops,
      # not by web-react runtime/vitest/browser or gateway/storage/commercial_integ.
      AREA_VAL[incidents]=true
      ;;
    packages/web-react/*|e2e/*)
      AREA_VAL[web_react]=true
      AREA_VAL[incidents]=true
      AREA_VAL[browser]=true
      ;;
    packages/commercial/node-agent/*.go|packages/commercial/node-agent/go.mod|packages/commercial/node-agent/go.sum)
      # Pure Go node-agent sources/manifests only require the Go build/vet/race-test lane.
      AREA_VAL[node_agent_go]=true
      ;;
    packages/commercial/node-agent/*)
      # Non-Go files under node-agent/ must not shadow commercial checks.
      AREA_VAL[node_agent_go]=true
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
      AREA_VAL[gateway]=true
      AREA_VAL[storage]=true
      ;;
    packages/commercial/agent-sandbox/*)
      # packages/gateway/src/__tests__/zcodeWrapper.test.ts and platform-runtime tests
      # read agent-sandbox/build-image.sh, Dockerfile.openclaude-runtime, platform-runtime/bin/*
      AREA_VAL[gateway]=true
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
      ;;
    packages/commercial/src/http/*|packages/commercial/src/routes/*|packages/commercial/src/*/routes/*)
      # HTTP / route handlers also impact frontend API contracts and real browser flows
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
      AREA_VAL[gateway]=true
      AREA_VAL[storage]=true
      AREA_VAL[web_react]=true
      AREA_VAL[browser]=true
      AREA_VAL[client_core]=true
      ;;
    packages/commercial/*)
      # packages/gateway tests import commercial proxy helpers and
      # packages/storage/src/__tests__/sixTablesSqlArchitecture.test.ts scans commercial SQL
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
      AREA_VAL[gateway]=true
      AREA_VAL[storage]=true
      ;;

    # 4. Scripts / deploy / CI manifests with explicit scoped dependencies.
    #    Any other scripts/*, scripts/lib/*, scripts/__tests__/*, or deploy/* file
    #    (e.g. scripts/lib/advisorNoWriteProof.ts, scripts/__tests__/preparationLaneCoverage.test.ts)
    #    falls through to `*` -> fail-closed full run so cross-package proof gates never skip.
    scripts/agent-remote/*|scripts/ocv5-289/*|scripts/cursor-sand-box-relay/*)
      # gateway tests read scripts/agent-remote/core/controller.py & cursor-sand-box-relay;
      # storage sixTablesSqlArchitecture scans scripts/ocv5-289/*.ts
      AREA_VAL[gateway]=true
      AREA_VAL[storage]=true
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
      ;;
    deploy/v5-selfhost/runtime-build.env)
      # packages/gateway/src/__tests__/zcodeWrapper.test.ts reads runtime-build.env
      AREA_VAL[gateway]=true
      AREA_VAL[incidents]=true
      ;;
    scripts/build-v5-profile-control-worker.ts)
      # packages/storage/src/__tests__/profileControlBroker.test.ts runs this builder
      AREA_VAL[storage]=true
      AREA_VAL[gateway]=true
      AREA_VAL[commercial_integ]=true
      AREA_VAL[incidents]=true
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
    scripts/check-v5-incident-regressions.ts)
      AREA_VAL[incidents]=true
      ;;
    scripts/check-v5-e2e-selectors.ts|scripts/check-v5-tutorials.ts|*tutorial-sync-history.jsonl)
      AREA_VAL[web_react]=true
      AREA_VAL[incidents]=true
      ;;

    # 5. Fail-closed default: any unrecognized file/config triggers ALL areas
    *)
      set_all_true
      return 0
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

echo "[ci-paths-filter] PR diff (${pr_count} file(s)): gateway=${AREA_VAL[gateway]} storage=${AREA_VAL[storage]} web_react=${AREA_VAL[web_react]} incidents=${AREA_VAL[incidents]} protocol=${AREA_VAL[protocol]} client_core=${AREA_VAL[client_core]} channels=${AREA_VAL[channels]} commercial_integ=${AREA_VAL[commercial_integ]} node_agent_go=${AREA_VAL[node_agent_go]} browser=${AREA_VAL[browser]}" >&2
emit_current
