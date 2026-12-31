#!/usr/bin/env bash
# Real reconciliation, SQLite triggers and flock; no running deployment is addressed.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export OC_V5_LEASE_DB="$tmp/test.db" OC_V5_LEASE_LOCK="$tmp/db.lock"
export OC_V5_LEASE_LOG_DIR="$tmp" OC_V5_SELFHOST_DEPLOY_LOCK="$tmp/deploy.lock"
export OC_V5_SELFHOST_PREPARE_LOCK="$tmp/prepare.lock" OC_V5_LEASE_LIVE_LINK="$tmp/live"
export OC_V5_LEASE_SURVIVOR_STATE="$tmp/state" OC_V5_LEASE_SURVIVOR_COMMITTED="$tmp/committed"
export OC_V5_RELEASE_POLICY_CONTEXT="$tmp/unresolved" OC_V5_LEASE_REPO_ROOT="$tmp"
export OC_V5_AUTORECOVER_DIR="$tmp/auto" OC_V5_AUTORECOVER=on
export OC_V5_AUTORECOVER_SYSTEMCTL="$tmp/probe" INVOCATION_ID=fixture
source "$root/v5-lease-worker.sh"
lease_init_db
touch "$LEASE_DEPLOY_LOCK" "$OC_V5_SELFHOST_PREPARE_LOCK"
ar_alert() { echo "$*" >>"$tmp/alerts"; }
lease_deploy_process_running() { [[ -f "$tmp/active" ]]; }
lease_live_committed_sha() { printf '%s\n' "$fixture_live_sha"; }
lease_sha_contained() { [[ "$1" == "$2" ]]; }
cat >"$tmp/probe" <<'PROBE'
#!/usr/bin/env bash
set -eu
cd "${0%/*}"
echo probe >>calls
case "$(cat mode)" in
  busy) echo ActiveState=deactivating; echo LoadState=loaded ;;
  dead) echo ActiveState=inactive; echo LoadState=not-found ;;
  pending) echo ActiveState=inactive; echo LoadState=loaded; echo Job=100 ;;
  unknown) exit 1 ;;
esac
echo MainPID=0
PROBE
chmod +x "$tmp/probe"
id=tr-20261231T000000Z-000000000001
target="$(printf 'a%.0s' {1..40})"
fixture_live_sha="$(printf 'b%.0s' {1..40})"
stamp="$(worker_executor_identity "$$")"
[[ "$stamp" == "$$:$(cat /proc/sys/kernel/random/boot_id):"* ]]
q() { sqlite3 -bail "$LEASE_DB" "$1"; }
eq() { local got; got="$(q "$1")"; [[ "$got" == "$2" ]] || { echo "$1: got $got expected $2" >&2; exit 1; }; }
q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at)
   VALUES('ride','deploy:selfhost','ride','registered','fixture','3','now','now');
   INSERT INTO release_subscription_v1 VALUES('ride','3','fixture','test','verify');
   INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,evidence_json,created_at,updated_at)
   VALUES('$id','deploy:selfhost','$target','building','worker:42',$$,
   json_object('executorV1','$stamp','failureRidesV1',json_array('ride')),datetime('now','-3 hours'),datetime('now'));"
hold() {
  reconcile_trains
  eq "SELECT status FROM train" building
  kill -0 "$$"
}
hold
# Old stage with recent output must not trigger any alert or systemd check.
q "UPDATE train SET updated_at=datetime('now','-3 hours');"
touch "$tmp/$id.log"
hold
eq "SELECT count(*) FROM outbox" 0
q "UPDATE lease SET ticket_ref='OCV5-900' WHERE id='ride';"
touch -d '20 minutes ago' "$tmp/$id.log"
hold; hold
eq "SELECT count(*) FROM outbox WHERE kind='train_alert' AND target_kind='ticket' AND target='OCV5-900'" 1
eq "SELECT count(*) FROM release_notice_v1 WHERE phase='blocked'" 1
[[ "$(wc -l <"$tmp/alerts")" == 1 && ! -e "$tmp/calls" ]]
# Legacy identity, missing proc evidence and a changed claimant are not grounds for takeover.
q "UPDATE train SET evidence_json='{}';"
hold
q "UPDATE train SET evidence_json=json_object('executorV1','99:dead:123');"
hold
[[ ! -e "$tmp/calls" ]]
# The PID still exists but belongs to a different birth generation.
q "UPDATE train SET evidence_json=json_object('executorV1','${stamp%:*}:999999999999');"
for mode in busy pending unknown; do echo "$mode" >"$tmp/mode"; hold; done
echo dead >"$tmp/mode"
touch "$tmp/active"; hold; rm "$tmp/active"
for lock in "$LEASE_DEPLOY_LOCK" "$OC_V5_SELFHOST_PREPARE_LOCK"; do
  ( exec 9<"$lock"; flock -n 9; hold )
done
# Competing claim between snapshot and terminal write cannot be overwritten or emit a false event.
if finish_train "$id" failed stale '{}' building 1 "$target"; then exit 1; fi
eq "SELECT count(*) FROM event WHERE event='train-failed'" 0
reconcile_trains
eq "SELECT status FROM train" failed
eq "SELECT count(*) FROM event WHERE event='train-failed' AND actor LIKE 'worker:%'" 1
eq "SELECT status FROM lease" registered
kill -0 "$$"
# Real survivor acceptance is still required. A protected candidate never uses legacy inference.
fixture_live_sha="$target"
q "UPDATE train SET status='building',finished_at=NULL,evidence_json=json_set(evidence_json,'$.releasePolicy',json('{}'));"
hold
q "UPDATE train SET evidence_json=json_remove(evidence_json,'$.releasePolicy');"
reconcile_trains
eq "SELECT status FROM train" committed
# Planned unit with no recorded PID (worker crashed after spawn).
q "UPDATE train SET status='planned',finished_at=NULL,executor_pid=NULL,evidence_json=NULL;"
echo busy >"$tmp/mode"
reconcile_trains
eq "SELECT status FROM train" planned
echo dead >"$tmp/mode"
reconcile_trains
eq "SELECT status FROM train" failed
echo 'PASS: generation, lock and stale-progress guards'
