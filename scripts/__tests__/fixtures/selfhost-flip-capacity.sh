#!/usr/bin/env bash
# Hermetic: execute the production admission, SQLite, dispatch and EXIT paths.
set -euo pipefail
SCRIPT_DIR="$PWD/scripts"
t="$(mktemp -d)"
trap 'rm -rf -- "$t"' EXIT
export OC_V5_LEASE_DB="$t/lease.db" OC_V5_RELEASE_POLICY_CONTEXT="$t/context"
export V5_REMOTE_RELAY_STATE_FILE="$t/state" V5_REMOTE_RELAY_ACTIVE_SOCK="$t/active"
export V5_REMOTE_RELAY_SOCK_PREFIX="$t/remote-relay" V5_DUAL_SLOT_RECOVERY_LOCK="$t/recovery"
source "$SCRIPT_DIR/v5-lease-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-prewarm.sh"
source <(awk '/^v5_selfhost_cursor_managed\(\)/ {p=1} p{print} /^}/{p=0}' "$SCRIPT_DIR/lib/v5-selfhost-train-guards.sh")
source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-release-policy.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
source <(awk '/^worker_capacity_hold\(\)|^worker_drain_unit\(\)|^worker_prepare_during_drain\(\)|^dispatch_train\(\)/ {p=1} p{print} /^}/{p=0}' "$SCRIPT_DIR/v5-lease-worker.sh")
MASTER_LIVE_LINK="$t/live"
LEASE_LIVE_LINK="$MASTER_LIVE_LINK"
mkdir -p "$MASTER_LIVE_LINK/deploy/v5-selfhost"
touch "$MASTER_LIVE_LINK/deploy/v5-selfhost/"{openclaude-v5-selfhost-egress@.service,openclaude-v5-selfhost-egress@.socket,"$V5_REMOTE_RELAY_SLOT_TPL"}
touch "$t"/remote-relay-{A,B}.sock
ln -s remote-relay-A.sock "$t/active"
echo '{"activeSlot":"A","instanceId":"original","migrated":true}' > "$t/state"
DRY=0
unset INVOCATION_ID
declare -A states=([egress@A.service]=active [egress@A.socket]=active [remote-relay@A.service]=active)
systemctl() {
  if [[ "$1 $2" == "is-active --quiet" && "$3" == oc-v5-drain-prepare-*.service ]]; then
    [[ -e "$t/prepare-running" ]]; return
  fi
  [[ "$1" == show ]] || { echo "mutation $*" >>"$t/bad"; return 1; }
  local key="${2#openclaude-v5-selfhost-}"
  printf 'LoadState=loaded\nActiveState=%s\nJob=%s\n' "${states[$key]:-inactive}" "${JOB:-}"
}
curl() { echo '{"ok":true,"slot":"A","listenMode":"sd_activation"}'; }
remote_relay_http() {
  [[ "$2" == GET && "$3" == /healthz ]] || { echo 'non-GET' >>"$t/bad"; return 1; }
  if [[ "$1" == "$t/active" ]]; then
    printf '200\n{"ok":true,"slot":"A","role":"remote-relay","accepting":true,"remoteRuntimeReady":true,"instanceId":"%s"}\n' "${INST:-original}"
  else
    printf '200\n{"ok":true,"slot":"%s","role":"remote-relay","accepting":false,"instanceId":"retiring","draining":%s}\n' "${OLD_SLOT:-B}" "${DRAIN:-true}"
  fi
}
expect() {
  local rc=0 want="$1"; shift
  "$@" || rc=$?
  if [[ "$rc" != "$want" ]]; then echo "expected $want, got $rc: $*" >&2; exit 1; fi
}
# Exercise the real tiered-idle query construction and inspect the same 10-field
# record as cutover. Only the PostgreSQL transport is replaced in this fixture.
psql_as_postgres() {
  local sql="${!#}"
  [[ "$*" == *"dbname=openclaude_v5_selfhost connect_timeout=5"* &&
     "$sql" == *'BEGIN READ ONLY;'* && "$sql" == *"SET LOCAL statement_timeout = '5s'"* ]] || return 1
  if [[ "$sql" == *"to_regclass('public.remote_agent_bindings')"* ]]; then
    echo 'true|true|true|true|true|true|true|true|true|true'
    return 0
  fi
  [[ "$sql" == *'FROM request_finalize_journal j'* && "$sql" == *'j.is_v4_surv IS NOT TRUE'* ]] || return 1
  case "${JOURNAL:-0}" in
    error) return 1 ;;
    invalid) echo '0|2|2|0|0'; return 0 ;;
    *) echo "0|2|2|${BIND-0}|${JOURNAL:-0}|abc,def|1|1|def|0|" ;;
  esac
}
expect 0 selfhost_flip_capacity
JOB=stopping expect 79 selfhost_flip_capacity
rm "$MASTER_LIVE_LINK/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL"
expect 79 selfhost_flip_capacity
touch "$MASTER_LIVE_LINK/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL"
states[egress@B.service]=deactivating
expect 75 selfhost_flip_capacity
states[remote-relay@B.service]=active
DRAIN=false expect 79 selfhost_flip_capacity
OLD_SLOT=A expect 79 selfhost_flip_capacity
states[egress@B.service]=active
states[egress@B.socket]=active
expect 79 selfhost_flip_capacity
states[egress@B.service]=inactive
states[egress@B.socket]=inactive
states[remote-relay@B.service]=deactivating
expect 75 selfhost_flip_capacity
states[remote-relay@B.service]=active
expect 75 selfhost_flip_capacity
INST=other expect 79 selfhost_flip_capacity
mv "$t/state" "$t/saved"
expect 79 selfhost_flip_capacity
mv "$t/saved" "$t/state"
ln -sfn remote-relay-B.sock "$t/active"
expect 79 selfhost_flip_capacity
ln -sfn remote-relay-A.sock "$t/active"
touch "$t/recovery"
expect 79 selfhost_flip_capacity
rm "$t/recovery"
echo 'capacity distinctions ok'

lease_init_db
sha="$(printf 'a%.0s' {1..40})"
LEASE_TRAIN_ID=tr-20261213T121212Z-aaaaaaaaaaaa
LEASE_TARGET_SHA="$sha"
LEASE_CAPACITY_OWNER=worker:99
lease_sql "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
 VALUES('ride','deploy:selfhost','ride','registered','test','3','$sha','now','now');
 INSERT INTO release_subscription_v1 VALUES('ride','3','session','project','verify');"
RESOURCE=deploy:selfhost
LEASE_DEPLOY_LOCK="$t/lock"
SELFHOST_DEPLOY_LOCK="$t/lock"
LEASE_REPO_ROOT="$t/repo"
DEPLOY_BIN="$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh"
WORKER_LOG_DIR="$t/log"
wlog() { echo "$*" >> "$t/events"; }
lease_release_policy_held() { return 1; }
lease_deploy_process_running() { return 1; }
lease_in_cutover_grace() { return 1; }
lease_expire_stale_pending_alerts() { :; }
lease_remote_tip() { echo "${test_tip:-$sha}"; }
lease_sha_contained() { return 0; }
git() { :; }
prewarm_quiesce() { echo entered >>"$t/prewarm"; return 1; }
MASTER_GATE_TEST_LOCK_DIR="$t/mutex"
mkdir "$MASTER_GATE_TEST_LOCK_DIR"
MASTER_GATE_PROC_ROOT="$t/fixture-proc"
MASTER_GATE_LOADAVG="$t/fixture-load"
OC_V5_SELFHOST_PREPARE_LOCK="$t/prepare.lock"
mkdir "$MASTER_GATE_PROC_ROOT"
echo '1.00 0 0 1/1 1' >"$MASTER_GATE_LOADAVG"
export OC_HOST_GATE_SLOTS_DIR="$t/slots"
mkdir -m 700 "$OC_HOST_GATE_SLOTS_DIR"
: > "$OC_HOST_GATE_SLOTS_DIR/joint.admission"
MASTER_RELEASES_ROOT="$t/master"
OC_HOTCFG_RELEASES_ROOT="$t/runtime"
OC_V5_SELFHOST_PREPARED_ROOT="$t/receipts"
mkdir "$MASTER_RELEASES_ROOT" "$OC_HOTCFG_RELEASES_ROOT" "$OC_V5_SELFHOST_PREPARED_ROOT"
free_kb=7835112
df() {
  echo called >>"$t/df-called"
  printf 'header\nfixture 0 0 %s 0 /\n' "$free_kb"
}
# 1891: a real already-admitted npm parent invokes test-mutex only AFTER
# dispatch. Use a private ledger, release locks, process group and npm root.
batch_case() (
  states[remote-relay@B.service]=inactive
  free_kb=8388608
  : > "$t/lock"
  export OC_HOST_LEASE_DB_PATH="$OC_V5_LEASE_DB"
  export OC_HOST_WAIT_TIMEOUT_SEC=2 OC_HOST_RELEASE_GRACE_SEC=0
  export OC_HOST_DEPLOY_LOCK_PATH="$t/lock" OC_V5_SELFHOST_DEPLOY_LOCK="$t/lock"
  export OC_HOST_SYSTEMD_RUN_BIN=none OC_HOST_SYSTEMCTL_BIN=none OC_TEST_MUTEX_LOCK_DIR="$t/mutex"
  export OC_HOST_MEMINFO_FILE="$t/meminfo" OC_HOST_OOM_SCORE_ADJ_FILE="$t/oom"
  export npm_config_cache="$t/cache" npm_config_offline=true npm_config_update_notifier=false
  export BATCH="$t/npm" MUTEX="$SCRIPT_DIR/test-mutex.sh"
  mkdir "$BATCH" "$t/pressure"
  echo 'full avg10=0.00 avg60=0.00 avg300=0.00 total=1' >"$t/pressure/io"
  cp "$t/pressure/io" "$t/pressure/memory"
  printf 'MemAvailable: 20000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n' >"$t/meminfo"
  printf '%s\n' '{"name":"nested-test","scripts":{"check:v5:incidents":"bash batch.sh"}}' >"$BATCH/package.json"
  cat >"$BATCH/batch.sh" <<'EOF'
set -eu
echo parent >>"$BATCH/log"
for i in {1..400}; do
  if [[ -e "$BATCH/go" ]]; then
    exec bash "$MUTEX" gateway 'echo child >>"$BATCH/log"'
  fi
  sleep 0.05
done
exit 42
EOF
  (cd "$BATCH"; unset OC_HOST_GATE_ACTIVE; export SSH_ORIGINAL_COMMAND='npm run check:v5:incidents'
   exec bash "$SCRIPT_DIR/host/oc-host-cmd-gate.sh") >"$t/gate-log" 2>&1 &
  check=$!
  trap 'touch "$BATCH/go"; wait "$check" 2>/dev/null || true' EXIT
  for i in {1..300}; do [[ -s "$BATCH/log" ]] && break; kill -0 "$check" || break; sleep 0.05; done
  [[ -s "$BATCH/log" ]] || { cat "$t/gate-log"; exit 1; }
  grep -qx 'cmd_kind=npm:run:check:v5:incidents' "$OC_HOST_GATE_SLOTS_DIR/heavy-1.meta"
  expect 75 flock -n -E 75 "$OC_HOST_GATE_SLOTS_DIR/heavy-1.lock" true
  [[ ! -e "$MASTER_GATE_TEST_LOCK_DIR/oc-test-gateway.lock" ]]
  # Use the actual planned transaction and stop before spawning any
  # executor. A planned train fences the late child just as building does.
  DRY=0
  ACTOR=worker:99
  git() { if [[ "$*" == *" rev-parse HEAD" ]]; then echo "$sha"; fi; }
  dispatch_train
  dispatch_train
  DRY=1
  prewarm_quiesce() { echo once >>"$t/prewarm"; }
  flock -xn "$LEASE_DEPLOY_LOCK" true
  touch "$BATCH/go"
  wait "$check" || { cat "$t/gate-log" "$t/events"; exit 1; }
  trap - EXIT
  [[ "$(cat "$BATCH/log")" == $'parent\nchild' ]]
  [[ ! -e "$t/prewarm" && "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='test-batch';")" == 1 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  [[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
  # Before the next worker tick, the previous slot is gone but a new
  # batch must still yield (without taking deploy.lock).
  (
    cd "$BATCH"
    unset OC_HOST_GATE_ACTIVE
    export SSH_ORIGINAL_COMMAND='npm run check:v5:incidents' OC_HOST_WAIT_TIMEOUT_SEC=0
    expect 75 bash "$SCRIPT_DIR/host/oc-host-cmd-gate.sh" 2>"$t/between"
    grep -q 'reason=plan_turn' "$t/between"
    [[ "$(cat "$BATCH/log")" == $'parent\nchild' ]]
  )
  # Reverse order: the planner gets deploy.lock, releases joint immediately,
  # and the real gate refuses a fresh batch BEFORE starting npm.
  (
    exec 8>"$LEASE_DEPLOY_LOCK"
    selfhost_try_planning_lock
    flock -xn "$OC_HOST_GATE_SLOTS_DIR/joint.admission" true
    expect 75 flock -n -E 75 "$LEASE_DEPLOY_LOCK" true
    cd "$BATCH"
    unset OC_HOST_GATE_ACTIVE
    export SSH_ORIGINAL_COMMAND='npm run check:v5:incidents' OC_HOST_WAIT_TIMEOUT_SEC=0
    expect 75 bash "$SCRIPT_DIR/host/oc-host-cmd-gate.sh" 8>&- 2>"$t/blocked"
    grep -q 'reason=deploy_lock' "$t/blocked"
    [[ "$(cat "$BATCH/log")" == $'parent\nchild' ]]
    ! compgen -G "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.*" >/dev/null || exit 1
  )
  (
    # Startup gap, ambiguous state, a different pool above its configured
    # limit, and unrelated work. No fake command string can grant a bypass.
    exec 8>"$LEASE_DEPLOY_LOCK" 5>"$OC_HOST_GATE_SLOTS_DIR/medium-9.lock"
    flock -xn 5
    meta="$OC_HOST_GATE_SLOTS_DIR/medium-9.meta"
    expect 79 selfhost_try_planning_lock
    ln -s "$t/lock" "$meta"
    expect 79 selfhost_try_planning_lock
    rm "$meta"
    printf 'cmd_kind=npm:run:test:web-react\n' >"$meta"
    expect 76 selfhost_try_planning_lock
    flock -xn "$LEASE_DEPLOY_LOCK" true
    printf 'cmd_kind=tsc\n' >"$meta"
    exec 4<"$OC_HOST_GATE_SLOTS_DIR/joint.admission"
    flock -xn 4
    expect 79 selfhost_try_planning_lock
    exec 4<&-
    selfhost_try_planning_lock
    expect 75 flock -n -E 75 "$LEASE_DEPLOY_LOCK" true
  )
  # An unlocked leftover is not a reservation; the same queued ride
  # reaches the prewarm boundary once and only once after release.
  printf 'cmd_kind=npm:run:check:v5:incidents\n' >"$OC_HOST_GATE_SLOTS_DIR/heavy-1.meta"
  dispatch_train
  dispatch_train
  [[ "$(cat "$t/prewarm")" == once ]]
  [[ "$(lease_sql 'SELECT status FROM train;')" == planned ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-planned';")" == 1 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  echo '1891: SSH batch ran parent and child once; same ride resumed once'
)
# 1895: exercise the pre-plan transaction with real slot ownership and
# an opaque command label. Never execute a real deployment on regression.
budget_case() (
  states[remote-relay@B.service]=inactive
  free_kb=8388608
  : > "$t/lock"
  local slots="$OC_HOST_GATE_SLOTS_DIR" gate="$SCRIPT_DIR/host/oc-host-cmd-gate.sh"
  local turn="$slots/plan.turn" seq now
  export OC_HOST_LEASE_DB_PATH="$OC_V5_LEASE_DB" OC_HOST_WAIT_TIMEOUT_SEC=0
  export OC_HOST_DEPLOY_LOCK_PATH="$t/lock" OC_HOST_MEMINFO_FILE="$t/meminfo"
  export OC_HOST_SYSTEMD_RUN_BIN=none OC_HOST_SYSTEMCTL_BIN=none OC_HOST_OOM_SCORE_ADJ_FILE="$t/oom"
  export TEST_ROOT="$t" OC_HOST_HEAVY_SLOTS=3 OC_HOST_MEDIUM_SLOTS=2
  unset OC_HOST_GATE_ACTIVE
  printf 'MemAvailable: 20000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n' >"$t/meminfo"
  mkdir "$t/pressure"
  echo 'full avg10=0.00 avg60=0.00 avg300=0.00 total=1' >"$t/pressure/memory"
  cp "$t/pressure/memory" "$t/pressure/io"
  seq="$(lease_sql "SELECT seq FROM lease WHERE id='ride';")"
  run_job() {
    local rc=0
    OC_HOST_CLASS="$1" SSH_ORIGINAL_COMMAND='echo admitted >>"$TEST_ROOT/ran"' \
      bash "$gate" 4>&- 5>&- 6>&- 8>&- 2>"$t/error" || rc=$?
    [[ "$rc" == "$2" ]] || { cat "$t/error"; echo "got $rc, expected $2"; exit 1; }
    if [[ "$rc" != 0 ]]; then grep -q "reason=$3" "$t/error"; fi
  }
  # A registered ride alone, before policy checks, is not a reservation.
  run_job heavy 0
  exec 5>"$slots/heavy-9.lock"
  flock -xn 5
  echo 'cmd_kind=opaque' >"$slots/heavy-9.meta"
  dispatch_train
  dispatch_train
  [[ ! -e "$t/prewarm" ]] || { echo "BUG: worker entered prewarm with an active heavy"; exit 1; }
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='host-budget';")" == 1 ]]
  [[ "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
  flock -xn "$LEASE_DEPLOY_LOCK" true
  flock -xn "$slots/joint.admission" true
  exec 5>&-
  # No heavy left. Only a recent pre-plan observation can close this gap.
  run_job heavy 75 plan_turn
  run_job medium 0
  run_job light 0
  # Only verified reservation time may extend the ordinary deadline.
  OC_HOST_WAIT_TIMEOUT_SEC=1 OC_HOST_RELEASE_GRACE_SEC=1 OC_HOST_POLL_INTERVAL_SEC=0.05 run_job heavy 75 plan_turn
  grep -q 'timeout=absolute release_ms=1000' "$t/error"
  [[ "$(wc -l < "$t/ran")" == 3 ]]
  # OCV5-1541: a real budget hold, then drain after obtaining deploy.lock,
  # must not give a new heavy command the next planner's place.
  (
    local before stamp SLOTS_DIR LEASE_DB_PATH
    lease_sql ".backup '$t/turn-drain.db'"
    LEASE_DB="$t/turn-drain.db"
    export OC_HOST_LEASE_DB_PATH="$LEASE_DB" OC_HOST_GATE_SLOTS_DIR="$t/drain-slots"
    mkdir -m 700 "$OC_HOST_GATE_SLOTS_DIR"
    : >"$OC_HOST_GATE_SLOTS_DIR/joint.admission"
    before="$(<"$turn")"
    turn="$OC_HOST_GATE_SLOTS_DIR/plan.turn"
    states[remote-relay@B.service]=active
    prewarm_quiesce() { touch "$t/probe-passed"; return 1; }
    dispatch_train
    [[ ! -e "$turn" ]]  # a drain cannot create a reservation of its own
    printf '%s\n' "$before" >"$turn"
    dispatch_train
    [[ "$(<"$turn")" == "$before" && ! -e "$t/probe-passed" ]]
    flock -xn "$LEASE_DEPLOY_LOCK" true
    flock -xn "$OC_HOST_GATE_SLOTS_DIR/joint.admission" true
    run_job heavy 75 plan_turn
    SLOTS_DIR="$OC_HOST_GATE_SLOTS_DIR"
    LEASE_DB_PATH="$LEASE_DB"
    # Replay boundary timestamps on the same locked path. dispatch_train
    # sources the module afresh each tick, restoring the real boot clock.
    exec 8>"$LEASE_DEPLOY_LOCK"
    flock -xn 8
    selfhost_turn_clock() { echo "$stamp"; }
    _now_ms() { echo "$((stamp * 1000))"; }
    source <(awk '/^_plan_turn\(\)/ {p=1} p{print} /^}/{p=0}' "$gate")
    before="$seq 1000 1000"
    printf '%s\n' "$before" >"$turn"
    stamp=1032; selfhost_try_planning_lock "$seq"
    # Real handoff gaps: refills at +33..63s, next probes at +66..76s.
    for stamp in 1033 1035 1037 1051 1054 1063 1066 1067 1070 1074; do
      expect 0 _plan_turn
    done
    stamp=1074; selfhost_try_planning_lock "$seq"
    [[ "$(<"$turn")" == "$before" ]]
    stamp=1075; expect 1 _plan_turn
    stamp=1076; selfhost_try_planning_lock "$seq"; expect 1 _plan_turn
    # Keep the original hard stop and development cooldown through a drain.
    printf '%s 1000 3090\nheavy-drain-v1\n' "$seq" >"$turn"
    stamp=3099; selfhost_try_planning_lock "$seq"; expect 0 _plan_turn
    stamp=3100; selfhost_try_planning_lock "$seq"; expect 1 _plan_turn
    stamp=3189; selfhost_offer_turn "$SLOTS_DIR" "$seq" 1; expect 1 _plan_turn
    stamp=3190; selfhost_offer_turn "$SLOTS_DIR" "$seq" 1; expect 0 _plan_turn
    # A mismatched or cancelled ride must not keep an active hint.
    printf '%s 3190 3190\n' "$((seq+1))" >"$turn"
    expect 1 _plan_turn
    selfhost_offer_turn "$SLOTS_DIR" "$seq" 1
    lease_sql "UPDATE lease SET status='cancelled' WHERE id='ride';"
    expect 1 _plan_turn
    lease_sql "UPDATE lease SET status='registered' WHERE id='ride';"
    selfhost_offer_turn "$SLOTS_DIR" "$seq" 1
    exec 8>&-
    before="$(<"$turn")"
    JOB=stopping dispatch_train
    [[ "$(<"$turn")" == "$before" && ! -e "$t/probe-passed" ]]
    states[remote-relay@B.service]=inactive
    dispatch_train
    [[ "$(<"$turn")" == "$before" && -e "$t/probe-passed" ]]
    echo '1541: drain preserves only the original turn; no extension or fresh grant'
  )
  lease_sql "UPDATE lease SET status='cancelled' WHERE id='ride';"
  run_job heavy 0
  lease_sql "UPDATE lease SET status='registered' WHERE id='ride';"
  read -r _ now _ <"$turn"
  printf '%s %s %s\n' "$((seq+1))" "$now" "$now" >"$turn"
  run_job heavy 0
  printf '%s %s %s\n' "$seq" "$now" "$((now+1000))" >"$turn"
  run_job heavy 0
  printf '0 ; touch %s/unsafe\n' "$t" >"$turn"
  run_job heavy 0
  [[ ! -e "$t/unsafe" ]]
  # OCV5-1493: replay a 30+ minute holder without sleeping or assuming
  # the CI machine has 35 minutes of uptime. Exercise the real worker
  # selector + installed-gate function, pinned ride and kernel flocks.
  (
    local stamp=1000 SLOTS_DIR="$slots" LEASE_DB_PATH="$OC_V5_LEASE_DB" before
    selfhost_turn_clock() { echo "$stamp"; }
    _now_ms() { echo "$((stamp * 1000))"; }
    source <(awk '/^_plan_turn\(\)/ {p=1} p{print} /^}/{p=0}' "$gate")
    exec 8>"$LEASE_DEPLOY_LOCK" 5>"$slots/heavy-9.lock"
    flock -xn 5
    rm "$turn"
    expect 80 selfhost_try_planning_lock "$seq"
    stamp=1880
    expect 80 selfhost_try_planning_lock "$seq"
    [[ "$(<"$turn")" == "$seq 1000 1880"$'\nheavy-drain-v1' ]]
    # A v1, malformed, unrelated, or cancelled marker does not extend.
    stamp=1900
    before="$(<"$turn")"
    printf '%s 1000 1880\n' "$seq" >"$turn"
    expect 1 _plan_turn
    echo unknown >>"$turn"
    expect 1 _plan_turn
    printf '%s\n' "$before" >"$turn"
    lease_sql "UPDATE lease SET status='cancelled' WHERE id='ride';"
    expect 1 _plan_turn
    lease_sql "UPDATE lease SET status='registered' WHERE id='ride';"
    for ((stamp=1900; stamp<=2860; stamp+=60)); do
      expect 0 _plan_turn
      expect 80 selfhost_try_planning_lock "$seq"
    done
    # No new builds can sneak into the released slot before the next tick.
    exec 5>&-
    stamp=2890
    expect 0 _plan_turn
    selfhost_try_planning_lock "$seq"
    # OCV5-1408: planning lock no longer clears plan.turn prematurely;
    # plan.turn stays until INSERT INTO train commits and clears it.
    [[ -f "$turn" ]]
    expect 75 flock -n -E 75 "$LEASE_DEPLOY_LOCK" true
    selfhost_clear_plan_turn "$slots"
    [[ ! -e "$turn" ]]
    expect 1 _plan_turn

    # A non-heavy holder cannot refresh the tail. A stale heartbeat ends
    # the episode; even a different ride cannot skip the 90s fair window.
    printf '%s 1000 1900\nheavy-drain-v1\n' "$seq" >"$turn"
    stamp=1960; selfhost_offer_turn "$slots" "$seq" 0
    stamp=1974; expect 0 _plan_turn
    stamp=1975; expect 1 _plan_turn
    stamp=2064; selfhost_offer_turn "$slots" "$((seq+1))" 1
    [[ "$(<"$turn")" == "$seq 1000 1900"$'\nheavy-drain-v1' ]]
    stamp=2065; selfhost_offer_turn "$slots" "$seq" 1
    [[ "$(<"$turn")" == "$seq 2065 2065" ]]

    # A stuck heavy cannot slide the cap even with valid heartbeats.
    for ((stamp=2935; stamp<4165; stamp+=60)); do
      selfhost_offer_turn "$slots" "$seq" 1
      expect 0 _plan_turn
    done
    stamp=4164; expect 0 _plan_turn
    stamp=4165; expect 1 _plan_turn
    before="$(<"$turn")"
    stamp=4254; selfhost_offer_turn "$slots" "$((seq+1))" 1
    [[ "$(<"$turn")" == "$before" ]]
    stamp=4255; selfhost_offer_turn "$slots" "$seq" 1
    [[ "$(<"$turn")" == "$seq 4255 4255" ]]
    rm "$turn"
    echo '1493: heavy drain, release-edge handoff, expiry and two fair windows verified'
  )
  # Orphaned metadata without a live process is not a holder. With a
  # verified live start tick the same detached slot must count again.
  local stat ticks
  read -r stat <"/proc/$$/stat"
  read -ra ticks <<<"${stat##*) }"
  printf 'cmd_kind=opaque\nchild_pid=%s\nchild_start_ticks=%s\n' "$$" "${ticks[19]}" >"$slots/heavy-9.meta"
  dispatch_train
  [[ ! -e "$t/prewarm" ]]
  OC_HOST_HEAVY_SLOTS=1 run_job heavy 75 slot_busy
  grep -q 'release_ms=0' "$t/error"
  run_job heavy 75 plan_turn
  echo 'child_start_ticks=1' >>"$slots/heavy-9.meta"
  # Two normal jobs cannot join a train; one can only fit at low pressure.
  exec 4>"$slots/medium-7.lock" 5>"$slots/medium-8.lock"
  flock -xn 4; flock -xn 5
  echo cmd_kind=opaque >"$slots/medium-7.meta"
  echo cmd_kind=opaque >"$slots/medium-8.meta"
  dispatch_train
  [[ ! -e "$t/prewarm" ]]
  exec 5>&-
  echo 'full avg10=7.72 avg60=0.00 avg300=0.00 total=1' >"$t/pressure/io"
  dispatch_train 2>"$t/diag-rc80"
  [[ ! -e "$t/prewarm" ]]
  grep -qE 'hold rc=80 heavy=0 medium=1 batch=0 residual_ok=0' "$t/diag-rc80"
  # OCV5-1408: gate also denies new residual medium under high IO PSI during plan.turn
  exec 4>&-
  run_job medium 75 plan_turn
  exec 4>"$slots/medium-7.lock"
  flock -xn 4
  cp "$t/pressure/memory" "$t/pressure/io"
  # OCV5-1408: early retreats (confirm-coordinator / capacity_rc=75 / prewarm_quiesce)
  # must preserve plan.turn; only train commit (or empty ride queue) clears it.
  (
    exec 4>&-
    lease_sql ".backup '$t/plan-turn.db'"
    LEASE_DB="$t/plan-turn.db"
    [[ -f "$turn" ]]
    DRY=0
    ACTOR=worker:99
    git() { if [[ "$*" == *" rev-parse HEAD" ]]; then echo "$sha"; fi; }
    # 1) capacity_rc=75 (draining) preserves plan.turn
    states[remote-relay@B.service]=active
    dispatch_train
    [[ -f "$turn" ]]
    states[remote-relay@B.service]=inactive
    # 2) prewarm_quiesce failure preserves plan.turn
    prewarm_quiesce() { return 1; }
    dispatch_train
    [[ -f "$turn" ]]
    # 3) confirm-coordinator failure preserves plan.turn
    mkdir -p "$MASTER_LIVE_LINK/scripts/lib"
    cat >"$MASTER_LIVE_LINK/scripts/lib/v5-selfhost-coordinator.py" <<'PY'
import sys
sys.exit(1)
PY
    prewarm_quiesce() { echo bad >>"$t/prewarm"; }
    OC_V5_COORDINATOR_TARGET="$sha" OC_V5_COORDINATOR_LIVE="$MASTER_LIVE_LINK" OC_V5_COORDINATOR_SHA="$sha" \
      dispatch_train
    [[ -f "$turn" && ! -e "$t/prewarm" ]]
    # 4) INSERT INTO train commit clears plan.turn (stop before spawning real deploy via defer)
    worker_planned_fast_forward_green_tip() { PLANNED_FF_OUTCOME=defer; return 10; }
    prewarm_quiesce() { return 0; }
    dispatch_train
    [[ ! -e "$turn" ]]
    lease_sql "DELETE FROM train;"
    # 5) Empty ride queue cleans up stale plan.turn
    printf '%s %s %s\n' "$seq" "$now" "$now" >"$turn"
    lease_sql "UPDATE lease SET status='satisfied' WHERE id='ride';"
    dispatch_train
    [[ ! -e "$turn" ]]
    # Restore turn for the remaining fixture assertions below
    printf '%s %s %s\n' "$seq" "$now" "$now" >"$turn"
  )
  # One residual medium job, take the original ride through real planning.
  DRY=1
  ACTOR=worker:99
  git() { if [[ "$*" == *" rev-parse HEAD" ]]; then echo "$sha"; fi; }
  prewarm_quiesce() { echo once >>"$t/prewarm"; }
  dispatch_train
  dispatch_train
  [[ "$(cat "$t/prewarm")" == once ]]
  [[ "$(lease_sql 'SELECT status FROM train;')" == planned ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-planned';")" == 1 ]]
  run_job heavy 75 train_active
  # Worker clock replay does not require a host with 15 min of uptime.
  # The caller can refresh the heartbeat, not reset the start by adding rides.
  local stamp=1000
  selfhost_turn_clock() { echo "$stamp"; }
  rm "$turn"
  selfhost_offer_turn "$slots" 1
  stamp=1899; selfhost_offer_turn "$slots" 2
  [[ "$(<"$turn")" == '2 1000 1899' ]]
  stamp=1900; selfhost_offer_turn "$slots" 3
  stamp=1989; selfhost_offer_turn "$slots" 4
  [[ "$(<"$turn")" == '2 1000 1899' ]]
  stamp=1990; selfhost_offer_turn "$slots" 5
  [[ "$(<"$turn")" == '5 1990 1990' ]]
  echo '1895: active budget held, release turn and residual capacity verified'
)
if [[ "${1:-}" == --budget ]]; then
  budget_case
  exit 0
fi
if [[ "${1:-}" == --batch ]]; then
  batch_case
  exit 0
fi
init_cutover_fixture() {
  # Exercise the real cutover prefix. Redirect the log directory, never touch host units.
  source <(awk -v dir="$t" '/^cmd_cutover\(\)/ {p=1} p{gsub("/opt/openclaude/tmp",dir);print} /^}/{p=0}' "$SCRIPT_DIR/deploy-v5-selfhost.sh")
  cutover_clog() { :; }
  cutover_expected_source_commit() { echo "$sha"; }
  assert_master_release_static_gate() { echo sealed >>"$t/gates"; }
  assert_master_release_tsx_selfcheck() { :; }
  model_policy_require_forward_release() { :; }
  ensure_selfhost_env_keys() { echo mutated >>"$t/bad"; exit 44; }
  DEPLOY_BUILT_RELEASE="$t/candidate"
  SELFHOST_SPLIT_PREPARED=1
  LEASE_TRAIN_ACTIVE=1
  states[remote-relay@B.service]=active
  exec 8>"$SELFHOST_DEPLOY_LOCK"
  flock -n 8
  lease_sql "INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,created_at,updated_at)
   VALUES('$LEASE_TRAIN_ID','deploy:selfhost','$sha','building','worker:99',$$,'now','now');"
  # These notices are observational: exact frozen members, never a future
  # registration for the same commit or a different owner. No callback write.
  lease_sql "UPDATE train SET evidence_json=json_object('failureRidesV1',json_array('ride'))
    WHERE id='$LEASE_TRAIN_ID';"
}

# Keep each matrix independently bounded by its original 30s deadline.
if [[ "${1:-}" == --master ]]; then
  # The real ownership check inspects /proc/$$/fd/8, not a subshell.
  source "$SCRIPT_DIR/__tests__/fixtures/selfhost-master-inflight.sh"
  exit 0
elif [[ -z "${1:-}" ]]; then
  bash "$0" --master
fi
bash "$SCRIPT_DIR/__tests__/fixtures/selfhost-prepare-controller.sh"
dispatch_train
dispatch_train
[[ ! -e "$t/prewarm" && "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='draining';")" == 1 ]]
[[ "$(lease_sql "SELECT count(*) FROM release_notice_v1 WHERE phase='blocked:draining';")" == 1 ]]
[[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
[[ ! -e "$t/df-called" ]]
# A long, proved drain can do P4 build work, never a deploy. Only the
# transient service boundary is substituted; exercise real dispatch+SQL.
overlap_case() (
  lease_sql ".backup '$t/drain.db'"
  LEASE_DB="$t/drain.db"
  INVOCATION_ID=fixture
  LEASE_BRANCH=feat/v5-aurora-rewrite
  OC_V5_PREWARM_PRESSURE_DIR="$t/psi"
  mkdir "$t/psi"
  echo 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0' >"$t/psi/io"
  cp "$t/psi/io" "$t/psi/memory"
  systemd-run() {
    [[ ! -e "/proc/$BASHPID/fd/8" ]] || exit 31
    flock -xn "$LEASE_DEPLOY_LOCK" true || exit 32
    printf '%s\n' "$*" >>"$prepare_calls"
  }
  git() { [[ "$*" != *" diff --quiet "* || "${DRIFT:-0}" == 0 ]]; }
  free_kb=12000000
  prepare_calls="$t/prepare-calls"
  # OCV5-1555: strict PG holds may overlap only a pinned P4 build. Keep
  # separate ledgers so neither the old drain nor the other reason qualifies.
  for hold_rc in 81 82; do (
    lease_sql ".backup '$t/strict-$hold_rc.db'"
    LEASE_DB="$t/strict-$hold_rc.db"
    prepare_calls="$t/prepare-$hold_rc"
    states[remote-relay@B.service]=inactive
    JOURNAL=$((hold_rc == 81)); BIND=$((hold_rc == 82))
    reason=strict-binding
    if [[ "$hold_rc" == 81 ]]; then reason=strict-journal; fi
    lease_sql "INSERT INTO event(subject_id,event,actor,detail,created_at)
      VALUES('other','capacity-held','worker:1','$reason',datetime('now','-31 seconds'));"
    dispatch_train
    [[ ! -f "$prepare_calls" ]]
    age_strict_hold() {
      lease_sql "UPDATE event SET created_at=datetime('now','-31 seconds')
        WHERE subject_id='ride' AND event='capacity-held' AND detail='$reason';"
    }
    age_strict_hold
    worker_capacity_hold 79
    dispatch_train
    [[ ! -f "$prepare_calls" ]]
    age_strict_hold
    # Recheck under deploy.lock: cleared, unreadable, opposite strict reason,
    # or a non-eligible hold must not use the sole prepare opportunity.
    JOURNAL=0 BIND=0 worker_prepare_during_drain "$sha" full "$hold_rc"
    JOURNAL=error worker_prepare_during_drain "$sha" full "$hold_rc"
    JOURNAL="$BIND" BIND="$((hold_rc == 81))" worker_prepare_during_drain "$sha" full "$hold_rc"
    worker_prepare_during_drain "$sha" full 79
    touch "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.1"
    dispatch_train
    rm "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.1"
    [[ ! -f "$prepare_calls" && "$(lease_sql "SELECT count(*) FROM event WHERE event='drain-prepare';")" == 0 ]]
    # A different registered ride cannot inherit the original observation
    # if the observing ride leaves between the capacity probe and claim.
    (
      lease_sql ".backup '$t/race-$hold_rc.db'"
      LEASE_DB="$t/race-$hold_rc.db"
      prewarm_host_idle() {
        lease_sql "UPDATE lease SET status='satisfied' WHERE id='ride';
          INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
          VALUES('new','deploy:selfhost','ride','registered','test','3','$sha','now','now');"
      }
      worker_prepare_during_drain "$sha" full "$hold_rc"
      [[ "$(lease_sql "SELECT status FROM lease WHERE id='new';")" == registered ]]
      [[ ! -f "$prepare_calls" && "$(lease_sql "SELECT count(*) FROM event WHERE event='drain-prepare';")" == 0 ]]
    )
    dispatch_train
    dispatch_train
    [[ "$(wc -l <"$prepare_calls")" == 1 ]]
    grep -qF -- " $DEPLOY_BIN --prepare --target-sha=$sha --lane=full" "$prepare_calls"
    [[ "$(<"$prepare_calls")" != *" --deploy"* && ! -e "$t/prewarm" && ! -e "$t/bad" ]]
    [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='drain-prepare' AND subject_id='$sha';")" == 1 ]]
    [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
    [[ "$(lease_sql 'SELECT count(*) FROM train;')" == 0 && "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
    echo "capacity overlap: $reason independently verified, prepare once without consuming ride"
  ); done
  dispatch_train
  [[ ! -f "$t/prepare-calls" ]]
  lease_sql "UPDATE event SET created_at='2020-01-01T00:00:00Z' WHERE event='capacity-held';"
  free_kb=7835112 worker_prepare_during_drain "$sha" full
  DRIFT=1 worker_prepare_during_drain "$sha" full
  DRY=1 worker_prepare_during_drain "$sha" full
  touch "$t/recovery"
  dispatch_train
  rm "$t/recovery"
  touch "$OC_V5_SELFHOST_PREPARED_ROOT/reserved.json"
  worker_prepare_during_drain "$sha" full
  rm "$OC_V5_SELFHOST_PREPARED_ROOT/reserved.json"
  [[ ! -f "$t/prepare-calls" ]]
  # A previous drain is not evidence of continuous waiting after a fence.
  dispatch_train
  [[ ! -f "$t/prepare-calls" ]]
  # A budget hold alone is not an old drain. A queued job is not a
  # holder, but would veto speculation under the artifact lock.
  worker_capacity_hold 80
  lease_sql "UPDATE event SET created_at='2020-01-01T00:00:00Z' WHERE detail='host-budget';
    INSERT INTO event(subject_id,event,actor,detail,created_at)
    VALUES('other','capacity-held','worker:1','draining','2020-01-01T00:00:00Z');"
  dispatch_train
  [[ ! -f "$t/prepare-calls" ]]
  lease_sql "UPDATE event SET created_at='2020-01-01T00:00:00Z' WHERE event='capacity-held';"
  touch "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.1"
  dispatch_train
  [[ ! -f "$t/prepare-calls" ]] || { echo 'spent one-shot prepare on queued work'; exit 1; }
  rm "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.1"
  echo 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0' >"$t/psi/memory"
  dispatch_train
  [[ ! -f "$t/prepare-calls" && "$(lease_sql "SELECT count(*) FROM event WHERE event='drain-prepare';")" == 0 ]]
  cp "$t/psi/io" "$t/psi/memory"
  # #1915: DRAIN -> real heavy holder -> DRAIN on the first free tick.
  # Voluntary contention does not erase the prior observation. A fresh
  # probe must still find a drain and the same ride must still be pending.
  (
    exec 5>"$OC_HOST_GATE_SLOTS_DIR/heavy-1.lock"
    flock -xn 5
    echo cmd_kind=npm:run:typecheck >"$OC_HOST_GATE_SLOTS_DIR/heavy-1.meta"
    dispatch_train
    [[ "$(lease_sql "SELECT detail FROM event WHERE event='capacity-held' ORDER BY seq DESC LIMIT 1")" == host-budget ]]
  )
  rm "$OC_HOST_GATE_SLOTS_DIR/heavy-1.meta"
  worker_prepare_during_drain "$sha" full
  [[ ! -f "$t/prepare-calls" ]]
  dispatch_train
  [[ -s "$t/prepare-calls" ]] || { echo 'missed first idle tick after host-budget'; exit 1; }
  worker_prepare_during_drain "$sha" full
  touch "$t/prepare-running"
  test_tip="$(printf 'b%.0s' {1..40})" dispatch_train
  [[ "$(wc -l <"$t/prepare-calls")" == 1 ]]
  grep -qF -- "--setenv=OC_V5_SELFHOST_DRAIN_PREPARE=1" "$t/prepare-calls"
  grep -qF -- " $DEPLOY_BIN --prepare --target-sha=$sha --lane=full" "$t/prepare-calls"
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='drain-prepare' AND subject_id='$sha';")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM train;")" == 0 && ! -e "$t/prewarm" && ! -e "$t/bad" ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  echo 'capacity overlap: one independent pinned preparation; no checkout, train or live write'
)
# Separate bounded CI processes for the overlap and cutover matrices. A
# direct invocation still exercises both, with the original private ledger.
case "${1:-}" in
  --overlap) overlap_case; exit 0 ;;
  --cutover) ;;
  "") overlap_case ;;
  *) exit 2 ;;
esac
states[remote-relay@B.service]=inactive
# Replay 1845. Multiple ticks and a moving remote tip must not create
# train-failed, consume the subscription, or turn old evidence into a hit.
dispatch_train
test_tip="$(printf 'b%.0s' {1..40})" dispatch_train
free_kb=8388607 dispatch_train
flock -xn "$LEASE_DEPLOY_LOCK" true
[[ -s "$t/df-called" && ! -e "$t/prewarm" ]]
[[ "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
[[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='build-disk';")" == 1 ]]
[[ "$(lease_sql "SELECT count(*) FROM release_notice_v1 WHERE phase IN ('blocked:draining','blocked:build-disk');")" == 2 ]]
[[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
free_kb=8388608
# Train 1930: two survivable turns plus an unbound delegate journal.
# The same ride can reach planning as soon as the journal clears.
JOURNAL=1 dispatch_train
JOURNAL=1 dispatch_train
flock -xn "$LEASE_DEPLOY_LOCK" true
[[ ! -e "$t/prewarm" && "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='strict-journal';")" == 1 ]]
[[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
[[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
JOURNAL=invalid expect 79 selfhost_flip_capacity check-journal
JOURNAL=error expect 79 selfhost_flip_capacity check-journal
JOURNAL=0 expect 0 selfhost_flip_capacity check-journal
echo '1930: strict journal defers planning without consuming ride'
# OCV5-1555: a strict binding without a journal used to reach live setup.
# The other two remote-v4 candidates in this row are not strict blockers.
(
  lease_sql ".backup '$t/binding-plan.db'"
  LEASE_DB="$t/binding-plan.db"
  BIND=1 expect 82 selfhost_flip_capacity check-journal
  BIND=1 JOURNAL=1 expect 81 selfhost_flip_capacity check-journal
  BIND=1 JOURNAL=error expect 79 selfhost_flip_capacity check-journal
  for bad in '' -1 malformed '1|0' $'0\n0'; do
    BIND="$bad" expect 79 selfhost_flip_capacity check-journal
  done
  BIND=1 dispatch_train
  BIND=2 dispatch_train
  flock -xn "$LEASE_DEPLOY_LOCK" true
  [[ ! -e "$t/prewarm" && ! -e "$t/bad" && "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='strict-binding';")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM release_notice_v1 WHERE lease_id='ride' AND phase='blocked:strict-binding';")" == 1 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  [[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
  BIND=0 expect 0 selfhost_flip_capacity check-journal
  prewarm_quiesce() { echo ready >"$t/binding-cleared"; return 1; }
  BIND=0 dispatch_train
  [[ -s "$t/binding-cleared" ]]
  echo '1555: strict binding holds the same ride outside planning until it clears'
)
# 1874: a cold train with a live test lock stays in the queue, never
# consuming the ride. An unlocked leftover file does not block the next tick.
exec 6>"$MASTER_GATE_TEST_LOCK_DIR/oc-test-web-react.lock"
flock -xn 6
expect 77 selfhost_build_space "$sha"
dispatch_train
[[ ! -e "$t/prewarm" && "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='capacity-held' AND detail='test-mutex';")" == 1 ]]
[[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
flock -xn "$LEASE_DEPLOY_LOCK" true
exec 6>&-
dispatch_train
[[ -s "$t/prewarm" ]]
flock -xn "$MASTER_GATE_TEST_LOCK_DIR/oc-test-web-react.lock" true
unset -f df
echo 'worker deferred on drain and disk, changed tip; same ride eligible at exact L0 floor'

init_cutover_fixture
(
  lease_sql ".backup '$t/notices.db'"
  LEASE_DB="$t/notices.db"
  prior="$(printf 'c%.0s' {1..40})"
  future="$(printf 'd%.0s' {1..40})"
  lease_sha_contained() { [[ "$1" == "$prior" && "$2" == "$sha" ]]; }
  for other in prior future late cancelled foreign; do
    want="$sha"
    if [[ "$other" == prior ]]; then want="$prior"; fi
    if [[ "$other" == future ]]; then want="$future"; fi
    lease_sql "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
      VALUES('$other','deploy:selfhost','ride','registered','$other','3','$want','now','now');
      INSERT INTO release_subscription_v1 VALUES('$other','3','session','project','verify');"
  done
  lease_sql "UPDATE train SET evidence_json=json_object('failureRidesV1',
    json_array('ride','prior','future','cancelled','foreign')) WHERE id='$LEASE_TRAIN_ID';
    UPDATE lease SET status='cancelled' WHERE id='cancelled';
    UPDATE release_subscription_v1 SET uid='other' WHERE lease_id='foreign';"
  lease_notice_train_progress "$LEASE_TRAIN_ID" "$future" train-started
  lease_notice_train_progress "$LEASE_TRAIN_ID" "$sha" train-deferred
  [[ "$(lease_sql "SELECT count(*) FROM release_notice_v1 WHERE phase LIKE 'train-%';")" == 0 ]]
  lease_notice_train_progress "$LEASE_TRAIN_ID" "$sha" train-started
  lease_notice_train_progress "$LEASE_TRAIN_ID" "$sha" train-started
  [[ "$(lease_sql "SELECT group_concat(lease_id) FROM (SELECT lease_id FROM release_notice_v1 WHERE phase='train-started' ORDER BY lease_id);")" == prior,ride ]]
  [[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
)
lease_notice_train_progress "$LEASE_TRAIN_ID" "$sha" train-started
[[ "$(lease_sql "SELECT phase FROM release_notice_v1 WHERE lease_id='ride' ORDER BY revision DESC LIMIT 1;")" == train-started ]]

CUTOVER_MUTATED=1 expect 79 selfhost_capacity_defer "$sha"
LEASE_CAPACITY_OWNER=worker:98 expect 86 cmd_cutover
RELEASE_POLICY_MODE=user-impact-only RELEASE_POLICY_NONCE=11111111111111111111111111111111 expect 86 cmd_cutover
DRAIN=false expect 79 cmd_cutover
[[ "$(train_field "$LEASE_TRAIN_ID" status)" == building ]]
# The incident started FOUR SECONDS after planning: an admission check alone
# would not catch this. Run the sealed-candidate case on a private ledger.
(
  lease_sql ".backup '$t/journal.db'"
  LEASE_DB="$t/journal.db"
  states[remote-relay@B.service]=inactive
  JOURNAL=error expect 79 cmd_cutover
  JOURNAL=invalid expect 79 cmd_cutover
  JOURNAL=1 LEASE_CAPACITY_OWNER=worker:98 expect 86 cmd_cutover
  [[ "$(train_field "$LEASE_TRAIN_ID" status)" == building ]]
  JOURNAL=1 expect 75 cmd_cutover
  lease_train_on_exit 75
  [[ ! -e "$t/bad" && "$LEASE_TRAIN_ACTIVE" == 0 ]]
  [[ "$(train_field "$LEASE_TRAIN_ID" reason)" == 'deferred: strict journal pending' ]]
  [[ "$(lease_sql "SELECT count(*) FROM train WHERE status='failed' AND json_extract(evidence_json,'$.capacityDeferred')=1;")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-capacity-deferred';")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-failed';")" == 0 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  echo '1930: post-build journal stops before live setup and keeps the ride'
)
(
  lease_sql ".backup '$t/binding-flip.db'"
  LEASE_DB="$t/binding-flip.db"
  states[remote-relay@B.service]=inactive
  BIND=1
  # A manual deployment or rollback retains its existing slot-only check.
  CUTOVER_ROLLBACK=1 expect 0 selfhost_require_flip_capacity "$sha"
  SELFHOST_SPLIT_PREPARED=0 expect 0 selfhost_require_flip_capacity "$sha"
  LEASE_TRAIN_ACTIVE=0 expect 0 selfhost_require_flip_capacity "$sha"
  CUTOVER_MUTATED=1 expect 79 selfhost_require_flip_capacity "$sha"
  BIND=invalid expect 79 cmd_cutover
  LEASE_CAPACITY_OWNER=worker:98 expect 86 cmd_cutover
  [[ "$(train_field "$LEASE_TRAIN_ID" status)" == building ]]
  expect 75 cmd_cutover
  lease_train_on_exit 75
  [[ ! -e "$t/bad" && "$LEASE_TRAIN_ACTIVE" == 0 ]]
  [[ "$(train_field "$LEASE_TRAIN_ID" reason)" == 'deferred: strict remote binding pending' ]]
  [[ "$(lease_sql "SELECT count(*) FROM train WHERE status='failed' AND json_extract(evidence_json,'$.capacityDeferred')=1;")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-capacity-deferred';")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-failed';")" == 0 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  [[ "$(lease_sql "SELECT phase FROM release_notice_v1 WHERE lease_id='ride' ORDER BY revision DESC LIMIT 1;")" == train-deferred ]]
  [[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
  echo '1555: new binding after prepare defers only the owned, unmutated train'
)
expect 75 cmd_cutover
lease_train_on_exit 75
[[ -s "$t/gates" && ! -e "$t/bad" && "$LEASE_TRAIN_ACTIVE" == 0 ]]
[[ "$(lease_sql "SELECT count(*) FROM train WHERE status='failed' AND json_extract(evidence_json,'$.capacityDeferred')=1;")" == 1 ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-capacity-deferred';")" == 1 ]]
[[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-failed';")" == 0 ]]
[[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
[[ "$(lease_sql "SELECT phase FROM release_notice_v1 WHERE lease_id='ride' ORDER BY revision DESC LIMIT 1;")" == train-deferred ]]
worker_capacity_hold 77
worker_capacity_hold 77
[[ "$(lease_sql "SELECT count(*) FROM release_notice_v1 WHERE lease_id='ride' AND phase='blocked:test-mutex';")" == 2 ]]
[[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
(
  unset V5_DUAL_SLOT_RECOVERY_LOCK
  export OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK="$t/dual-slot-recovery-required.json"
  rm -f "$OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK"
  worker_capacity_hold 79
  [[ "$(lease_sql "SELECT phase FROM release_notice_v1 WHERE lease_id='ride' ORDER BY revision DESC LIMIT 1;")" == blocked:unverified ]]
  printf '{"reason":"rollback_verification_failed"}\n' >"$OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK"
  worker_capacity_hold 79
  [[ "$(lease_sql "SELECT phase FROM release_notice_v1 WHERE lease_id='ride' ORDER BY revision DESC LIMIT 1;")" == blocked:recovery-lock ]]
  rm -f "$OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK"
)
echo 'progress: exact riders only; repeated hold after defer; recovery-lock surfaced explicitly; no delivery side effects'
echo 'sealed candidate deferred without setup or same-tip failure'
bash "$SCRIPT_DIR/__tests__/fixtures/selfhost-relay-reboot.sh"
