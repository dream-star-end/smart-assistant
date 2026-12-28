# shellcheck shell=bash
# Strict master + egress activation stays reversible until Step 7. The operation
# tag survives process death. A missing or stale ready row is never a waiver.
strict_egress_has_flow() {
  case "${DS_operation_id:-}" in
    p3-deploy-bg-rt-joint-flow-*|p3-deploy-bg-joint-flow-*) return 0 ;;
    *) return 1 ;;
  esac
}

strict_egress_required() {
  case "${DS_operation_id:-}" in
    p3-deploy-bg-rt-joint-*|p3-deploy-bg-joint-*) return 0 ;;
    *) return 1 ;;
  esac
}

_strict_egress_record() { # <target> <generation> -> predecessor|status
  local target="$1" gen="$2" row actual prev status
  local pattern='^/opt/openclaude/openclaude-v5-releases/rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$'
  strict_egress_required || return 1
  [[ "$target" =~ $pattern && "$gen" =~ ^[1-9][0-9]*$ && "$gen" == "$DS_generation" &&
     "${MUTATION_LEASE_BYPASSED:-1}" == 0 && "${MUTATION_LEASE_ACTIVE:-0}" == 1 ]] || return 1
  row="$(ds_exec <<SQL
SELECT release_id || '|' || predecessor_release || '|' || status
  FROM release_egress_transitions WHERE generation=$gen;
SQL
)" || return 1
  IFS='|' read -r actual prev status <<< "$row"
  [[ "$row" == "$target|$prev|$status" && "$actual" == "$target" && "$prev" =~ $pattern &&
     "$prev" != "$target" && ( "$status" == ready || "$status" == active ||
       ( "$status" == rolled_back && "$DS_phase" == aborting && "$DS_transition_step" == 3 &&
         "$target" == "$DS_candidate_release" ) ) ]] || return 1
  assert_release_marker "$target" egress >&2 || return 1
  assert_release_marker "$prev" egress >&2 || return 1
  if strict_egress_has_flow; then
    studio_flow_egress_checkpoint "$target" "$prev" >&2 || return 1
  fi
  printf '%s|%s\n' "$prev" "$status"
}

strict_egress_transport() {
  local expected="$1"
  [[ "$expected" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$ ]] || return 1
  ssh "$KL_HOST" bash -s -- "$expected" <<'REMOTE'
set -euo pipefail
[[ "$(readlink -e /opt/openclaude/openclaude-v5-egress)" == "$1" ]] || exit 1
state() { systemctl is-active "$1" 2>/dev/null || true; }
[[ "$(state openclaude-v5-egress.service)" =~ ^(inactive|failed|unknown)$ ]] || exit 1
n=0
for slot in A B; do
  unit="openclaude-v5-egress@$slot"
  case "$(state "$unit.service")" in
    active)
      [[ "$(state "$unit.socket")" == active ]] || exit 1
      pid="$(systemctl show --value -p MainPID "$unit.service")"
      [[ "$pid" =~ ^[1-9][0-9]*$ && "$(readlink -e "/proc/$pid/cwd")" == "$1" ]] || exit 1
      n=$((n+1)) ;;
    deactivating|failed|inactive) [[ "$(state "$unit.socket")" =~ ^(inactive|failed)$ ]] || exit 1 ;;
    *) exit 1 ;;
  esac
done
[[ "$n" == 1 ]]
REMOTE
}

_strict_egress_live() {
  local expected="$1"
  strict_egress_transport "$expected" || return 1
  [[ "$(egress_running_cwd)" == "$expected" ]] || return 1
  wait_for_egress_release_ready "$expected" 1 30 || return 1
  [[ "$(current_egress_release)" == "$expected" ]]
}

strict_egress_precommit() { # <candidate slot> <target release> <generation>
  local cand="$1" target="$2" gen="$3" record prev current
  [[ "$DS_phase" == finalizing && "$DS_transition_step" == 6 &&
     "$cand" =~ ^[AB]$ && "$DS_candidate_slot" == "$cand" && "$DS_active_slot" != "$cand" &&
     "$DS_candidate_release" == "$target" && "$DS_desired_leader_slot" == "$cand" &&
     "$DS_desired_control_slot" == "$cand" ]] || return 1
  record="$(_strict_egress_record "$target" "$gen")" || return 1
  prev="${record%|*}"
  [[ "$record" == "$prev|ready" ]] || return 1
  # A recovery process may have captured the new cwd. The recorded predecessor
  # is authoritative; on the original deploy it must match the captured one.
  [[ "$MODE" != deploy || "$prev" == "${CAPTURED_EGRESS_PREDECESSOR:-}" ]] || return 1
  verify_slot_running_release "$DS_active_slot" "$DS_active_release" || return 1
  verify_slot_running_release "$cand" "$target" || return 1
  assert_mutation_lease_alive strict-egress-precommit || return 86
  current="$(current_egress_release)" || return 1
  if [[ "$current" == "$prev" ]]; then
    activate_egress_release "$target" "$prev" || return $?
  elif [[ "$current" != "$target" ]]; then
    return 1
  fi
  _strict_egress_live "$target" || return 1
  local ACTIVE_SLOT="$cand" ACTIVE_PORT ACTIVE_UNIT ACTIVE_SRC
  ACTIVE_PORT="$(slot_port "$cand")" || return 1
  ACTIVE_UNIT="$(slot_unit "$cand")" || return 1
  ACTIVE_SRC="$(slot_src "$cand")" || return 1
  smoke "$ACTIVE_PORT" || return 1
  minimum_functional_core deploy "$target" "$ACTIVE_PORT" || return 1
  dist_handshake_smoke "$ACTIVE_PORT" || return 1
  verify_public_surface deploy || return 1
  verify_slot_running_release "$cand" "$target" || return 1
  _strict_egress_live "$target" || return 1
  assert_mutation_lease_alive strict-egress-before-stable || return 86
}

strict_egress_restore() { # restore before moving the public route back
  local target="$1" gen="$2" record prev current
  [[ ( "$DS_phase" == finalizing || "$DS_phase" == aborting ) &&
     "$target" == "$DS_candidate_release" ]] || return 1
  record="$(_strict_egress_record "$target" "$gen")" || return 1
  prev="${record%|*}"
  [[ "$record" == "$prev|ready" || "$record" == "$prev|rolled_back" ]] || return 1
  assert_mutation_lease_alive strict-egress-restore || return 86
  current="$(current_egress_release)" || return 1
  if [[ "$current" == "$target" ]]; then
    [[ "$record" == "$prev|ready" ]] || return 1
    activate_egress_release "$prev" "$target" || return $?
  elif [[ "$current" != "$prev" ]]; then
    return 1
  fi
  _strict_egress_live "$prev" || return 1
  assert_mutation_lease_alive strict-egress-restored || return 86
}

# Preserve the joint operation identity until its receipt is durable. If the
# process dies before abort step 4, re-check both services and the PG tuple.
strict_egress_abort_receipt() {
  local target="$DS_candidate_release" gen="$DS_generation" record prev count unit
  [[ "$DS_phase" == aborting && "$DS_transition_step" == 3 &&
     "$DS_active_slot" =~ ^[AB]$ && "$DS_candidate_slot" =~ ^[AB]$ &&
     "$DS_active_slot" != "$DS_candidate_slot" &&
     "$DS_desired_leader_slot" == "$DS_active_slot" &&
     "$DS_desired_control_slot" == "$DS_active_slot" ]] || return 1
  record="$(_strict_egress_record "$target" "$gen")" || return 1
  prev="${record%|*}"
  [[ "$record" == "$prev|ready" || "$record" == "$prev|rolled_back" ]] || return 1
  verify_slot_running_release "$DS_active_slot" "$DS_active_release" || return 1
  unit="$(slot_unit "$DS_candidate_slot")" || return 1
  [[ "$(ssh "$KL_HOST" "systemctl show --value -p ActiveState '$unit'")" == inactive ]] || return 1
  _strict_egress_live "$prev" || return 1
  assert_mutation_lease_alive strict-egress-abort-receipt || return 86
  count="$(ds_exec <<SQL
WITH matching AS (
 SELECT FROM deploy_state WHERE singleton AND generation=$gen AND phase='aborting'
   AND transition_step=3 AND operation_id='$(ds_lit "$DS_operation_id")'
   AND active_slot='$DS_active_slot' AND active_release='$(ds_lit "$DS_active_release")'
   AND candidate_slot='$DS_candidate_slot' AND candidate_release='$(ds_lit "$target")'
   AND desired_leader_slot=active_slot AND desired_control_slot=active_slot
), changed AS (
 UPDATE release_egress_transitions SET status='rolled_back', activated_at=NULL
 WHERE generation=$gen AND status='ready' AND release_id='$(ds_lit "$target")'
   AND predecessor_release='$(ds_lit "$prev")' AND EXISTS (SELECT FROM matching)
 RETURNING 1
) SELECT (SELECT count(*) FROM changed) + (SELECT count(*) FROM release_egress_transitions
 WHERE generation=$gen AND status='rolled_back' AND release_id='$(ds_lit "$target")'
   AND predecessor_release='$(ds_lit "$prev")' AND EXISTS (SELECT FROM matching));
SQL
)" || return 1
  [[ "$count" == 1 ]]
}

strict_egress_commit() { # after stable: evidence only, no second flip or restart
  local target="$1" gen="$2" record prev count
  [[ "$DS_phase" == stable && -z "$DS_candidate_slot$DS_candidate_release" &&
     "$target" == "$DS_active_release" && "$DS_active_slot" =~ ^[AB]$ ]] || return 1
  record="$(_strict_egress_record "$target" "$gen")" || return 1
  prev="${record%|*}"
  verify_slot_running_release "$DS_active_slot" "$target" || return 1
  _strict_egress_live "$target" || return 1
  assert_mutation_lease_alive strict-egress-commit || return 86
  [[ "$record" != "$prev|active" ]] || return 0
  count="$(ds_exec <<SQL
WITH changed AS (
 UPDATE release_egress_transitions SET status='active', activated_at=NOW()
 WHERE release_id='$(ds_lit "$target")' AND generation=$gen AND status='ready'
   AND predecessor_release='$(ds_lit "$prev")' AND EXISTS (
     SELECT FROM deploy_state WHERE singleton AND generation=$gen AND phase='stable'
       AND active_slot='$DS_active_slot' AND active_release='$(ds_lit "$target")'
       AND candidate_slot IS NULL AND candidate_release IS NULL
       AND operation_id='$(ds_lit "$DS_operation_id")')
 RETURNING 1
) SELECT count(*) FROM changed;
SQL
)" || return 1
  [[ "$count" == 1 ]]
}
