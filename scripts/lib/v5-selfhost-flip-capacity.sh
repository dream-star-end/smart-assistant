#!/usr/bin/env bash
# OCV5-1265. Read-only admission under deploy.lock. 75 = proven draining,
# 79 = recovery fence, ambiguous or unreadable. Never stop a unit here.
# 81 = strict journal, 82 = strict remote binding (worker/forward train
# only). 83 = active master has requests that cannot move to the new
# slot. None of these is evidence of a relay drain.
# The worker is only an early filter: prepare releases the lock.
selfhost_capacity_state() {
  local data
  data="$(systemctl show "$1" -p LoadState -p ActiveState -p Job 2>/dev/null)" || return 79
  grep -qx 'LoadState=loaded' <<<"$data" || return 79
  local state
  state="$(awk -F= '$1=="ActiveState" {print $2}' <<<"$data")"
  case "$state" in
    active|inactive)
      if grep -q '^Job=.' <<<"$data"; then return 79; fi ;;
    deactivating) ;;
    *) return 79 ;;
  esac
  printf '%s' "$state"
}

selfhost_capacity_egress() {
  local slot port svc sock body active="" busy=0
  for slot in A B; do
    svc="$(selfhost_capacity_state "openclaude-v5-selfhost-egress@$slot.service")" || return 79
    sock="$(selfhost_capacity_state "openclaude-v5-selfhost-egress@$slot.socket")" || return 79
    case "$svc:$sock" in
      active:active)
        [[ -z "$active" ]] || return 79
        active="$slot" ;;
      deactivating:inactive) busy=1 ;;
      inactive:inactive) ;;
      *) return 79 ;;
    esac
  done
  case "$active" in
    A) port="${V5_EGRESS_SLOT_A_PORT:-18898}" ;;
    B) port="${V5_EGRESS_SLOT_B_PORT:-18899}" ;;
    *) return 79 ;;
  esac
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:$port/internal/v5/egress-slot-health" 2>/dev/null)" || return 79
  jq -e --arg s "$active" '.ok==true and .slot==$s and .listenMode=="sd_activation"' <<<"$body" >/dev/null || return 79
  (( busy == 0 )) || return 75
}

selfhost_capacity_relay() {
  local slot other unit inst sock state raw
  slot="$(remote_relay_active_symlink_slot)" || return 79
  [[ "$(remote_relay_read_state_slot)" == "$slot" ]] || return 79
  sock="$(remote_relay_slot_sock "$slot")" || return 79
  [[ "$V5_REMOTE_RELAY_ACTIVE_SOCK" -ef "$sock" ]] || return 79
  unit="$(remote_relay_slot_unit "$slot")" || return 79
  [[ "$(selfhost_capacity_state "$unit")" == active ]] || return 79
  inst="$(remote_relay_probe_health "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$slot")" || return 79
  jq -e --arg s "$slot" --arg i "$inst" \
    '.migrated==true and .activeSlot==$s and .instanceId==$i and ($i|length)>0' \
    "$V5_REMOTE_RELAY_STATE_FILE" >/dev/null || return 79
  other="$(remote_relay_other_slot "$slot")" || return 79
  unit="$(remote_relay_slot_unit "$other")" || return 79
  state="$(selfhost_capacity_state "$unit")" || return 79
  case "$state" in
    inactive) return 0 ;;
    deactivating) return 75 ;;
    active)
      sock="$(remote_relay_slot_sock "$other")" || return 79
      raw="$(remote_relay_http "$sock" GET /healthz 2>/dev/null)" || return 79
      [[ "$raw" == 200$'\n'* ]] || return 79
      jq -e --arg s "$other" --arg i "$inst" \
        '.ok==true and .role=="remote-relay" and .slot==$s and .accepting==false and .draining==true
         and (.instanceId | type=="string" and length>0 and .!=$i)' \
        <<<"${raw#*$'\n'}" >/dev/null || return 79
      return 75 ;;
  esac
  return 79
}

# Use the cutover query's strict counts only: an unstarted desktop binding
# can block the flip even without a journal. Never release a binding here.
# A zero cannot replace the normal preflight and fenced recheck.
selfhost_capacity_journal() (
  local PG_DB=openclaude_v5_selfhost row binding journal
  local shape='^([0-9]+\|){3}([0-9]+)\|([0-9]+)\|[^|]*\|[0-9]+\|[0-9]+\|[^|]*\|[0-9]+$'
  if ! declare -F selfhost_query_tiered_idle_pg >/dev/null; then
    source "$SCRIPT_DIR/v5-selfhost-dual-slot-lib.sh" || return 79
  fi
  # Worker ticks do not source the deploy entry point.
  if ! declare -F psql_as_postgres >/dev/null; then
    psql_as_postgres() { sudo -u postgres psql -X -v ON_ERROR_STOP=1 "$@"; }
  fi
  row="$(selfhost_query_tiered_idle_pg)" || return 79
  [[ "$row" != *$'\n'* && "$row" =~ $shape ]] || return 79
  binding="${BASH_REMATCH[2]}"
  journal="${BASH_REMATCH[3]}"
  if [[ "$journal" != 0 || "$binding" != 0 ]]; then
    echo "capacity: block_journal_strict=$journal remote_bind_strict=$binding; retain ride before live setup" >&2
    [[ "$journal" == 0 ]] || return 81
    return 82
  fi
  return 0
)

# OCV5-1570: a session may survive while a master-local request cannot.
# Probe only for an already prepared candidate, under deploy.lock. Never
# delay a cold build for short requests. This negative-only hint cannot
# replace the later readiness check, fence, or fenced recheck.
selfhost_capacity_master_requests() (
  local PG_DB=openclaude_v5_selfhost slot row raw count
  if ! declare -F selfhost_master_dual_slot_active >/dev/null; then
    source "$SCRIPT_DIR/v5-selfhost-dual-slot-lib.sh" || return 79
  fi
  if ! selfhost_master_dual_slot_active; then
    # No master slots on legacy hosts. A migrated installation whose
    # frontdoor is down is not a legacy host.
    [[ ! -e "$V5_FRONTDOOR_STATE_FILE" && ! -L "$V5_FRONTDOOR_STATE_FILE" &&
       ! -e "$V5_FRONTDOOR_CONTROL_SOCKET" && ! -L "$V5_FRONTDOOR_CONTROL_SOCKET" ]] || return 79
    return 0
  fi
  slot="$(selfhost_frontdoor_read_slot)" || return 79
  [[ "$slot" == A || "$slot" == B ]] || return 79
  if ! declare -F psql_as_postgres >/dev/null; then
    psql_as_postgres() { sudo -u postgres psql -X -v ON_ERROR_STOP=1 "$@"; }
  fi
  row="$(selfhost_deploy_state_read)" || return 79
  [[ "$row" != *$'\n'* && "$row" == "$slot|$slot|$slot|stable|"* ]] || return 79
  raw="$(selfhost_priv_control_call "$slot" GET /internal/v5/cutover-readiness)" || return 79
  [[ "$raw" == 200$'\n'* ]] || return 79
  count="$(jq -ser --arg slot "$slot" '
    select(length==1) | .[0] | select(.ok==true and .slot==$slot and .role=="leader"
      and .vipOwner==true and .fencing==false) | .nonSurvivableInFlight
    | select(type=="number" and isfinite and .>=0 and floor==.)' <<<"${raw#*$'\n'}")" || return 79
  [[ "$count" == 0 ]] && return 0
  echo "capacity: master=$slot nonSurvivableInFlight=$count; keep prepared candidate before live setup" >&2
  return 83
)

selfhost_flip_capacity() {
  local lock="${V5_DUAL_SLOT_RECOVERY_LOCK:-${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-/var/lib/openclaude-v5-selfhost/dual-slot-recovery-required.json}}"
  local root="${MASTER_LIVE_LINK:-/opt/openclaude/openclaude-v5-selfhost-live}" e=0 r=0
  if [[ -e "$lock" || -L "$lock" ]]; then echo 'capacity: dual-slot recovery lock' >&2; return 79; fi
  # The inaugural cutover from worktree units has no predecessor. A broken
  # symlink, or a migrated installation missing its live tree, is not bootstrap.
  if [[ ! -e "$root" && ! -L "$root" && ! -e "$V5_REMOTE_RELAY_STATE_FILE" && ! -L "$V5_REMOTE_RELAY_ACTIVE_SOCK" ]]; then
    [[ "${MODE:-}" == cutover ]] && return 0
    return 79
  fi
  # Once bootstrapped, missing or partially readable unit templates cannot
  # prove absence of running services. Never admit a damaged live tree.
  [[ -f "$root/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service" &&
     -f "$root/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket" &&
     -f "$root/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL" ]] || return 79
  selfhost_capacity_egress || e=$?
  selfhost_capacity_relay || r=$?
  if (( e || r )); then
    echo "capacity: egress=$e remote-relay=$r (75=draining, 79=unverified)" >&2
    (( (e==0 || e==75) && (r==0 || r==75) )) || return 79
    return 75
  fi
  if [[ "${1:-}" == check-journal ]]; then selfhost_capacity_journal || return "$?"; fi
  return 0
}

# OCV5-1272: admission hint only. Under the worker's short deploy lock,
# check the exact same filesystem floor as L0, without walking the live tree.
# No receipt pruning, Docker access, artifact lock wait or build here.
selfhost_build_space() (
  local tip="$1" tree f rc hold=0
  local master="${MASTER_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}"
  local runtime="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5-selfhost/runtime-releases}"
  local platform="${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5-selfhost/platform}"
  local receipts="${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}"
  [[ "$tip" =~ ^[0-9a-f]{40}$ ]] || return 79
  source "$SCRIPT_DIR/lib/v5-release-preflight.sh" || return 79
  rpf_reset
  rpf_check_disk "$RPF_MIN_FREE_KB" "" "$master" "$runtime" "${TMPDIR:-/tmp}" || return 79
  if rpf_failed; then
    hold=78
  else
    # A cold train would sit on the host reservation waiting for this
    # same mutex, then poison its tip after 900s (train 1874). A real
    # conflict is a queue condition, not a failed build. Never create a
    # lock file or retain a descriptor. The executor still checks again.
    for f in "${MASTER_GATE_TEST_LOCK_DIR:-/var/lock}"/oc-test-*.lock; do
      [[ -f "$f" && ! -L "$f" ]] || continue
      rc=0
      { flock -n -E 75 7 7<"$f"; } 2>/dev/null || rc=$?
      if [[ "$rc" == 75 ]]; then hold=77; break; fi
    done
  fi
  [[ "$hold" != 0 ]] || return 0
  # A sealed retry is not a cold build. Require the same SHA, git tree and
  # trusted artifact markers. The executor still rechecks actual image,
  # options and full digests; on a cache miss its original L0 remains mandatory.
  if [[ -f "$receipts/$tip.json" && ! -L "$receipts/$tip.json" ]] &&
     tree="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse --verify "$tip^{tree}")" &&
     python3 "$SCRIPT_DIR/lib/v5-selfhost-prepared.py" probe "$receipts" "$tip" \
       "$tree" "$master" "$runtime" "$platform/bundles"; then
    return 0
  fi
  if [[ "$hold" == 77 ]]; then
    echo "capacity: test mutex held: ${f##*/}; defer cold build" >&2
    return 77
  fi
  rpf_report >&2 || :
  return 78
)

# Existing schema only has 'failed' as a non-committed terminal. Keep the
# executor row for accounting but never emit train-failed (same-tip poison).
# Only a still-owned, non-mutating split prepare may yield this way.
selfhost_capacity_defer() {
  local sha="$1" now written owner_guard reason='deferred: auxiliary slot draining'
  if [[ "${2:-}" == 81 ]]; then reason='deferred: strict journal pending'; fi
  if [[ "${2:-}" == 82 ]]; then reason='deferred: strict remote binding pending'; fi
  if [[ "${2:-}" == 83 ]]; then reason='deferred: master requests in flight'; fi
  [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 && "${CUTOVER_MUTATED:-0}" == 0 &&
     "${LEASE_TRAIN_ACTIVE:-0}" == 1 && "$sha" == "$LEASE_TARGET_SHA" ]] || return 79
  lease_valid_sha "$sha" && lease_valid_train_id "$LEASE_TRAIN_ID" || return 79
  release_policy_lock_is_owned && release_policy_guard_owner || return 86
  release_policy_context_present && return 79
  [[ "${LEASE_CAPACITY_OWNER:-}" =~ ^worker:[1-9][0-9]*$ ]] || return 86
  owner_guard="json_type(COALESCE(evidence_json,'{}'),'$.releasePolicyOwner') IS NULL"
  if release_policy_enabled; then
    [[ "$RELEASE_POLICY_NONCE" =~ ^[a-f0-9]{32}$ ]] || return 86
    owner_guard="json_extract(evidence_json,'$.releasePolicyOwner.nonce')='$RELEASE_POLICY_NONCE'"
  fi
  now="$(lease_now)" || return 79
  written="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE train SET status='failed',reason='$reason',
  finished_at='$now',updated_at='$now',
  evidence_json=json_set(COALESCE(evidence_json,'{}'),'$.capacityDeferred',json('true'))
 WHERE resource='deploy:selfhost' AND id='$LEASE_TRAIN_ID' AND target_sha='$sha'
   AND executor_pid=$$ AND status='building' AND finished_at IS NULL AND rel_path IS NULL
   AND owner='$LEASE_CAPACITY_OWNER' AND $owner_guard AND json_type(COALESCE(evidence_json,'{}'))='object';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$LEASE_TRAIN_ID','train-capacity-deferred','deploy:$$','before live setup; rides retained','$now'
 WHERE changes()=1;
SELECT changes();
COMMIT;
SQL
)" || return 86
  [[ "$written" == 1 ]] || return 86
  LEASE_TRAIN_ACTIVE=0
  lease_notice_train_progress "$LEASE_TRAIN_ID" "$sha" train-deferred ||
    echo "capacity: deferred notice unavailable; rides retained" >&2
  echo "capacity: $LEASE_TRAIN_ID deferred; registered rides retained" >&2
}

selfhost_require_flip_capacity() {
  local rc=0 check=slots
  [[ "$DRY" != 1 ]] || return 0
  if [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 && "${LEASE_TRAIN_ACTIVE:-0}" == 1 &&
        "${CUTOVER_ROLLBACK:-0}" != 1 && "${LEASE_CAPACITY_OWNER:-}" == worker:* ]]; then
    check=check-journal
  fi
  selfhost_flip_capacity "$check" || rc=$?
  if [[ "$rc" == 0 && "$check" == check-journal ]]; then
    selfhost_capacity_master_requests || rc=$?
  fi
  if [[ "$rc" =~ ^(75|81|82|83)$ && "${SELFHOST_SPLIT_PREPARED:-0}" == 1 && "${LEASE_TRAIN_ACTIVE:-0}" == 1 ]]; then
    selfhost_capacity_defer "$1" "$rc" || return $?
    # Only the owned SQLite CAS above may mark this a temporary deferral.
    return 75
  fi
  return "$rc"
}
