#!/usr/bin/env bash
# Use the worker, release guard and prepare path, but only temporary Git repos.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp" GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_CONFIG_COUNT OC_V5_TARGET_BRANCH OC_V5_LEASE_BRANCH
trunk=feat/v5-aurora-rewrite
cursor=oc-local/v5-selfhost-release
control="$tmp/control"; repo="$tmp/personal"
git init -q -b "$trunk" "$control"
g() { git -C "$control" "$@"; }
w() { git -C "$repo" "$@"; }
denied() { if "$@"; then echo "unexpected acceptance: $*" >&2; exit 1; fi; }
g config user.name fixture
g config user.email fixture@example.invalid
g config extensions.worktreeConfig true
echo one >"$control/code"; g add code; g commit -qm one
base="$(g rev-parse HEAD)"
echo two >"$control/code"; g commit -qam two
tip="$(g rev-parse HEAD)"
git clone --quiet --bare "$control" "$tmp/remote"
g remote add origin "$tmp/remote"; g fetch -q origin
g worktree add -q --detach "$repo" "$base"
export OC_V5_LEASE_REPO_ROOT="$repo" OC_V5_LEASE_DB="$tmp/lease.db"
source "$dir/v5-lease-worker.sh"
source "$dir/lib/v5-selfhost-prepare.sh"
REPO_ROOT="$repo"
lease_init_db
die() { echo "$*" >&2; exit 1; }
denied v5_selfhost_cursor_managed "$repo"
# Relocate only the fixed path predicate. All proof, FF and target checks are real.
v5_selfhost_cursor_managed() { [[ "$1" == "$repo" ]]; }
denied v5_selfhost_bind_cursor
# Reproduce a controller moving the ref without changing this worktree's
# index, then detach only our release tree from the shared control branch.
w switch -q --ignore-other-worktrees "$trunk"
g switch -q -C "$trunk" "$base"
denied w diff --cached --quiet
w diff --cached --quiet "$tip"; w diff --quiet
before="$(stat -c '%i:%y' "$repo/code")"
w switch -q --no-track --no-overwrite-ignore -c "$cursor" "$tip"
[[ "$(stat -c '%i:%y' "$repo/code")" == "$before" && "$(g rev-parse HEAD)" == "$base" ]]
[[ -z "$(w status --porcelain)" ]]
base="$tip"
g switch -q -C "$trunk" "$base"
echo three >"$control/code"; g commit -qam three
tip="$(g rev-parse HEAD)"
g push -q origin "$trunk"

denied v5_selfhost_bind_cursor
w config --worktree openclaude.selfhostReleaseBranch "$trunk"
denied v5_selfhost_cursor_check "$repo" "$cursor"
denied v5_selfhost_cursor_check "$repo" "$trunk" "$tip"
OC_V5_TARGET_BRANCH="$cursor" denied v5_selfhost_bind_cursor
v5_selfhost_bind_cursor
[[ "$OC_V5_TARGET_BRANCH" == "$trunk" && "$(_prepare_target_branch)" == "$trunk" ]]
selfhost_prepare_assert_tip "$tip"
# A different controller checks out a stale commit on the shared local branch.
g switch -q -C "$trunk" "$base"
canonical_fast_forward "$base" "$tip"
[[ "$(g rev-parse HEAD)" == "$base" && "$(w rev-parse HEAD)" == "$tip" ]]
[[ -z "$(w status --porcelain)" && -z "$(g status --porcelain)" ]]
g switch -q -C "$trunk" "$tip"
g switch -q -C "$trunk" "$base"
[[ "$(w rev-parse HEAD)" == "$tip" ]]
v5_selfhost_cursor_check "$repo" "$trunk" "$tip"
denied canonical_fast_forward "$tip" "$base"
echo local >>"$repo/code"
denied canonical_fast_forward "$tip" "$tip"
w add code
denied canonical_fast_forward "$tip" "$tip"
[[ "$(tail -1 "$repo/code")" == local ]]
g worktree add -q --force "$tmp/duplicate" "$cursor"
denied v5_selfhost_bind_cursor
denied canonical_fast_forward "$tip" "$tip"
[[ "$(g rev-parse HEAD)" == "$base" && "$(w rev-parse HEAD)" == "$tip" ]]
echo 'PASS isolated cursor: explicit opt-in, duplicate checkout, divergent local head, dirty index, deployment branch and FF'
