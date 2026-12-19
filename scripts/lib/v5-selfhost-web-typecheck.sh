#!/usr/bin/env bash
# OCV5-1411. Optional, read-only proof for one full-lane web compile.
# Never sourced by the deploy process, never sets a train-wide CI flag.
# The caller bounds the whole check and runs the local compiler on ANY miss.
set -euo pipefail
umask 077
REPO_ROOT="${1:?repository}"
sha="${2:?source commit}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"
export GH_HOST=github.com GH_REPO=dream-star-end/smart-assistant GH_PROMPT_DISABLED=1
CI_WORKFLOW_FILE=v5-ci.yml
[[ "$(git remote get-url origin)" == "https://github.com/$GH_REPO.git" ]] || exit 1

# Only the merged PR on the protected branch can supply the head. A squash
# commit need not equal the head, so the tested tree must be checked below.
head="$(gh api "repos/$GH_REPO/commits/$sha/pulls" |
  jq -er --arg repo "$GH_REPO" --arg sha "$sha" '
    [.[] | select(.merged_at != null and .merge_commit_sha == $sha and
      .base.ref == "feat/v5-aurora-rewrite" and .base.repo.full_name == $repo and
      .head.repo.full_name == $repo)] | select(length == 1) | .[0].head.sha')"
[[ "$head" =~ ^[0-9a-f]{40}$ ]] || exit 1
required="$(gh api "repos/$GH_REPO/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks" |
  jq -er '.contexts | select(type=="array" and index("typecheck") and index("web-react"))
    | select(all(.[]; type=="string" and length>0 and (test("[\\r\\n]")|not))) | .[]')"

# Reuse the existing full-coverage, exact-tree, run/attempt and required
# context verifier. Its API adapter makes one request per resource (no
# retries) and requires actual successful typecheck steps, not neutral,
# skipped or ambiguous results. A rerun goes to the local compiler.
source "$here/v5-commercial-gate-cache.sh"
_ci_gh_api_retry() {
  if [[ "$1" != --paginate ]]; then
    gh api "$@"
    return
  fi
  local path="$2" run
  [[ "$path" =~ /actions/runs/([1-9][0-9]*)/attempts/1/jobs$ ]] || return 1
  run="${BASH_REMATCH[1]}"
  gh api --paginate "$path?per_page=100" | jq -se --arg head "$head" --argjson run "$run" '
    def passed($name): [.[] | select(.name == $name)] |
      length == 1 and .[0].status == "completed" and .[0].conclusion == "success";
    [.[].jobs[]] as $jobs |
    select(($jobs | all(.[]; .run_id == $run and .head_sha == $head and .run_attempt == 1))
      and ($jobs | passed("tested-tree") and passed("typecheck") and passed("web-react"))
      and ([$jobs[] | select(.name == "typecheck") | .steps[]] |
        passed("Checkout") and passed("Install dependencies") and passed("Run typecheck")
        and passed("Bind web typecheck to this run and checkout"))) | .[]'
}
commercial_verify_same_tree_ci_evidence "$sha" "$head" "$required" || exit 1
printf 'web-typecheck: verified full same-tree PR head=%.12s target=%.12s\n' "$head" "$sha"
