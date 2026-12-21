#!/usr/bin/env bash
# Offline only: no access to the live queue or repository history.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/lib/master-release/02-preflight-and-frontend.sh"
root="$(mktemp -d)"
trap 'find "$root" -depth -delete' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
REPO_ROOT="$root/code"
LEASE_DB="$root/lease.db"
LEASE_TRAIN_ACTIVE=1
LEASE_TRAIN_ID=tr-20261221T071234Z-0123456789ab
mlog() { echo "$*"; }
tsum_note() { printf '%s %s\n' "$1" "$2" >"$root/summary"; }
git init -q "$REPO_ROOT"
cd "$REPO_ROOT"
commit_fixture() {
  git add -- "$1"
  git -c user.email=test@example.invalid -c user.name=fixture commit -qm fixture
  git rev-parse HEAD
}
file=packages/demo/src/layout.ts
mkdir -p "$(dirname "$file")"
echo 'import(modPath)' >"$file"
first="$(commit_fixture "$file")"
echo 1 >unrelated
LEASE_TARGET_SHA="$(commit_fixture unrelated)"
sqlite3 "$LEASE_DB" <<SQL
CREATE TABLE train(seq INTEGER PRIMARY KEY, id, target_sha, resource, status, evidence_json);
INSERT INTO train VALUES
 (1,'last','$first','deploy:selfhost','failed',json_object('hostImportV1','$file:1')),
 (2,'other','$first','test:other','committed','{}'),
 (3,'$LEASE_TRAIN_ID','$LEASE_TARGET_SHA','deploy:selfhost','building','{}');
SQL

master_retry_import_first "$LEASE_TARGET_SHA"
grep -qx "priorHostImportBlob $(git rev-parse "$first:$file")" "$root/summary"
normal() {
  if master_retry_import_first "$LEASE_TARGET_SHA"; then
    echo 'unexpected serial build' >&2
    exit 1
  fi
}
LEASE_TRAIN_ACTIVE=0 normal
LEASE_TRAIN_ID='broken' normal
sqlite3 "$LEASE_DB" "UPDATE train SET status='committed' WHERE seq=1"
normal
sqlite3 "$LEASE_DB" "UPDATE train SET status='failed',evidence_json='not-json' WHERE seq=1"
normal
sqlite3 "$LEASE_DB" "UPDATE train SET evidence_json=json_object('hostImportV1','../../outside:1') WHERE seq=1"
normal
sqlite3 "$LEASE_DB" "UPDATE train SET evidence_json=json_object('hostImportV1','$file:1') WHERE seq=1"
echo 'export {}' >"$file"
LEASE_TARGET_SHA="$(commit_fixture "$file")"
sqlite3 "$LEASE_DB" "UPDATE train SET target_sha='$LEASE_TARGET_SHA' WHERE seq=3"
normal
echo 'PASS: same failing source prioritizes the real bundle check; changed, stale or absent hints leave normal scheduling'
