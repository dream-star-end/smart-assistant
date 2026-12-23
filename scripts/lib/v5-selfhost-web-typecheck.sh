#!/usr/bin/env bash
# OCV5-1411/1493. Optional read-only proof for one worker web compile.
# Never sourced by the deploy process, never sets a train-wide CI flag.
# The caller bounds the whole check and runs the local compiler on ANY miss.
set -euo pipefail
umask 077
# The digest is produced *after* CI typecheck and compared with the
# archived staging tree, not with the mutable checkout's node_modules.
# Hash files at their relative paths on both sides. A different nested
# workspace compiler may shadow the root compiler in an npm script.
fingerprint() (
  set -euo pipefail
  local tree node_version npm_version
  tree="$(git rev-parse "${1}^{tree}")"
  [[ "$tree" =~ ^[a-f0-9]{40}$ ]]
  cd "$2"
  node_version="$(node -v)"
  npm_version="$(npm --version)"
  [[ -n "$node_version" && -n "$npm_version" && -x node_modules/.bin/tsc ]]
  if [[ -e packages/web-react/node_modules/.bin/tsc ]]; then
    [[ packages/web-react/node_modules/.bin/tsc -ef node_modules/.bin/tsc ]]
  fi
  {
    printf '%s\n' "$tree" "$node_version" "$npm_version"
    sha256sum package-lock.json node_modules/.bin/tsc node_modules/typescript/{package.json,lib/{tsc,_tsc}.js}
  } | sha256sum | cut -d' ' -f1
)
if [[ "${1:-}" == --fingerprint ]]; then
  [[ "${2:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$2" ]] || exit 1
  fingerprint "$2" "$PWD"
  exit 0
fi

REPO_ROOT="${1:?repository}"
sha="${2:?source commit}"
staging="${3:?staging directory}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
phase=origin
log_miss() {
  if (( $1 != 0 )); then printf "web-typecheck: miss stage=%s rc=%s\n" "$phase" "$1" >&2; fi
}
trap 'log_miss "$?"' EXIT
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"
export GH_HOST=github.com GH_REPO=dream-star-end/smart-assistant GH_PROMPT_DISABLED=1
CI_WORKFLOW_FILE=v5-ci.yml
[[ "$(git remote get-url origin)" == "https://github.com/$GH_REPO.git" ]] || exit 1

phase=compiler-fingerprint
digest="$(fingerprint "$sha" "$staging")"
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || exit 1
# A missing, duplicate, skipped or stale stamp is not a proof.
stamp="Web compiler v1=$digest"

phase=merged-pr
# Only the merged PR on the protected branch can supply the head. A squash
# commit need not equal the head, so the tested tree must be checked below.
head="$(gh api "repos/$GH_REPO/commits/$sha/pulls" |
  jq -er --arg repo "$GH_REPO" --arg sha "$sha" '
    [.[] | select(.merged_at != null and .merge_commit_sha == $sha and
      .base.ref == "feat/v5-aurora-rewrite" and .base.repo.full_name == $repo and
      .head.repo.full_name == $repo)] | select(length == 1) | .[0].head.sha')"
[[ "$head" =~ ^[0-9a-f]{40}$ ]] || exit 1
phase=protected-contexts
required="$(gh api "repos/$GH_REPO/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks" |
  jq -er '.contexts | select(type=="array" and index("typecheck") and index("web-react"))
    | select(all(.[]; type=="string" and length>0 and (test("[\\r\\n]")|not))) | .[]')"

# A filtered PR cannot attest a full tree. Its protected-branch push can,
# independently: it checks out the target SHA itself. A deduplicated push
# has skipped jobs and must NOT count. Never pool results across attempts.
pending_push=""
proof_mode="${4:-}"
proof_arg="${5:-}"
verified_push() {
  local branch=feat/v5-aurora-rewrite run
  run="$(gh api "repos/$GH_REPO/actions/workflows/$CI_WORKFLOW_FILE/runs?head_sha=$sha&event=push&branch=feat%2Fv5-aurora-rewrite&per_page=2" |
    jq -er --arg repo "$GH_REPO" --arg branch "$branch" --arg sha "$sha" '
      select(.total_count == 1 and (.workflow_runs | length) == 1) | .workflow_runs[0]
      | select(.event == "push" and .head_sha == $sha and .head_branch == $branch
          and .repository.full_name == $repo and .head_repository.full_name == $repo
          and .path == ".github/workflows/v5-ci.yml" and .run_attempt == 1
          and (.id | type == "number" and . > 0 and floor == .))
      | if .status == "completed" and .conclusion == "success" then .id
        elif .status == "in_progress" and .conclusion == null then "pending:\(.id)"
        else empty end')" || return 1
  if [[ "$run" =~ ^pending:([1-9][0-9]*)$ ]]; then
    pending_push="${BASH_REMATCH[1]}"
    return 1
  fi
  [[ "$run" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$proof_mode" != --late-push || "$run" == "$proof_arg" ]] || return 1
  # One complete page or a miss. tested-tree is the only PR-only job.
  gh api "repos/$GH_REPO/actions/runs/$run/attempts/1/jobs?per_page=100" |
    jq -e --argjson run "$run" --arg sha "$sha" --arg branch "$branch" --arg required "$required" --arg stamp "$stamp" '
      def passed($name): [.[] | select(.name == $name)] |
        length == 1 and .[0].status == "completed" and .[0].conclusion == "success";
      .total_count as $n | .jobs as $jobs |
      ($jobs | type == "array" and length == $n) and
      ([$jobs[].id] | unique | length == $n) and ([$jobs[].name] | unique | length == $n) and
      all($jobs[]; (.id | type == "number" and . > 0 and floor == .) and
        .run_id == $run and .run_attempt == 1 and .head_sha == $sha and .head_branch == $branch
        and .status == "completed" and
        (if .name == "tested-tree" then .conclusion == "skipped" else .conclusion == "success" end)) and
      all(($required | split("\n") + ["same-tree-evidence", "changes", "ci-classify"])[]; . as $ctx | $jobs | passed($ctx)) and
      ([$jobs[] | select(.name == "typecheck") | .steps[]] |
        passed("Checkout") and passed("Setup Node") and passed("Install dependencies") and passed("Run typecheck")
        and passed("Bind web typecheck to this run and checkout")
        and ([.[] | select(.name | startswith("Web compiler v1="))] | length == 1 and passed($stamp))) and
      all(range(1;6); "web-react (\(.)/5)" as $part |
        [$jobs[] | select(.name == $part) | .steps[]] | passed("Run web-react part"))' >/dev/null || return 1
  printf 'web-typecheck: verified full push run=%s target=%.12s\n' "$run" "$sha"
}
if verified_push; then exit 0; fi
# The slow local compiler can only be superseded by this one exact push.
# No PR fallback, merged results from other attempts, or polling.
if [[ "$proof_mode" == --late-push ]]; then phase=late-push; exit 1; fi

# Scheduling hint only. If the only unfinished job is the observer, let
# the already-running Vite finish before deciding whether to start tsc.
# 75 is never a green result. No sleeping, polling or artifact reuse here.
only_classifier_left() {
  local rid="$1"
  gh api "repos/$GH_REPO/actions/runs/$rid/attempts/1/jobs?per_page=100" |
    jq -e --argjson run "$rid" --arg head "$head" --arg required "$required" --arg stamp "$stamp" '
      def passed($name): [.[] | select(.name==$name)] |
        length==1 and .[0].status=="completed" and .[0].conclusion=="success";
      .total_count as $n | .jobs as $jobs |
      ($jobs | type=="array" and length==$n) and
      ([$jobs[].name] | unique | length==$n) and ([$jobs[].id] | unique | length==$n) and
      any($jobs[]; .name=="ci-classify" and (.status=="queued" or .status=="in_progress")) and
      all($jobs[]; .run_id==$run and .run_attempt==1 and .head_sha==$head and
        (if .name=="ci-classify" then .conclusion==null
         elif .name=="same-tree-evidence" then .status=="completed" and .conclusion=="skipped"
         else .status=="completed" and .conclusion=="success" end)) and
      all(($required | split("\n") + ["changes","tested-tree"])[]; . as $ctx | $jobs | passed($ctx)) and
      ([$jobs[] | select(.name=="typecheck") | .steps[]] | passed($stamp) and passed("Run typecheck"))' >/dev/null
}

# Read latest once per proof invocation. Reuse its response only for this
# exact read inside the shared verifier. No advisory result crosses builds.
phase=latest-pr
run_path="repos/{owner}/{repo}/actions/workflows/$CI_WORKFLOW_FILE/runs?head_sha=$head&event=pull_request&per_page=50"
pr_row="$(gh api "$run_path" --jq '[.workflow_runs[]] | sort_by(.created_at) | last |
  if .==null then "" else [(.status // ""), (.conclusion // "none"), ((.id // 0)|tostring), ((.run_attempt // "missing")|tostring)] | @tsv end')" || exit 1
pending_pr=$'^in_progress\tnone\t([1-9][0-9]*)\t1$'
if [[ "$proof_mode" == --overlap && "$pr_row" =~ $pending_pr ]] &&
    only_classifier_left "${BASH_REMATCH[1]}"; then
  phase=classifier-tail
  exit 75
fi

# Reuse the existing full-coverage, exact-tree, run/attempt and required
# context verifier. Its API adapter makes one request per resource (no
# retries) and requires actual successful typecheck steps, not neutral,
# skipped or ambiguous results. A rerun goes to the local compiler.
source "$here/v5-commercial-gate-cache.sh"
_ci_gh_api_retry() {
  if [[ "$1" != --paginate ]]; then
    [[ "$1" == "$run_path" && "$2" == --jq ]] || return 1
    printf '%s\n' "$pr_row"
    return
  fi
  local path="$2" run
  [[ "$path" =~ /actions/runs/([1-9][0-9]*)/attempts/1/jobs$ ]] || return 1
  run="${BASH_REMATCH[1]}"
  gh api --paginate "$path?per_page=100" | jq -se --arg head "$head" --argjson run "$run" --arg required "$required" --arg stamp "$stamp" '
    def passed($name): [.[] | select(.name == $name)] |
      length == 1 and .[0].status == "completed" and .[0].conclusion == "success";
    [.[].jobs[]] as $jobs |
    select(($jobs | all(.[]; .run_id == $run and .head_sha == $head and .run_attempt == 1))
      and ($jobs | passed("tested-tree"))
      and all(($required | split("\n"))[]; . as $ctx | $jobs | passed($ctx))
      and ([$jobs[] | select(.name == "typecheck") | .steps[]] |
        passed("Checkout") and passed("Setup Node") and passed("Install dependencies") and passed("Run typecheck")
        and passed("Bind web typecheck to this run and checkout")
        and ([.[] | select(.name | startswith("Web compiler v1="))] | length == 1 and passed($stamp)))) | .[]'
}
phase=push-or-same-tree-proof
if ! commercial_verify_same_tree_ci_evidence "$sha" "$head" "$required"; then
  # A private scheduling hint, never authority. 76 still STARTS local tsc.
  if [[ "$proof_mode" == --overlap && -n "$pending_push" && -n "$proof_arg" ]] &&
     ( set -C; printf '%s\n' "$pending_push" >"$proof_arg" ); then
    phase=push-in-progress
    exit 76
  fi
  exit 1
fi
printf 'web-typecheck: verified full same-tree PR head=%.12s target=%.12s\n' "$head" "$sha"
