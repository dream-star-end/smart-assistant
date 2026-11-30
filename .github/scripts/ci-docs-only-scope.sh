#!/usr/bin/env bash
# OCV5-949: Full git-diff docs-only scope detector for non-required PR CI workflows.
# - Only skips heavy non-required test jobs on `pull_request` events when EVERY changed path in the
#   immutable PR diff (`PR_BASE_SHA...PR_HEAD_SHA`) — and in `HEAD^1..HEAD` when checked out on
#   GitHub's synthetic PR merge commit — is strictly under `docs/*.md` or root `README.md`
#   (never `packages/**/*.md` runtime prompts, never `AGENTS.md`/`CLAUDE.md`).
# - Always fails closed (`run=true`) on `push`, `workflow_dispatch`, missing/invalid/unverifiable
#   40-hex SHAs, `HEAD` mismatch with `PR_HEAD_SHA`, git diff errors, empty diffs, or renames out
#   of code (`--no-renames`).
set -euo pipefail

emit_run() {
  local val="$1"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "run=${val}" >> "$GITHUB_OUTPUT"
  else
    echo "run=${val}"
  fi
}

is_hex40() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]]
}

check_diff_docs_only() {
  local range="$1"
  local require_non_empty="$2"
  local tmp_list
  tmp_list="$(mktemp)"
  if ! git diff --no-renames --name-only -z "$range" > "$tmp_list"; then
    rm -f "$tmp_list"
    return 1
  fi

  local count=0
  local non_doc=0
  local f
  while IFS= read -r -d '' f; do
    count=$((count + 1))
    case "$f" in
      docs/*.md|README.md) ;;
      *)
        non_doc=1
        break
        ;;
    esac
  done < "$tmp_list"
  rm -f "$tmp_list"

  if [[ "$non_doc" -ne 0 ]]; then
    return 1
  fi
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
  emit_run true
  exit 0
fi

resolved_base="$(git rev-parse --verify "${pr_base_sha}^{commit}" 2>/dev/null || true)"
resolved_head="$(git rev-parse --verify "${pr_head_sha}^{commit}" 2>/dev/null || true)"
checked_out_head="$(git rev-parse --verify "HEAD^{commit}" 2>/dev/null || true)"

if [[ "$resolved_base" != "$pr_base_sha" || "$resolved_head" != "$pr_head_sha" || -z "$checked_out_head" ]]; then
  emit_run true
  exit 0
fi

is_merge_checkout=0
if [[ "$checked_out_head" != "$pr_head_sha" ]]; then
  head_p2="$(git rev-parse --verify "HEAD^2^{commit}" 2>/dev/null || true)"
  head_p1="$(git rev-parse --verify "HEAD^1^{commit}" 2>/dev/null || true)"
  if [[ "$head_p2" != "$pr_head_sha" || -z "$head_p1" ]]; then
    emit_run true
    exit 0
  fi
  is_merge_checkout=1
fi

LAST_DIFF_COUNT=0
if ! check_diff_docs_only "${pr_base_sha}...${pr_head_sha}" 1; then
  emit_run true
  exit 0
fi
pr_count="$LAST_DIFF_COUNT"

if [[ "$is_merge_checkout" -eq 1 ]]; then
  if ! check_diff_docs_only "HEAD^1..HEAD" 0; then
    emit_run true
    exit 0
  fi
fi

echo "Docs-only PR diff (${pr_count} file(s)); skipping heavy non-required test jobs." >&2
emit_run false
