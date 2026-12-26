# shellcheck shell=bash
# One explicitly selected commercial rollout. The previous production artifact
# is the only rollback target, never a path or SHA supplied by an operator.
_studio_flow_product_scope() {
  ( cd "$REPO_ROOT" && python3 -I -B scripts/lib/v5-commercial-flow-scope.py "$@" )
}

# Derive the rollback identity from the verified commit, including on recover.
# Neither a CLI option, inherited flag nor a currently mounted slot can select it.
_studio_flow_predecessor() {
  local head previous
  head="$(git -C "$REPO_ROOT" --no-replace-objects rev-parse HEAD)" || return 1
  [[ "$head" =~ ^[0-9a-f]{40}$ && "${1:-$head}" == "$head" ]] || return 1
  previous="$(_studio_flow_product_scope predecessor "$head")" || return 1
  case "$previous" in
    ffb18a719efbfa92304d9efeb4e0210ab286eb65|39bec9f0916edf1cec6478b2508f9301fa9dab86) printf '%s\n' "$previous" ;;
    *) return 1 ;;
  esac
}

studio_flow_assert_scope() {
  local pin head
  [[ "${STUDIO_FLOW_ROLLOUT:-0}" == 1 && "$MODE" == deploy && "$DRY" == 0 &&
     "$WITH_DIST$RESTART_EGRESS$REQUIRE_DUAL_SLOT" == 111 &&
     "$KL_HOST" == kl-mirror && "$V5_ENV" == /etc/openclaude/commercial-v5.env &&
     "$PRODUCTION_MUTATION_LOCK" == /run/openclaude-v5/production-mutation.lock &&
     "$DEPLOY_LOCK" == /var/lock/oc-v5-deploy.lock &&
     -z "${OC_V5_DEPLOY_LOCK_FD:-}" && -n "${OC_V5_RELEASE_QUEUE_ID:-}" ]] || return 1
  assert_development_release_queue || return 1
  pin="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID")" || return 1
  head="$(git -C "$REPO_ROOT" rev-parse HEAD)" || return 1
  [[ "$pin" =~ ^[0-9a-f]{40}$ && "$head" == "$pin" ]] || return 1
  git -C "$REPO_ROOT" diff --quiet "$pin" -- || return 1
  _studio_flow_product_scope verify "$pin"
}

_studio_flow_worker() (
  # No nonce in argv or logs. Assemble a single stdin program directly from
  # the reviewed Git blobs. Only the target-specific digest crosses the CLI.
  set +x
  set -o pipefail
  local action="$1" slot="$2" release="$3" source="$4" tools="$5" digest result
  [[ "${MUTATION_ADMISSION_NONCE:-}" =~ ^[a-f0-9]{32}$ ]] || return 1
  digest="$(_studio_flow_product_scope bridge-digest "$source")" || return 1
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || return 1
  result="$(
    {
      printf 'FLOW_ADMISSION_NONCE = "%s"\n' "$MUTATION_ADMISSION_NONCE"
      git -C "$REPO_ROOT" --no-replace-objects show "$tools:scripts/lib/v5-commercial-flow-fence.py" || exit 1
      printf '\n'
      git -C "$REPO_ROOT" --no-replace-objects show "$tools:scripts/lib/commercial_flow_bridge.py" || exit 1
    } | ssh -o ControlMaster=no -o ControlPath=none "$KL_HOST" python3 -I -B - "$action" \
      --slot "$slot" --release "$release" --sha "$source" --digest "$digest" --generation "$DS_generation"
  )" || return 1
  # A zero exit with missing, concatenated or stale receipts is not proof.
  jq -es --arg action "$action" --arg slot "$slot" --arg sha "$source" \
    --arg digest "$digest" --argjson gen "$DS_generation" '
    length==1 and (.[0] |
      .action==$action and .slot==$slot and .generation==$gen and
      .sourceCommit==$sha and .digest==$digest and .bridgeVersion=="1.2-flow-pool" and
      (.pid|type=="number" and .>1 and floor==.) and
      (.invocation|test("^[0-9a-f]{32}$")) and
      (if $action=="preflight" then .outcome=="preflight"
       elif $action=="rollback" then (.outcome=="original-worker" or .outcome=="verified")
       else .outcome=="verified" end))' <<<"$result" >/dev/null || return 1
  jq -c '{action,outcome,slot,sourceCommit,digest,generation,bridgeVersion,pid,invocation}' <<<"$result"
)

studio_flow_transition() {
  local action="$1" slot="$2" release="$3" tools source
  local previous
  [[ "$DRY" == 0 && "$KL_HOST" == kl-mirror && "$slot" =~ ^[AB]$ &&
     "$release" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[0-9a-f]{7,40}-[0-9]{8}-[0-9]{6}$ &&
     "$DS_generation" =~ ^[1-9][0-9]*$ && "${MUTATION_LEASE_BYPASSED:-1}" == 0 &&
     "${MUTATION_LEASE_ACTIVE:-0}" == 1 && "${MUTATION_LANE_INFLIGHT_ACTIVE:-0}" == 1 ]] || return 1
  tools="$(git -C "$REPO_ROOT" rev-parse HEAD)" || return 1
  [[ "$tools" =~ ^[0-9a-f]{40}$ ]] || return 1
  previous="$(_studio_flow_predecessor "$tools")" || return 1
  if [[ "$previous" == 39bec9f0916edf1cec6478b2508f9301fa9dab86 ]]; then
    [[ "$DS_active_slot" == B ]] || return 1
    if [[ "$action" == refresh ]]; then
      _v5_image_verify_source "$DS_active_release" "$previous" || return 1
    fi
  fi
  case "$action:$DS_phase:$DS_transition_step" in
    preflight:stable:0)
      [[ "$slot" == "$DS_active_slot" && "$release" == "$DS_active_release" &&
         "$tools" == "$BUILT_RELEASE_SOURCE_COMMIT" && -z "$DS_candidate_slot$DS_candidate_release" ]] || return 1
      source="$previous" ;;
    refresh:finalizing:6|rollback:aborting:3)
      strict_egress_has_flow && strict_egress_required || return 1
      # --recover and --abort derive identity from durable state, not CLI flags.
      [[ "$DS_operation_id" == "$OP" && "$DS_active_slot" != "$DS_candidate_slot" ]] || return 1
      _v5_image_verify_source "$DS_candidate_release" "$tools" || return 1
      if [[ "$action" == refresh ]]; then
        [[ "$slot" == "$DS_candidate_slot" && "$release" == "$DS_candidate_release" ]] || return 1
        source="$tools"
      else
        [[ "$slot" == "$DS_active_slot" && "$release" == "$DS_active_release" ]] || return 1
        source="$previous"
      fi ;;
    *) return 1 ;;
  esac
  [[ "$slot" == "$DS_desired_leader_slot" && "$slot" == "$DS_desired_control_slot" ]] || return 1
  if [[ "$action" != refresh ]]; then
    _v5_image_verify_source "$release" "$source" || return 1
  fi
  verify_slot_running_release "$slot" "$release" || return 1
  LAST_CUTOVER_CAPABILITIES_JSON= commercial_assert_no_active_flow_jobs "$slot" || return 1
  assert_mutation_lease_alive "flow-$action" || return 86
  local rc=0
  _studio_flow_worker "$action" "$slot" "$release" "$source" "$tools" || rc=$?
  assert_mutation_lease_alive "flow-$action-receipt" || return 86
  return "$rc"
}

studio_flow_prepare() {
  local candidate="$1" prev="$2"
  studio_flow_assert_scope || return 1
  _v5_image_verify_pin "$BUILT_RELEASE_SOURCE_COMMIT" || return $?
  _v5_image_verify_source "$candidate" "$BUILT_RELEASE_SOURCE_COMMIT" || return 1
  ds_snapshot
  [[ "$DS_active_release" == "$prev" && "$DS_active_slot" == "$ACTIVE_SLOT" ]] || return 1
  studio_flow_transition preflight "$ACTIVE_SLOT" "$prev" || return $?
  v5_image_migration_apply "$candidate" || return $?
}

studio_flow_before_prewarm() {
  [[ "$1" == "$BUILT_RELEASE" && "$2" == "$DS_active_release" && "$DS_phase" == stable &&
     "$ACTIVE_SLOT" == "$DS_active_slot" && "$DS_lock_version" == "$ACTIVE_STATE_LOCK_VERSION" ]] || return 1
  studio_flow_assert_scope || return 1
  _v5_image_verify_pin "$BUILT_RELEASE_SOURCE_COMMIT" || return $?
  assert_repo_required_migrations || return 1
  assert_release_required_migrations "$1" || return 1
  LAST_CUTOVER_CAPABILITIES_JSON= commercial_assert_no_active_flow_jobs "$ACTIVE_SLOT" || return 1
}
