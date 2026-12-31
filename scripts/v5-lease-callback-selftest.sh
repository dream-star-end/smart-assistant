#!/usr/bin/env bash
# Isolated P2 contract test: no real deploy, network, secrets, or ticket writes.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/run"
# OCV5-420:测试夹具不得触发宿主上的自动恢复动作。
export OC_V5_AUTORECOVER=off
export OC_V5_LEASE_DB="$T/lease.db" OC_V5_LEASE_LOCK="$T/run/db.lock"
export OC_V5_LEASE_CALLBACK_SECRET_FILE="$T/secret.env"
export OC_V5_LEASE_CALLBACK_URL=http://127.0.0.1:18894/internal/v3/lease-callback
export OC_V5_LEASE_TASK_CLI="$T/bin/task" FAKE_LEASE_ROOT="$T"
export PATH="$T/bin:$PATH"
printf 'OC_LEASE_CALLBACK_SECRET=%064d\n' 0 >"$T/secret.env"
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -eu
cat >>"$FAKE_LEASE_ROOT/requests"
if [[ -f "$FAKE_LEASE_ROOT/record_times" ]]; then
  date +%s%3N >>"$FAKE_LEASE_ROOT/curl_times"
fi
if [[ -s "$FAKE_LEASE_ROOT/mode_queue" ]]; then
  mode="$(head -n 1 "$FAKE_LEASE_ROOT/mode_queue")"
  tail -n +2 "$FAKE_LEASE_ROOT/mode_queue" >"$FAKE_LEASE_ROOT/mode_queue.tmp"
  mv "$FAKE_LEASE_ROOT/mode_queue.tmp" "$FAKE_LEASE_ROOT/mode_queue"
else
  mode="$(cat "$FAKE_LEASE_ROOT/mode")"
fi
case "$mode" in
 scoped) printf '{"kind":"validated","deliveryVersion":1,"projectId":"demo"}\n200' ;;
 handoff) printf '{"kind":"in_flight","reason":"runtime_handoff"}\n200' ;;
 nexttrain) printf '{"kind":"in_flight","reason":"verify_transition:42"}\n200' ;;
 capacity) printf '{"kind":"in_flight","reason":"verify_capacity"}\n200' ;;
 busy) printf '{"kind":"in_flight"}\n200' ;;
 gone) printf '{"kind":"gone"}\n200' ;;
 404) printf '{"error":"not found"}\n404' ;;
 unavailable) printf '{"kind":"no_transport"}\n200' ;;
 prevfail) printf '{"kind":"failed","reason":"previously_failed"}\n200' ;;
 unexecuted) printf '{"kind":"failed","reason":"previously_failed_unexecuted"}\n200' ;;
 unconfirmed) printf '{"kind":"failed","reason":"previously_failed_unexecuted","unknown":true}\n200' ;;
 queued) printf '{"kind":"in_flight","reason":"awaiting_start"}\n200' ;;
 modelswitchconfirm) printf '{"kind":"failed","reason":"MODEL_SWITCH_CONFIRMATION_REQUIRED"}\n200' ;;
 modelswitchbalance) printf '{"kind":"failed","reason":"MODEL_SWITCH_INSUFFICIENT_BALANCE"}\n200' ;;
 transientfail) printf '{"kind":"failed","reason":"delivery_unknown"}\n200' ;;
 fail) echo "connection lost" >&2; exit 7 ;;
 *) printf '{"kind":"%s"}\n200' "$mode" ;;
esac
EOF
cat >"$T/bin/task" <<'EOF'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
 "ticket get")
   if [[ -f "$FAKE_LEASE_ROOT/ticket_get_json" ]]; then
     cat "$FAKE_LEASE_ROOT/ticket_get_json"
   else
     cat "$FAKE_LEASE_ROOT/comments" 2>/dev/null || true
   fi ;;
 "ticket comment")
   printf '%s\n' "$5" >>"$FAKE_LEASE_ROOT/comments"
   if [[ -f "$FAKE_LEASE_ROOT/drop" ]]; then rm "$FAKE_LEASE_ROOT/drop"; exit 1; fi ;;
 *) exit 2 ;;
esac
EOF
chmod +x "$T/bin/"*
source "$SCRIPT_DIR/v5-lease-worker.sh"
lease_init_db
pass=0
eq() { [[ "$1" == "$2" ]] || { echo "FAIL $3: $1 != $2" >&2; exit 1; }; pass=$((pass+1)); echo "ok $pass - $3"; }
q() { lease_sql "$1"; }
reset() {
  q "DELETE FROM outbox; DELETE FROM lease;"
  rm -f "$T/comments" "$T/drop"
  lease_sql "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
    VALUES('ls-test','deploy:selfhost','ride','failed','test','3','agent:main:webchat:dm:webtest','OCV5-133','x','x');"
  lease_sql "$(lease_outbox_sql test ls-test failed session agent:main:webchat:dm:webtest '列车失败证据')"
}
due() { q "UPDATE outbox SET next_attempt_at='2000-01-01T00:00:00Z';"; }
reset; echo injected >"$T/mode"; deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" delivered "injected marks session delivered"
eq "$(q 'SELECT target_kind FROM outbox;')" session "delivery target remains session"
reset; echo busy >"$T/mode"; deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" pending "busy remains pending"
eq "$(q 'SELECT attempts FROM outbox;')" 0 "busy does not spend attempts"
eq "$(q "SELECT next_attempt_at > strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM outbox;")" 1 "busy schedules future retry"
report_pending_failures
eq "$(q 'SELECT count(*) FROM outbox;')" 1 "no premature ticket while busy"
q "UPDATE outbox SET created_at=datetime('now','-6 minutes')"
report_pending_failures; report_pending_failures
eq "$(q "SELECT count(*) FROM outbox WHERE kind='train_alert' AND target_kind='ticket' AND target='OCV5-133'")" 1 "unaccepted failure reported once after five minutes"
deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE kind='failed' AND target_kind='session' AND status='pending'")" 1 "ticket notice does not consume repair action"
echo injected >"$T/mode"; due; deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE kind='failed' AND target_kind='session' AND status='delivered'")" 1 "original repair still resumes after delay"
reset; echo 404 >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" session "HTTP 404 is endpoint failure not deleted conversation"
eq "$(q 'SELECT attempts FROM outbox;')" 1 "404 spends retry attempt"
reset; echo unavailable >"$T/mode"; deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" pending "no transport retries"
reset; echo transientfail >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" session "transient failed keeps session target"
eq "$(q 'SELECT status FROM outbox;')" pending "transient failed stays pending for retry"
eq "$(q 'SELECT attempts FROM outbox;')" 1 "transient failed spends one retry attempt"
reset; echo prevfail >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" ticket "previously_failed falls back immediately instead of retrying for 24h"
deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" fallback_ticket "previously_failed delivers explicit fallback ticket comment"
eq "$(grep -c 'lease-outbox' "$T/comments")" 1 "previously_failed writes one fallback comment"
eq "$(grep -c 'previously_failed' "$T/comments")" 1 "previously_failed reason recorded in fallback comment"
reset; echo modelswitchconfirm >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" ticket "MODEL_SWITCH_CONFIRMATION_REQUIRED falls back immediately instead of retrying"
deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" fallback_ticket "MODEL_SWITCH_CONFIRMATION_REQUIRED delivers fallback ticket comment"
eq "$(grep -c 'MODEL_SWITCH_CONFIRMATION_REQUIRED' "$T/comments")" 1 "MODEL_SWITCH_CONFIRMATION_REQUIRED recorded in fallback comment"
reset; echo modelswitchbalance >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" ticket "MODEL_SWITCH_INSUFFICIENT_BALANCE falls back immediately instead of retrying"
deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" fallback_ticket "MODEL_SWITCH_INSUFFICIENT_BALANCE delivers fallback ticket comment"
eq "$(grep -c 'MODEL_SWITCH_INSUFFICIENT_BALANCE' "$T/comments")" 1 "MODEL_SWITCH_INSUFFICIENT_BALANCE recorded in fallback comment"
reset; echo fail >"$T/mode"; deliver_outbox
eq "$(q 'SELECT attempts FROM outbox;')" 1 "curl failure retries"
reset; echo gone >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" ticket "semantic gone falls back"
deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" fallback_ticket "comment delivery never claims session delivery"
eq "$(grep -c 'lease-outbox' "$T/comments")" 1 "one fallback comment"
reset; q "UPDATE outbox SET deadline='2000-01-01T00:00:00Z',last_error='http=503';"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox;')" ticket "deadline gets ticket warning"
eq "$(q "SELECT deadline > strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM outbox;")" 1 "fallback gets its own delivery window"
touch "$T/drop"; deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" pending "lost comment response retries"
due; deliver_outbox
eq "$(q 'SELECT status FROM outbox;')" fallback_ticket "lost response deduplicated"
eq "$(grep -c 'lease-outbox' "$T/comments")" 1 "lost response adds no duplicate comment"
eq "$(grep -c 'http=503' "$T/comments")" 1 "original failure reason preserved"

# Registration validation: fake git only; never touches a real branch or lease DB.
git init -q --bare "$T/origin.git"
git init -q -b feat/test "$T/repo"
git -C "$T/repo" config user.email test@example.invalid
git -C "$T/repo" config user.name test
echo test >"$T/repo/a"; git -C "$T/repo" add a; git -C "$T/repo" commit -qm test
git -C "$T/repo" remote add origin "$T/origin.git"; git -C "$T/repo" push -q origin feat/test
export OC_V5_LEASE_REPO_ROOT="$T/repo" OC_V5_LEASE_BRANCH=feat/test
export OC_V5_LEASE_LIVE_LINK="$T/absent-live" OC_V5_LEASE_SURVIVOR_STATE="$T/absent-state"
export OC_USER_ID=3
unset OC_SESSION_KEY
export OPENCLAUDE_SESSION_KEY=agent:main:webchat:dm:webtest
sha="$(git -C "$T/repo" rev-parse HEAD)"
q "DELETE FROM outbox; DELETE FROM lease;"
echo gone >"$T/mode"
if bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 >"$T/register.log" 2>&1; then
  echo "FAIL registration with invalid ownership succeeded"; exit 1
fi
eq "$(q 'SELECT count(*) FROM lease;')" 0 "validate rejects before insert"
echo validated >"$T/mode"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 >"$T/register.log"
eq "$(q 'SELECT callback_session_key FROM lease;')" agent:main:webchat:dm:webtest "CCB existing alias binds origin session"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 >"$T/register.log"
eq "$(q 'SELECT count(*) FROM lease;')" 1 "register idempotent"

# OCV5-1186: --callback-session explicit flag (overrides env, validates format) & ticket originSessionKey lookup
q "DELETE FROM outbox; DELETE FROM lease;"
set +e
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 --callback-session "invalid-session" >"$T/register.log" 2>&1
bad_rc=$?
set -e
eq "$bad_rc" 2 "invalid --callback-session rejected with exit 2"
eq "$(q 'SELECT count(*) FROM lease;')" 0 "invalid --callback-session inserts nothing"

export OC_SESSION_KEY=agent:main:webchat:dm:fromenv
export OPENCLAUDE_SESSION_KEY=agent:main:webchat:dm:fromccb
echo validated >"$T/mode"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 --callback-session agent:coding-assistant:webchat:dm:fromflag >"$T/register.log"
eq "$(q 'SELECT callback_session_key FROM lease;')" agent:coding-assistant:webchat:dm:fromflag "--callback-session overrides OC_SESSION_KEY/OPENCLAUDE_SESSION_KEY"

q "DELETE FROM outbox; DELETE FROM lease;"
unset OC_SESSION_KEY OPENCLAUDE_SESSION_KEY
OC_V5_LEASE_CALLBACK_SESSION=agent:main:webchat:dm:frompassthrough bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 >"$T/register.log"
eq "$(q 'SELECT callback_session_key FROM lease;')" agent:main:webchat:dm:frompassthrough "OC_V5_LEASE_CALLBACK_SESSION env passthrough binds origin session"

# Ticket originSessionKey auto-lookup when env vars are missing (cross-host case)
q "DELETE FROM outbox; DELETE FROM lease;"
unset OC_SESSION_KEY OPENCLAUDE_SESSION_KEY OC_V5_LEASE_CALLBACK_SESSION
printf '{"schemaVersion":1,"ok":true,"ticket":{"identifier":"OCV5-1186","originSessionKey":"agent:main:webchat:dm:fromticket"}}\n' >"$T/ticket_get_json"
echo gone >"$T/mode"
if bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-1186 >"$T/register.log" 2>&1; then
  echo "FAIL ticket-resolved session with gone ownership should not register"; exit 1
fi
eq "$(q 'SELECT count(*) FROM lease;')" 0 "ticket-resolved session still enforces ownership validation"
echo validated >"$T/mode"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-1186 >"$T/register.log"
eq "$(q 'SELECT callback_session_key FROM lease;')" agent:main:webchat:dm:fromticket "ticket originSessionKey auto-lookup binds callback_session_key"

# Quiet fallback to ticket comment when ticket has no valid originSessionKey or task CLI is unavailable
q "DELETE FROM outbox; DELETE FROM lease;"
printf '{"schemaVersion":1,"ok":true,"ticket":{"identifier":"OCV5-1186","originSessionKey":null}}\n' >"$T/ticket_get_json"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-1186 >"$T/register.log"
eq "$(q "SELECT COALESCE(callback_session_key,'NULL') FROM lease;")" NULL "null ticket originSessionKey quietly degrades to ticket comment"

q "DELETE FROM outbox; DELETE FROM lease;"
printf '{"schemaVersion":1,"ok":true,"ticket":{"identifier":"OCV5-1186","originSessionKey":"bad-non-webchat-key"}}\n' >"$T/ticket_get_json"
bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-1186 >"$T/register.log"
eq "$(q "SELECT COALESCE(callback_session_key,'NULL') FROM lease;")" NULL "invalid ticket originSessionKey quietly degrades to ticket comment"

q "DELETE FROM outbox; DELETE FROM lease;"
rm -f "$T/ticket_get_json"
OC_V5_LEASE_TASK_CLI=off bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-1186 >"$T/register.log"
eq "$(q "SELECT COALESCE(callback_session_key,'NULL') FROM lease;")" NULL "unavailable task CLI quietly degrades to ticket comment"
eq "$(q "SELECT count(*) FROM release_subscription_v1")" 0 "no historical subscription"
q "DELETE FROM outbox; DELETE FROM lease;"
export OC_SESSION_KEY=agent:main:webchat:dm:webtest
echo scoped >"$T/mode"
for strategy in notice verify; do
  bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --sha "$sha" --ticket OCV5-133 --on-success "$strategy" >"$T/register.log"
  lid="$(q "SELECT id FROM lease WHERE status='registered'")"
  eq "$(q "SELECT project||':'||on_success FROM release_subscription_v1 WHERE lease_id='$lid'")" "demo:$strategy" "negotiated delivery"
  enqueue_lease_outbox "$lid" alert "hold"
  transition_with_outbox "$lid" registered satisfied "test" "$(lease_body_satisfied "$lid" "$sha" rel "$sha")"
  eq "$(q "SELECT group_concat(phase,',') FROM (SELECT phase FROM release_notice_v1 WHERE lease_id='$lid' ORDER BY revision)")" registered,blocked,satisfied "timeline without model"
  eq "$(q "SELECT count(*) FROM outbox WHERE body LIKE '%本班同车%'")" 0 "no unproven passengers"
  if [[ "$strategy" == notice ]]; then
    eq "$(q "SELECT count(*) FROM outbox WHERE status='pending'")" 0 "notice only, even for old workers"
  fi
done
echo busy >"$T/mode"
# The real worker must attempt verification before PR network I/O. Simulate
# a long CI lookup by making that action due again inside the same tick.
(
  WORKER_LOCK="$T/run/worker.lock"; LEASE_LIVE_LINK="$T/absent-live"
  OC_V5_LEASE_EVIDENCE=off; AR_BLOCK_DISPATCH=1
  flush_task_spool() { :; }; prewarm_idle_tick() { :; }
  resolve_pr_leases() {
    [[ "$(q "SELECT count(*) FROM outbox WHERE status='pending' AND last_error='in_flight'
      AND unixepoch(next_attempt_at)-unixepoch('now') BETWEEN 1 AND 15;")" == 1 ]] || exit 51
    due
    echo injected >"$T/mode"
  }
  main
)
echo busy >"$T/mode"
eq "$(q "SELECT count(*) FROM outbox WHERE status='pending' AND last_error='in_flight' AND attempts=0")" 1 "only explicit verification wakes"
q "UPDATE outbox SET created_at=datetime('now','-90 minutes') WHERE status='pending'"
due; deliver_outbox
eq "$(q "SELECT count(*) FROM release_notice_v1 WHERE phase='busy'")" 1 "busy is visible once"
original="$(q "SELECT transport_id||':'||deadline FROM outbox WHERE status='pending'")"
echo handoff >"$T/mode"; due; deliver_outbox
eq "$(q "SELECT last_error FROM outbox WHERE status='pending'")" runtime_handoff "writer barrier is not original session contention"
echo capacity >"$T/mode"
due; deliver_outbox; due; deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE status='pending' AND attempts=0 AND last_error='verify_capacity'")" 1 "backpressure never acknowledges or penalizes a delivery"
eq "$(q "SELECT count(*) FROM event WHERE subject_id='$lid' AND event='callback-wait' AND detail='verify_capacity'")" 1 "capacity has its own transition"
eq "$(q "SELECT transport_id||':'||deadline FROM outbox WHERE status='pending'")" "$original" "capacity preserves original receipt"
echo nexttrain >"$T/mode"
due; deliver_outbox; due; deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE status='pending' AND attempts=0 AND last_error='verify_transition:42'")" 1 "next train keeps a durable unadmitted receipt"
eq "$(q "SELECT transport_id||':'||deadline FROM outbox WHERE status='pending'")" "$original" "train wait preserves original receipt"
eq "$(q "SELECT count(*) FROM event WHERE subject_id='$lid' AND event='callback-wait' AND detail='verify_transition:42'")" 1 "one transition per train"
echo unavailable >"$T/mode"
for attempt in 1 2 3 4 5 6; do
  due; deliver_outbox
  eq "$(q "SELECT count(*) FROM outbox WHERE status='pending' AND last_error='no_transport'
      AND target_kind='session' AND attempts=0 AND unixepoch(next_attempt_at)-unixepoch('now') BETWEEN 1 AND 15;")" 1 "transport outage $attempt: due at next tick, no exponential penalty"
done
eq "$(q "SELECT count(*) FROM event WHERE subject_id='$lid' AND event='callback-wait' AND detail='no_transport'")" 1 "one event per wait transition"
eq "$(q "SELECT count(*) FROM release_notice_v1 WHERE lease_id='$lid' AND phase='busy'")" 1 "one busy notice, no false delivery"
eq "$(q "SELECT group_concat(phase,',') FROM (SELECT phase FROM release_notice_v1 WHERE lease_id='$lid' AND phase LIKE 'busy:%' ORDER BY revision)")" \
  "busy:runtime_handoff,busy:verify_capacity,busy:verify_transition,busy:no_transport" "bounded public reasons follow real transitions; no train ID or tick spam"
eq "$(q "SELECT transport_id||':'||deadline FROM outbox WHERE status='pending'")" "$original" "retry preserves transport and expiration"
echo injected >"$T/mode"
due; deliver_outbox; deliver_outbox
eq "$(q "SELECT count(*) FROM release_notice_v1 WHERE phase='accepted'")" 1 "one receipt after long wait"
# Inspect the actual session request, not just the template or the notice-only row.
tid="$(q "SELECT transport_id FROM outbox WHERE lease_id='$lid' AND kind='satisfied' AND status='delivered'")"
resume="$(jq -rs --arg tid "$tid" '[.[] | select(.clientMessageId == $tid)] | last.text' "$T/requests")"
[[ "$resume" == *"已满足"*"原任务"*"验收标准"*"原授权"*"复验"* &&
   "$resume" == *"主服务已上线"*"/healthz"*"turnRuntime"*"待容器换新后验"*"不得判通过"*"不得关单"* &&
   "$resume" == *"禁止原样重发"*"轮询提醒"* && "$resume" != *"只读核验 → 收口"* ]] ||
  { echo "FAIL satisfied must resume the authorized task, not stop at deployment: $resume" >&2; exit 1; }
# A real PR registration must opt in atomically; re-registering cannot change scope.
echo scoped >"$T/mode"
export OC_V5_LEASE_PR_STATUS_CMD='printf "%s" "$TEST_PR_STATUS"'
export TEST_PR_STATUS
TEST_PR_STATUS="$(jq -cn --arg sha "$sha" '{number:42,state:"OPEN",headSha:$sha,baseRef:"feat/test",headRef:"topic"}')"
for attempt in 1 2; do
  bash "$SCRIPT_DIR/oc-lease.sh" register --resource deploy:selfhost --pr 42 --auto-merge --lock-head "$sha" --ticket OCV5-133 >"$T/register.log"
done
eq "$(q "SELECT count(*) FROM release_notice_v1 WHERE phase='pr-registered' AND sha=substr('$sha',1,12)")" 1 "locked PR has one durable registration"
eq "$(q "SELECT on_success FROM release_subscription_v1 JOIN pr_lease ON pr_lease.id=lease_id")" verify "existing ticket promise preserved"
for i in 1 2 3 4 5 6; do
  q "INSERT INTO lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at)
     VALUES('ride$i','s$i','3','deploy:selfhost','ride','registered','x','x');
     INSERT INTO release_subscription_v1 VALUES('ride$i','3','agent:main:webchat:dm:s$i','demo','notice');"
done
q "$(lease_event_sql recovery-66 recovery-opened test private)"
eq "$(q "SELECT count(DISTINCT lease_id) FROM release_notice_v1 WHERE incident='recovery-66'")" 6 "one shared incident visible in six sessions"
eq "$(q "SELECT count(*) FROM outbox WHERE status='pending'")" 0 "no shared incident wakeups"

# OCV5-1268: deliver_outbox session callback pacing, per-tick cap, and non-session isolation.
eq "$LEASE_SESSION_CALLBACK_PACE_SECONDS" 2 "default session callback pace is 2s"
eq "$LEASE_SESSION_CALLBACK_MAX_PER_TICK" 4 "default session callback max per tick is 4"

# 1) Single session injection with default 2s pace incurs no trailing sleep.
reset; echo injected >"$T/mode"
# Observe even a 1 ms sleep directly. SQLite/fsync time on a loaded host
# isn't pacing. The multi-session case below still checks real wall time.
(
  _outbox_pace_sleep() { echo "FAIL single session requested pacing: $1 ms" >&2; exit 1; }
  sleep() { echo "FAIL single session requested sleep: $*" >&2; exit 1; }
  deliver_outbox
)
eq "$(q "SELECT status FROM outbox;")" delivered "single session still delivers cleanly under default pace"
pass=$((pass+1)); echo "ok $pass - single session injection incurs no trailing sleep"

# 2) Batch burst: 7 session + 1 expired session + 2 ticket + 1 log.
# Cap=4, pace=0.15s -> 4 injected (real spacing >= 350ms across 3 gaps), 3 deferred untouched,
# expired session still falls back to ticket, ticket & log channels are not blocked or starved.
q "DELETE FROM outbox; DELETE FROM lease; DELETE FROM release_subscription_v1;"
rm -f "$T/comments" "$T/curl_times" "$T/mode_queue"
for i in 1 2 3 4 5 6 7 8; do
  q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
     VALUES('ls-pace-$i','deploy:selfhost','ride','satisfied','u$i','3','agent:main:webchat:dm:webs$i','OCV5-1268','2026-12-14T00:00:0${i}Z','2026-12-14T00:00:0${i}Z');"
  q "$(lease_outbox_sql "ob-s-$i" "ls-pace-$i" satisfied session "agent:main:webchat:dm:webs$i" "发布已上线 $i")"
  q "UPDATE outbox SET created_at='2026-12-14T00:00:0${i}Z', next_attempt_at='2000-01-01T00:00:00Z' WHERE id='ob-s-$i';"
done
# Row 8 is past deadline: must still fall back to ticket even after session cap is reached.
q "UPDATE outbox SET deadline='2000-01-01T00:00:00Z' WHERE id='ob-s-8';"
# Non-session rows created AFTER all session rows must never be starved or blocked.
q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
   VALUES('ls-pace-ticket','deploy:selfhost','ride','satisfied','ut','3',NULL,'OCV5-1268','2026-12-14T00:00:50Z','2026-12-14T00:00:50Z');"
q "$(lease_outbox_sql "ob-t-1" "ls-pace-ticket" satisfied ticket OCV5-1268 "面板送达 1")"
q "$(lease_outbox_sql "ob-t-2" "ls-pace-ticket" satisfied ticket OCV5-1268 "面板送达 2")"
q "$(lease_outbox_sql "ob-l-1" "ls-pace-ticket" satisfied log stdout "日志送达 1")"
q "UPDATE outbox SET created_at='2026-12-14T00:01:00Z', next_attempt_at='2000-01-01T00:00:00Z' WHERE id IN ('ob-t-1','ob-t-2','ob-l-1');"
echo injected >"$T/mode"
touch "$T/record_times"
OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK=4 OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS=0.15 deliver_outbox
rm -f "$T/record_times"
eq "$(q "SELECT count(*) FROM outbox WHERE id IN ('ob-s-1','ob-s-2','ob-s-3','ob-s-4') AND status='delivered' AND attempts=1;")" 4 "first 4 sessions delivered in tick 1"
eq "$(q "SELECT count(*) FROM outbox WHERE id IN ('ob-s-5','ob-s-6','ob-s-7') AND status='pending' AND attempts=0 AND next_attempt_at='2000-01-01T00:00:00Z';")" 3 "remaining 3 sessions deferred untouched without spending attempts"
eq "$(q "SELECT target_kind||':'||status FROM outbox WHERE id='ob-s-8';")" ticket:pending "expired session still falls back to ticket even after cap"
eq "$(q "SELECT count(*) FROM outbox WHERE id IN ('ob-t-1','ob-t-2','ob-l-1') AND status='delivered';")" 3 "ticket and log channels delivered without being blocked by session cap"
eq "$(wc -l <"$T/curl_times" | tr -d ' ')" 4 "exactly 4 session callback HTTP calls made in tick 1"
first_ts="$(head -n 1 "$T/curl_times")"
last_ts="$(tail -n 1 "$T/curl_times")"
[[ $(( last_ts - first_ts )) -ge 350 ]] || { echo "FAIL session callbacks were not paced: span=$(( last_ts - first_ts ))ms" >&2; exit 1; }
pass=$((pass+1)); echo "ok $pass - 4 session callbacks paced across >=350ms span"
# Next tick delivers the remaining 3 deferred sessions + the converted fallback ticket.
OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK=4 OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS=0.05 deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE id IN ('ob-s-5','ob-s-6','ob-s-7') AND status='delivered' AND attempts=1;")" 3 "deferred 3 sessions delivered on next tick"
eq "$(q "SELECT status FROM outbox WHERE id='ob-s-8';")" fallback_ticket "expired fallback ticket delivered on next tick"

# 3) Non-injected outcomes (busy / transientfail) do not consume session cap or trigger pacing sleeps.
q "DELETE FROM outbox; DELETE FROM lease;"
rm -f "$T/mode_queue" "$T/sleep_log"
for i in 1 2 3 4; do
  q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
     VALUES('ls-mix-$i','deploy:selfhost','ride','failed','u$i','3','agent:main:webchat:dm:webmix$i','OCV5-1268','2026-12-14T00:00:0${i}Z','2026-12-14T00:00:0${i}Z');"
  q "$(lease_outbox_sql "ob-mix-$i" "ls-mix-$i" failed session "agent:main:webchat:dm:webmix$i" "失败 $i")"
  q "UPDATE outbox SET created_at='2026-12-14T00:00:0${i}Z', next_attempt_at='2000-01-01T00:00:00Z' WHERE id='ob-mix-$i';"
done
printf 'busy\ntransientfail\ninjected\ninjected\n' >"$T/mode_queue"
(
  # Hold elapsed time at zero: only the two actual injections owe a gap.
  _outbox_now_ms() { echo 1000; }
  _outbox_pace_sleep() { printf '%s\n' "$1" >>"$T/sleep_log"; }
  OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK=2 OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS=2 deliver_outbox
)
eq "$(q "SELECT status||':'||attempts||':'||last_error FROM outbox WHERE id='ob-mix-1';")" pending:0:in_flight "busy keeps retry semantics and zero attempts"
eq "$(q "SELECT status||':'||attempts FROM outbox WHERE id='ob-mix-2';")" pending:1 "transientfail spends one retry attempt"
eq "$(q "SELECT count(*) FROM outbox WHERE id IN ('ob-mix-3','ob-mix-4') AND status='delivered';")" 2 "non-injected outcomes do not burn max_per_tick cap"
eq "$(wc -l <"$T/sleep_log" | tr -d ' ')" 1 "pacing sleep runs only between actual injected callbacks (1 gap for 2 injections)"
eq "$(cat "$T/sleep_log")" 2000 "the full outstanding interval is paced"

# 4) Full main() tick shares one per-tick session cap across ready-session + remaining phases,
# while still delivering ticket outbox rows and respecting invalid-config fallback safely.
q "DELETE FROM outbox; DELETE FROM lease;"
rm -f "$T/comments" "$T/mode_queue"
for i in 1 2 3 4 5 6; do
  q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
     VALUES('ls-main-$i','deploy:selfhost','ride','satisfied','u$i','3','agent:main:webchat:dm:webmain$i','OCV5-1268','2026-12-14T00:00:0${i}Z','2026-12-14T00:00:0${i}Z');"
  q "$(lease_outbox_sql "ob-m-$i" "ls-main-$i" satisfied session "agent:main:webchat:dm:webmain$i" "发布已上线 main $i")"
  q "UPDATE outbox SET created_at='2026-12-14T00:00:0${i}Z', next_attempt_at='2000-01-01T00:00:00Z' WHERE id='ob-m-$i';"
done
q "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,ticket_ref,created_at,updated_at)
   VALUES('ls-main-ticket','deploy:selfhost','ride','satisfied','ut','3',NULL,'OCV5-1268','2026-12-14T00:00:50Z','2026-12-14T00:00:50Z');"
q "$(lease_outbox_sql "ob-m-ticket" "ls-main-ticket" satisfied ticket OCV5-1268 "主流程面板送达")"
q "UPDATE outbox SET created_at='2026-12-14T00:01:00Z', next_attempt_at='2000-01-01T00:00:00Z' WHERE id='ob-m-ticket';"
echo injected >"$T/mode"
(
  WORKER_LOCK="$T/run/worker-pace.lock"; LEASE_LIVE_LINK="$T/absent-live"
  OC_V5_LEASE_EVIDENCE=off; AR_BLOCK_DISPATCH=1
  OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK=3
  OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS=0.05
  flush_task_spool() { :; }; prewarm_idle_tick() { :; }
  resolve_pr_leases() { :; }
  main
)
eq "$(q "SELECT count(*) FROM outbox WHERE id LIKE 'ob-m-%' AND target_kind='session' AND status='delivered';")" 3 "main() enforces single tick-wide cap across ready-session and remaining"
eq "$(q "SELECT count(*) FROM outbox WHERE id LIKE 'ob-m-%' AND target_kind='session' AND status='pending' AND attempts=0;")" 3 "main() leaves excess sessions pending untouched for next tick"
eq "$(q "SELECT status FROM outbox WHERE id='ob-m-ticket';")" delivered "main() still delivers ticket channel in same tick"
(
  WORKER_LOCK="$T/run/worker-pace.lock"; LEASE_LIVE_LINK="$T/absent-live"
  OC_V5_LEASE_EVIDENCE=off; AR_BLOCK_DISPATCH=1
  OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK=bad
  OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS=-5
  flush_task_spool() { :; }; prewarm_idle_tick() { :; }
  resolve_pr_leases() { :; }
  _outbox_pace_sleep() { :; }
  main
)
eq "$(q "SELECT count(*) FROM outbox WHERE id LIKE 'ob-m-%' AND target_kind='session' AND status='delivered';")" 6 "next main() tick drains remaining sessions and safely falls back on invalid config"

# Only a fresh Master proof can replace a rejected transport. Keep this test
# after the pacing fixtures so its notices cannot affect their counters.
reset; echo unexecuted >"$T/mode"; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox')" ticket "no unscoped replay"
reset
q "INSERT INTO release_subscription_v1 VALUES('ls-test','3','agent:main:webchat:dm:webtest','demo','verify');"
first="$(q 'SELECT transport_id FROM outbox')"
echo unconfirmed >"$T/mode"; deliver_outbox
eq "$(q 'SELECT transport_id FROM outbox')" "$first" "ambiguous proof cannot replace the transport"
reset; echo queued >"$T/mode"; deliver_outbox
eq "$(q 'SELECT status||last_error||attempts FROM outbox')" pendingawaiting_start0 "queued is not execution"
eq "$(q 'SELECT transport_id FROM outbox')" "$first" "queue ACK preserves ID"
q "UPDATE outbox SET attempts=20"
echo unexecuted >"$T/mode"
for epoch in 1 2 3; do
  due; deliver_outbox
  next="$(lease_transport_id "test:unexecuted:$epoch")"
  eq "$(q "SELECT transport_id FROM outbox WHERE status='pending'")" "$next" "durable retry $epoch independent of transport errors"
  retry_unexecuted_session test "$first" agent:main:webchat:dm:webtest
  eq "$(q "SELECT count(*) FROM event WHERE subject_id='ls-test' AND event='callback-requeued'")" "$epoch" "stale response does not advance epoch"
done
due; deliver_outbox
eq "$(q 'SELECT target_kind FROM outbox')" ticket "bounded retry exhaustion falls back once"
eq "$(q "SELECT count(*) FROM release_notice_v1 WHERE lease_id='ls-test' AND phase='retry-pending'")" 3 "one notice per replacement"
reset; q "UPDATE outbox SET status='expired',last_error='superseded:pr-head-relocked'"
retry_unexecuted_session test "$first" agent:main:webchat:dm:webtest
eq "$(q "SELECT transport_id FROM outbox WHERE status='expired'")" "$first" "relock during callback cannot revive an old instruction"

# A slow image change must outlive a callback window, not a revoked scope.
verify_id=lease:ls-test:runtime-verify
verify_tid="$(lease_transport_id "$verify_id")"
verify_sk=agent:main:webchat:dm:webtest
verify_reset() {
  reset
  q "DELETE FROM outbox; DELETE FROM release_notice_v1 WHERE lease_id='ls-test';
    DELETE FROM event WHERE subject_id='ls-test';
    UPDATE lease SET status='satisfied',ticket_ref=NULL;
    UPDATE release_subscription_v1 SET on_success='verify',uid='3' WHERE lease_id='ls-test';
    $(lease_outbox_sql lease:ls-test:satisfied ls-test satisfied session "$verify_sk" primary)
    UPDATE outbox SET status='delivered',delivered_at=datetime('now','-25 hours');
    $(lease_outbox_sql "$verify_id" ls-test satisfied session "$verify_sk" followup)
    UPDATE outbox SET created_at=datetime('now','-25 hours'),deadline='2000-01-01T00:00:00Z',
      last_error='runtime_handoff' WHERE id='$verify_id';"
  : >"$T/requests"
}
verify_reset
ar_enabled() { return 0; }
ar_alert() { printf '%s\n' "$2" >>"$T/local-alerts"; }
q "INSERT INTO release_notice_v1(lease_id,phase) VALUES('ls-test','busy:runtime_handoff'),('ls-test','busy:no_transport');"
echo handoff >"$T/mode"; deliver_outbox
eq "$(q "SELECT count(*) FROM outbox WHERE id='$verify_id' AND status='pending' AND attempts=0
  AND transport_id='$verify_tid' AND unixepoch(deadline)>unixepoch('now') AND body='followup'")" 1 "waiting follow-up retains exact receipt after deadline"
due; deliver_outbox
eq "$(q "SELECT status FROM outbox WHERE id='$verify_id:waiting' AND target_kind='log'")" delivered "no-ticket wait has a durable warning"
mark_delivered_log "$verify_id:waiting" stale
eq "$(grep -c '^runtime_verify_wait$' "$T/local-alerts")" 1 "watch alert only on the durable warning transition"
q "UPDATE outbox SET deadline='2000-01-01T00:00:00Z',last_error='verify_capacity' WHERE id='$verify_id'"
echo nexttrain >"$T/mode"; due; deliver_outbox
q "UPDATE outbox SET deadline='2000-01-01T00:00:00Z' WHERE id='$verify_id'"
echo injected >"$T/mode"; due; deliver_outbox; due; deliver_outbox
eq "$(q "SELECT count(*) FROM event WHERE subject_id='ls-test' AND event='runtime-verify-renewed'")" 3 "handoff, capacity and transition can span successive windows"
eq "$(q "SELECT count(*) FROM event WHERE subject_id='ls-test' AND event='runtime-verify-overdue'")" 1 "aged wait warns once across windows"
eq "$(q "SELECT status||':'||attempts FROM outbox WHERE id='$verify_id'")" delivered:1 "eventual activation delivers exactly once"
eq "$(jq -rs --arg tid "$verify_tid" 'all(.[]; .clientMessageId==$tid and .text=="followup")' "$T/requests")" true "no replay of initial acceptance or alternate transport"
verify_reset
q "INSERT INTO release_notice_v1(lease_id,phase) VALUES('ls-test','busy:runtime_handoff');
  UPDATE outbox SET deadline='2099-01-01T00:00:00Z' WHERE id='$verify_id';"
echo unavailable >"$T/mode"; deliver_outbox
q "UPDATE outbox SET deadline='2000-01-01T00:00:00Z' WHERE id='$verify_id';"
echo injected >"$T/mode"; due; deliver_outbox
eq "$(q "SELECT status||':'||attempts FROM outbox WHERE id='$verify_id' AND transport_id='$verify_tid'")" delivered:1 "explicitly unclaimed handoff gap across deadline retains transport"
verify_reset
q "UPDATE lease SET ticket_ref='OCV5-133'; UPDATE outbox SET deadline='2099-01-01T00:00:00Z' WHERE id='$verify_id'"
echo handoff >"$T/mode"; deliver_outbox; due; deliver_outbox; due; deliver_outbox
eq "$(grep -c '等待超过 1 小时' "$T/comments")" 1 "one ticket warning before deadline"
eq "$(q "SELECT deadline FROM outbox WHERE id='$verify_id' AND status='pending'")" 2099-01-01T00:00:00Z "warning leaves the delivery and its original deadline untouched"
q "UPDATE outbox SET deadline=strftime('%Y-%m-%dT%H:%M:%SZ','now','+10 seconds') WHERE id='$verify_id'"
due; deliver_outbox
fallback_session "$verify_id" 'stale snapshot' "$verify_tid" expired
eq "$(q "SELECT count(*) FROM outbox WHERE id='$verify_id' AND target_kind='session' AND status='pending'
  AND unixepoch(deadline)-unixepoch('now')>60")" 1 "renew before a cross-deadline RPC; stale fallback cannot consume it"
for guard in "UPDATE outbox SET attempts=1" "UPDATE outbox SET last_error='in_flight'" \
  "UPDATE outbox SET last_error='no_transport'" \
  "INSERT INTO release_notice_v1(lease_id,phase) VALUES('ls-test','busy:awaiting_start'),('ls-test','busy:no_transport')" \
  "UPDATE outbox SET last_error='awaiting_start'" "UPDATE outbox SET last_error='verify_transition:1x'" \
  "UPDATE release_subscription_v1 SET uid='4'" "UPDATE lease SET status='cancelled'" \
  "UPDATE release_subscription_v1 SET on_success='notice'" "DELETE FROM outbox WHERE body='primary'" \
  "UPDATE outbox SET transport_id='other' WHERE body='followup'" \
  "UPDATE outbox SET status='expired',last_error='superseded:action'" \
  "INSERT INTO release_notice_v1(lease_id,phase) VALUES('ls-test','busy:awaiting_start')" \
  "INSERT INTO release_notice_v1(lease_id,phase) VALUES('ls-test','busy')"; do
  verify_reset; q "$guard"; deliver_outbox
  eq "$(q "SELECT count(*) FROM outbox WHERE id='$verify_id' AND status='expired'")" 1 "no renewal: $guard"
  [[ ! -s "$T/requests" ]] || { echo "FAIL duplicate transport after $guard"; exit 1; }
done

before="$(wc -l <"$T/local-alerts")"
fallback_session "$verify_id" 'stale' "$verify_tid" expired
eq "$(wc -l <"$T/local-alerts")" "$before" "stale fallback cannot emit another alert"
grep -q '^runtime_verify_unconfirmed$' "$T/local-alerts"
echo "PASS: $pass assertions"
