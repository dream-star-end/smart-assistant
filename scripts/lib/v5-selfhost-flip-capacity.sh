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
  # A unit reload cannot remove an old binary's JS force-exit timer. On the
  # first upgrade, use the existing private probe to protect its live streams.
  # Subsequent natural drains never need an idle slot *before* flipping.
  local safe
  safe="$(jq -ser --arg s "$active" '
    select(length==1) | .[0] | select(.ok==true and .slot==$s and .listenMode=="sd_activation")
    | if .responseDrain=="selfhost-v1" and .naturalDrain!=true then
        .inflight | select(type=="number" and isfinite and floor==. and .>=0)
        | if .>0 then "legacy-busy" else "ok" end
      else "ok" end' <<<"$body")" || return 79
  if [[ "$safe" == legacy-busy ]]; then
    echo "capacity: egress=$active has in-flight streams and a legacy exit timer; retain ride" >&2
    return 75
  fi
  [[ "$safe" == ok ]] || return 79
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

# A verified, already-prepared master can run independently of an older
# draining service ONLY if the accepting service won't need to change at
# all. These flags are internal to this deploy, never operator overrides.
SELFHOST_SHARE_DRAIN_EGRESS=0
SELFHOST_SHARE_DRAIN_RELAY=0
selfhost_share_unchanged() {
  local e="$1" r="$2" tip="${3:-}" CAND_REL="" image image_id tree doc receipts
  local env_file="${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}"
  [[ "${CUTOVER_ROLLBACK:-0}" != 1 && "${HOTCFG_SAGA_ROLLING_BACK:-0}" != 1 &&
     "${CUTOVER_COMPENSATING:-0}" != 1 && "${RELEASE_POLICY_MODE:-}" != user-impact-only ]] || return 1
  if [[ -n "$tip" ]]; then
    # Worker hint only. Never source candidate code or use a marker from an
    # older tip. The executor repeats the real seal + digest and live probes.
    receipts="${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}"
    [[ "$tip" =~ ^[0-9a-f]{40}$ && -f "$receipts/$tip.json" ]] || return 1
    [[ "$(lease_sql "SELECT count(*) FROM lease WHERE resource='deploy:selfhost' AND status='registered'
      AND json_type(result_json,'$.request.releasePolicy') IS NOT NULL;")" == 0 ]] || return 1
    tree="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse --verify "$tip^{tree}")" || return 1
    doc="$(python3 "$SCRIPT_DIR/lib/v5-selfhost-prepared.py" probe-aux "$receipts" "$tip" "$tree" \
      "${MASTER_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}" \
      "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5-selfhost/runtime-releases}" \
      "${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5-selfhost/platform}/bundles")" || return 1
    CAND_REL="$(jq -er .master.path <<<"$doc")" || return 1
    image="$(jq -er .image <<<"$doc")" || return 1
    image_id="$(jq -er .imageId <<<"$doc")" || return 1
  else
    [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 && "${LEASE_TRAIN_ACTIVE:-0}" == 1 &&
       "${CUTOVER_JOINT:-0}" == 1 && "${LEASE_CAPACITY_OWNER:-}" == worker:* &&
       -n "${BUILT_MASTER_RELEASE:-}" && "$BUILT_MASTER_RELEASE" == "${CUTOVER_REL:-}" ]] || return 1
    CAND_REL="$BUILT_MASTER_RELEASE"
    image="${RUNTIME_IMAGE:-}"; image_id="${RUNTIME_IMAGE_ID:-}"
  fi
  [[ -d "$CAND_REL" && ! -L "$CAND_REL" && -n "$image" && "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  # v2 verifies all non-mount bytes at launch. Image inputs MUST also be
  # unchanged in the pending tuple, not only in the pre-flip environment.
  grep -Fxq -- "OC_RUNTIME_IMAGE=$image" "$env_file" &&
    grep -Fxq -- "OC_RUNTIME_IMAGE_ID=$image_id" "$env_file" || return 1
  if [[ "$e" == 75 ]]; then
    grep -Fxq 'UnsetEnvironment=OC_PLATFORM_BUNDLE' "$CAND_REL/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service" || return 1
    SELFHOST_SHARE_DRAIN_EGRESS=1 v5_selfhost_should_skip_egress_flip || return 1
  fi
  if [[ "$r" == 75 ]]; then
    grep -Fxq 'UnsetEnvironment=OC_PLATFORM_BUNDLE' "$CAND_REL/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL" || return 1
    SELFHOST_SHARE_DRAIN_RELAY=1 v5_selfhost_should_skip_remote_relay_flip || return 1
  fi
  [[ "$e" != 75 ]] || SELFHOST_SHARE_DRAIN_EGRESS=1
  [[ "$r" != 75 ]] || SELFHOST_SHARE_DRAIN_RELAY=1
  return 0
}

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
    selfhost_share_unchanged "$e" "$r" "${2:-}" || return 75
    echo "capacity: retaining unchanged accepting service; draining peer untouched" >&2
  fi
  if [[ "${1:-}" == check-journal ]]; then selfhost_capacity_journal || return "$?"; fi
  return 0
}

# OCV5-1272: admission hint only. Under the worker's short deploy lock,
# check the exact same filesystem floor as L0, without walking the live tree.
# No receipt pruning, Docker access, artifact lock wait or build here.
selfhost_build_space() (
  local tip="$1" tree busy hold=0
  local artifact="${OC_V5_SELFHOST_PREPARE_LOCK:-/run/openclaude-v5-selfhost/prepare.lock}"
  local guard="${LEASE_DEPLOY_LOCK:-/run/openclaude-v5-selfhost/deploy.lock}.prewarm" rc=0
  local master="${MASTER_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}"
  local runtime="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5-selfhost/runtime-releases}"
  local platform="${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5-selfhost/platform}"
  local receipts="${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}"
  [[ "$tip" =~ ^[0-9a-f]{40}$ ]] || return 79
  # The ordinary prewarmer itself owns prepare.lock and may cause load.
  # Let the existing prewarm_quiesce deal with it instead of waiting on it.
  if [[ -f "$guard" && ! -L "$guard" ]]; then
    { flock -n -E 75 7 7<"$guard"; } 2>/dev/null || rc=$?
    [[ "$rc" == 0 || "$rc" == 75 ]] || return 79
  fi
  if [[ "$rc" == 0 && ( -e "$artifact" || -L "$artifact" ) ]]; then
    [[ -f "$artifact" && ! -L "$artifact" ]] || return 79
    { flock -n -E 75 7 7<"$artifact"; } 2>/dev/null || rc=$?
    if [[ "$rc" == 75 ]]; then
      echo 'capacity: artifact writer is still active; defer prepare/flip' >&2
      return 80
    fi
    [[ "$rc" == 0 ]] || return 79
  fi
  source "$SCRIPT_DIR/lib/v5-release-preflight.sh" || return 79
  rpf_reset
  rpf_check_disk "$RPF_MIN_FREE_KB" "" "$master" "$runtime" "${TMPDIR:-/tmp}" || return 79
  if rpf_failed; then
    hold=78
  else
    # Same cold-admission checks as the builder: a real npm test parent
    # can be busy without holding a test mutex or a host-command slot.
    source "$SCRIPT_DIR/lib/master-release/01-staging-and-artifact.sh" || return 79
    local MASTER_GATE_ADMISSION_BUDGET=0
    busy="$(master_gate_busy_reason)" || return 79
    case "$busy" in
      '') ;;
      *load1=unreadable*) hold=79 ;;
      *test-mutex:*) hold=77 ;;
      *pid[0-9]*:*) hold=76 ;;
      load1=*) if [[ "$rc" == 0 ]]; then hold=80; fi ;;
      *) hold=79 ;;
    esac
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
  if [[ "$hold" != 78 ]]; then
    echo "capacity: cold build deferred: $busy" >&2
    return "$hold"
  fi
  rpf_report >&2 || :
  return 78
)

# Existing schema only has 'failed' as a non-committed terminal. Keep the
# executor row for accounting but never emit train-failed (same-tip poison).
# Only a still-owned, non-mutating split prepare may yield this way.
selfhost_prepare_defer_guard() {
  # No policy owner exists before selfhost_prepared_enter_flip. Require
  # the exact worker, stage and real kernel lock, not just an exit code.
  [[ "$BASHPID" == "$$" && "${MODE:-}" == deploy && "${PLATFORM_FROM_HEAD:-0}" == 1 &&
     "${DRY:-1}" == 0 && "${CUTOVER_ROLLBACK:-0}" == 0 && "${SELFHOST_SPLIT_PREPARED:-}" == 0 &&
     "${OC_V5_LEASE_TRAIN_ID:-}" == "$LEASE_TRAIN_ID" && "${RELEASE_POLICY_MODE:-}" == "" &&
     -f "${SELFHOST_PREPARE_LOCK:-}" && ! -L "$SELFHOST_PREPARE_LOCK" &&
     "$SELFHOST_PREPARE_LOCK" -ef /proc/$$/fd/9 ]] || return 79
  case "$1" in
    host-idle)
      [[ "$SELFHOST_PREPARE_HELD" == 1 && ! -e /proc/$$/fd/8 ]] &&
        grep -Eq '^lock:.*FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE' "/proc/$$/fdinfo/9" || return 86 ;;
    prepare-lock) [[ "${2:-}" == 75 && "$SELFHOST_PREPARE_HELD" == 0 && ! -e /proc/$$/fd/8 ]] || return 86 ;;
    flip-lock) [[ "${2:-}" == 75 && "$SELFHOST_PREPARE_HELD" == 0 ]] && release_policy_lock_is_owned || return 86 ;;
    *) return 79 ;;
  esac
}

selfhost_capacity_defer() {
  local sha="$1" now written owner_guard reason='deferred: auxiliary slot draining'
  if [[ "${2:-}" == 81 ]]; then reason='deferred: strict journal pending'; fi
  if [[ "${2:-}" == 82 ]]; then reason='deferred: strict remote binding pending'; fi
  if [[ "${2:-}" == 83 ]]; then reason='deferred: master requests in flight'; fi
  [[ "${CUTOVER_MUTATED:-0}" == 0 &&
     "${LEASE_TRAIN_ACTIVE:-0}" == 1 && "$sha" == "$LEASE_TARGET_SHA" ]] || return 79
  lease_valid_sha "$sha" && lease_valid_train_id "$LEASE_TRAIN_ID" || return 79
  case "${2:-}" in
    host-idle|prepare-lock|flip-lock)
      selfhost_prepare_defer_guard "$2" "${3:-}" || return "$?"
      reason="deferred: resource busy ($2)" ;;
    *)
      [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 ]] || return 79
      release_policy_lock_is_owned && release_policy_guard_owner || return 86 ;;
  esac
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
