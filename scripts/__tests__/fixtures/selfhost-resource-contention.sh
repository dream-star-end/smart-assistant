#!/usr/bin/env bash
# Real flock, private SQLite and production prepare/EXIT handlers; no service or live tree.
set -euo pipefail
SCRIPT_DIR="$PWD/scripts"
sha="$(printf '%040d' 1)"
if [[ $# == 0 ]]; then
  t="$(mktemp -d)"
  trap 'rm -rf -- "$t"' EXIT
else
  t="$1"
fi
export OC_V5_LEASE_DB="$t/lease.db" OC_V5_RELEASE_POLICY_CONTEXT="$t/policy"
export OC_V5_SELFHOST_PREPARE_LOCK="$t/prepare.lock" OC_V5_SELFHOST_DEPLOY_LOCK="$t/deploy.lock"
export OC_V5_SELFHOST_PREPARED_ROOT="$t/prepared"
export OC_V5_LEASE_SURVIVOR_STATE="$t/survivor"
SURVIVOR_STATE="$t/survivor"
source "$SCRIPT_DIR/v5-lease-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-release-policy.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-prepare.sh"
MASTER_GATE_LOADAVG="$t/load" MASTER_GATE_TEST_LOCK_DIR="$t" MASTER_GATE_PROC_ROOT="$t/proc"
MASTER_GATE_IDLE_TIMEOUT_S=0
source "$SCRIPT_DIR/lib/master-release/01-staging-and-artifact.sh"
SELFHOST_DEPLOY_LOCK="$t/deploy.lock" SELFHOST_DEPLOY_LOCK_DIR="$t"
MASTER_RELEASES_ROOT="$t" OC_HOTCFG_RELEASES_ROOT="$t" OC_HOTCFG_PLATFORM_ROOT="$t"
df() { printf 'header\nfixture 0 0 18000000 0 /\n'; }
mlog() { :; }; tsum_note() { :; }; tsum_mark() { :; }; die() { exit 73; }
selfhost_lock_py() { :; }; selfhost_prepare_assert_tip() { :; }; prewarm_quiesce() { :; }
source_commit() { echo "$sha"; }
acquire_selfhost_deploy_lock() { exec 8<>"$SELFHOST_DEPLOY_LOCK"; flock -n 8; }
LEASE_TRAIN_ID=tr-20261231T120000Z-aaaaaaaaaaaa
LEASE_TARGET_SHA="$sha" LEASE_CAPACITY_OWNER=worker:99 OC_V5_LEASE_TRAIN_ID="$LEASE_TRAIN_ID"
if [[ $# == 2 ]]; then
  DRY=0 MODE=deploy PLATFORM_FROM_HEAD=1 LEASE_TRAIN_ACTIVE=1
  lease_sql "INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,created_at,updated_at,evidence_json)
   VALUES('$LEASE_TRAIN_ID','deploy:selfhost','$sha','building','worker:99',$$,'now','now','{}');"
  trap 'lease_train_on_exit "$?"' EXIT
  case "$2" in
    prepare-lock)
      # Shorten only this fixture's genuine kernel contention wait.
      flock() { [[ "$1" == -w && "$2" == 30 ]] || exit 99; shift 2; command flock -n "$@"; }
      selfhost_prepare_lock ;;
    flip-lock) selfhost_prepared_enter_flip "$sha" ;;
    *)
      selfhost_prepare_lock
      case "$2" in
        mutated) CUTOVER_MUTATED=1; echo 'phase=rolled-back' >"$SURVIVOR_STATE" ;;
        wrong-owner) LEASE_CAPACITY_OWNER=worker:98 ;;
        lost-lock) flock -u 9 ;;
        failed-build) die build ;;
        retry) master_gate_wait_host_idle retry.gate || die retry ;;
      esac
      master_gate_wait_host_idle admission "$sha" || die admission ;;
  esac
  exit 99
fi

lease_init_db
lease_sql "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
 VALUES('ride','deploy:selfhost','ride','registered','test','3','$sha','now','now');"
expect() {
  local want="$1" rc=0; shift
  "$@" || rc=$?
  [[ "$rc" == "$want" ]] || { echo "got $rc, want $want: $*" >&2; exit 1; }
}
attempt() {
  local event=train-failed
  if [[ "$1" == 75 ]]; then event=train-capacity-deferred; fi
  lease_sql 'DELETE FROM train; DELETE FROM event;'
  expect "$1" bash "$0" "$t" "$2"
  [[ "$(lease_sql "SELECT group_concat(event) FROM event WHERE subject_id='$LEASE_TRAIN_ID'")" == "$event" ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride'")" == registered ]]
  [[ "$(lease_sql "SELECT COUNT(*) FROM outbox")" == 0 ]]
}
mkdir -p "$MASTER_GATE_PROC_ROOT/123"
echo 1.00 >"$MASTER_GATE_LOADAVG"
printf 'bash\0-c\0npm run check:v5:incidents\0' >"$MASTER_GATE_PROC_ROOT/123/cmdline"
expect 0 selfhost_build_space "$sha"
printf 'npm run check:v5:incidents\0' >"$MASTER_GATE_PROC_ROOT/123/cmdline"
expect 76 selfhost_build_space "$sha"
attempt 75 npm-race
echo -n >"$MASTER_GATE_PROC_ROOT/123/cmdline"
echo 12.00 >"$MASTER_GATE_LOADAVG"
expect 80 selfhost_build_space "$sha"
attempt 75 load-race
for bad in mutated wrong-owner lost-lock failed-build retry; do attempt 73 "$bad"; done
echo unreadable >"$MASTER_GATE_LOADAVG"
expect 79 selfhost_build_space "$sha"
attempt 73 unverified
echo 1.00 >"$MASTER_GATE_LOADAVG"
exec 6<>"$SELFHOST_PREPARE_LOCK"
flock -n 6
expect 80 selfhost_build_space "$sha"
attempt 75 prepare-lock
attempt 75 flip-lock
flock -n "$SELFHOST_DEPLOY_LOCK" true
exec 6>&-
expect 0 selfhost_build_space "$sha"
echo 'resource contention: held before cold planning, owned race retained rides, actual failures stay fenced'
