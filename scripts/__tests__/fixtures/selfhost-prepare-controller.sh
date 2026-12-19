#!/usr/bin/env bash
# OCV5-1419: exercise the worker predicate and the executor's exact-tip
# recheck with real Git objects, no remote transport, locks or services.
set -euo pipefail
scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$scripts/lib/v5-selfhost-prepare.sh"
die() { echo "$*" >&2; exit 73; }

# Require a fresh dependency review if the controller starts referencing a
# split module, its runner, or the pair/document entrypoints that import it.
if grep -rIE 'v5-synthetic-eval(/|-run-arm|-pair)|v5-document-artifact-pair' \
    "$scripts"/{lib,deploy-v5-selfhost.sh,v5-lease-worker.sh,v5-selfhost-master-release-lib.sh,v5-runtime-release-lib.sh}; then
  echo 'recheck synthetic evaluation controller dependencies' >&2
  exit 1
else
  [[ $? == 1 ]] || exit 1
fi

t="$(mktemp -d)"
trap 'rm -rf -- "$t"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export OC_V5_LEASE_BRANCH=target
REPO_ROOT="$t/repo"
git init -q -b canonical "$REPO_ROOT"
cd "$REPO_ROOT"
git config user.name fixture
git config user.email fixture@example.invalid
git remote add origin .
mkdir -p scripts/lib
helper=scripts/lib/v5-selfhost-runtime-build.sh
cp "$scripts/lib/v5-selfhost-runtime-build.sh" "$helper"
git add scripts
git commit -qm canonical

# #1930 split: canonical has no such directory. The target adds the five
# actual modules; a later edit is also eligible, not just this one commit.
git switch -qc target
dir=scripts/lib/v5-synthetic-eval
cp -R "$scripts/lib/v5-synthetic-eval" "$dir"
cp "$scripts/v5-synthetic-eval-run-arm.mjs" scripts/
git add scripts
git commit -qm split
split="$(git rev-parse HEAD)"
echo '// eval only' >>"$dir/shared.mjs"
git commit -qam eval
tip="$(git rev-parse HEAD)"
git switch -q canonical
selfhost_prepare_controller_matches "$split" || { echo 'split blocked drain prepare' >&2; exit 1; }
selfhost_prepare_assert_tip "$tip"
if (selfhost_prepare_assert_tip "$split") 2>"$t/stale"; then exit 1; fi
grep -q 'tip changed' "$t/stale"

reject() {
  if selfhost_prepare_controller_matches "$1"; then
    echo "unexpected controller match: $2" >&2
    exit 1
  fi
}
echo '# local controller edit' >>"$helper"
reject "$tip" 'dirty controller'
git restore "$helper"
mv "$helper" "$t/helper"
reject "$tip" 'missing dependency'
mv "$t/helper" "$helper"
touch scripts/lib/unknown.sh
reject "$tip" 'untracked helper'
mv scripts/lib/unknown.sh "$t/unknown"

# Produce each negative from the same valid tip without moving canonical.
for change in controller missing new extra partial link; do
  git switch -q --detach "$tip"
  case "$change" in
    controller) echo '# changed' >>"$helper" ;;
    missing) git rm -q "$helper" ;;
    new) touch scripts/lib/unknown.sh ;;
    extra) touch "$dir/other.mjs" ;;
    partial) git rm -q "$dir/turnVerification.mjs" ;;
    link) git rm -q "$dir/shared.mjs"; ln -s argsAndInputs.mjs "$dir/shared.mjs" ;;
  esac
  git add scripts
  git commit -qm "$change"
  bad="$(git rev-parse HEAD)"
  git switch -q canonical
  reject "$bad" "$change"
done
git switch -q --detach "$split"
selfhost_prepare_assert_tip "$tip"
echo 'drain controller: verified split, eval edit, stale tip and controller negatives'
