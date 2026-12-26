# shellcheck shell=bash
# Sourced by deploy-v5.sh. Sealed Studio batches, not a general AUTO_MIGRATE lane.
# The ordinary builder publishes and proves the *real* candidate before any
# database write. It does not activate a slot. No hand-made manifest or rsync.

_v5_image_require_lane() {
  [[ "${STUDIO_FLOW_ROLLOUT:-0}:${MODE:-}:${WITH_DIST:-0}:${RESTART_EGRESS:-0}:${REQUIRE_DUAL_SLOT:-0}" == 1:deploy:1:1:1 &&
     "${DRY:-1}" == 0 &&
     "${ALLOW_UNVERIFIED_CI:-0}" == 0 && "${OC_V5_SKIP_MUTATION_LEASE:-0}" == 0 &&
     -z "${OC_V5_DEPLOY_LOCK_FD:-}${RESUME_BUILT_RELEASE:-}${DEPLOY_STAGE:-}" &&
     "${KL_HOST:-}" == kl-mirror && "${V5_ENV:-}" == /etc/openclaude/commercial-v5.env &&
     "${RELEASES_ROOT:-}" == /opt/openclaude/openclaude-v5-releases ]] || {
    echo 'Image migration requires the explicit strict commercial joint rollout.' >&2
    return 1
  }
}

v5_image_migration_preflight() {
  local before after previous_sha
  _v5_image_require_lane || return 1
  previous_sha="$(_studio_flow_predecessor)" || return 1
  after="$(required_migrations_csv "$RELEASE_METADATA" local)" || return 1
  [[ "$after" == *,20261225014828_image_usage_three_inflight ]] || return 1
  # Use a subshell: a pre-lease deploy_state read must never seed the cache
  # later used by the ordinary locked deployment and its CAS.
  (
    ACTIVE_STATE_LOADED=0
    assert_no_rollout_in_progress || exit 1
    [[ "$ACTIVE_STATE_RELEASE" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[0-9a-f]+-[0-9]{8}-[0-9]{6}$ &&
       "$(bg_current_release "$ACTIVE_SRC")" == "$ACTIVE_STATE_RELEASE" ]] || exit 1
    before="$(required_migrations_csv "$ACTIVE_STATE_RELEASE/deploy/v5/release-metadata.json" remote)" || exit 1
    # The current release and every one of its previous migration gates
    # remain mandatory. No filtering of arbitrary missing entries.
    case "$previous_sha" in
      39bec9f0916edf1cec6478b2508f9301fa9dab86)
        # OCV5-1612 is already at capacity schema v395. No delta, even on a
        # recheck after the write lease is acquired. Never fall back to +1.
        [[ "$ACTIVE_SLOT" == B && -n "$before" && "$after" == "$before" ]] || exit 1
        _v5_image_verify_source "$ACTIVE_STATE_RELEASE" "$previous_sha" || exit 1 ;;
      ffb18a719efbfa92304d9efeb4e0210ab286eb65)
        [[ -n "$before" && "$after" == "$before,20261225014828_image_usage_three_inflight" ]] || {
          echo 'Migration delta is not exactly the approved image-capacity migration.' >&2
          exit 1
        } ;;
      *) exit 1 ;;
    esac
    assert_release_required_migrations "$ACTIVE_STATE_RELEASE" || exit 1
  )
}

_v5_image_verify_source() {
  local release="$1" expected="$2" proof kind source
  proof="$(release_marker_probe "$release")" || return 1
  IFS=$'\t' read -r kind source _ <<<"$proof"
  [[ "$kind" == strong && "$source" == "$expected" ]] || {
    echo 'Image migration: release source or strong marker mismatch.' >&2
    return 1
  }
  assert_release_metadata_matches_commit "$release" "$expected" || return 1
}

_v5_image_verify_pin() (
  set +x
  local source="$1" pinned head
  [[ -n "${OC_V5_RELEASE_QUEUE_ID:-}" && "$source" =~ ^[0-9a-f]{40}$ &&
     "${MUTATION_LEASE_ACTIVE:-0}:${MUTATION_LEASE_BYPASSED:-1}:${MUTATION_LANE_INFLIGHT_ACTIVE:-0}" == 1:0:1 &&
     "${MUTATION_DEPLOY_ID:-}" =~ ^[a-f0-9]{24}$ && "${MUTATION_ADMISSION_NONCE:-}" =~ ^[a-f0-9]{32}$ &&
     "${MUTATION_LANE_INFLIGHT_NONCE:-}" =~ ^[a-f0-9]{32}$ ]] || return 1
  assert_mutation_lease_alive image-migration || return 86
  assert_development_release_queue || return 1
  pinned="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID")" || return 1
  head="$(git -C "$REPO_ROOT" rev-parse HEAD)" || return 1
  [[ "$source" == "$head" && "$source" == "$pinned" ]] || return 1
  assert_ci_green_process_local "$source" image-migration || return 1
)

v5_image_migration_apply() {
  local candidate="${1:-}" source="${BUILT_RELEASE_SOURCE_COMMIT:-}" predecessor="${CAPTURED_RELEASE_PREDECESSOR:-}"
  local previous_sha receipt verify_only=false
  _v5_image_require_lane || return 1
  [[ "$candidate" == "${BUILT_RELEASE:-}" && "$candidate" != "$predecessor" &&
     "$candidate" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[0-9a-f]+-[0-9]{8}-[0-9]{6}$ &&
     "$predecessor" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[0-9a-f]+-[0-9]{8}-[0-9]{6}$ &&
     "$predecessor" == "$ACTIVE_STATE_RELEASE" && "$ACTIVE_STATE_LOCK_VERSION" =~ ^[1-9][0-9]*$ &&
     "$ACTIVE_SLOT" =~ ^[AB]$ ]] || return 1
  _v5_image_verify_pin "$source" || return $?
  previous_sha="$(_studio_flow_predecessor "$source")" || return 1
  if [[ "$previous_sha" == 39bec9f0916edf1cec6478b2508f9301fa9dab86 ]]; then
    [[ "$ACTIVE_SLOT" == B ]] || return 1
    verify_only=true
  fi
  v5_image_migration_preflight || return 1
  _v5_image_verify_source "$predecessor" "$previous_sha" || return 1
  _v5_image_verify_source "$candidate" "$source" || return 1
  _v5_image_verify_pin "$source" || return $?
  # The worker is inside the proven, immutable candidate. Bind to that
  # artifact's exact bytes and reuse the real mutation owner, not a second lease.
  receipt="$(ssh -T -o ControlMaster=no -o ControlPath=none "$KL_HOST" python3 -I -B \
    "$candidate/scripts/lib/v5-commercial-migration-prepare.py" "$source" "$predecessor" \
    "$ACTIVE_SLOT" "$ACTIVE_STATE_LOCK_VERSION" <<FENCE
$MUTATION_DEPLOY_ID
$MUTATION_ADMISSION_NONCE
$MUTATION_LANE_INFLIGHT_NONCE
FENCE
  )" || return $?
  jq -es --arg sha "$source" --arg slot "$ACTIVE_SLOT" --arg rev "$ACTIVE_STATE_LOCK_VERSION" --argjson verifyOnly "$verify_only" \
    'length==1 and (.[0] | .sourceCommit==$sha and .slot==$slot and .revision==$rev and
       .version=="20261225014828_image_usage_three_inflight" and .verified==true and
       (if $verifyOnly then .result=="already-applied" and has("backup") and .backup==null
        else .result=="already-applied" or (.result=="applied" and (.backup|test("^[a-f0-9]{64}$"))) end))' \
    <<<"$receipt" >/dev/null || return 1
  _v5_image_verify_pin "$source" || return $?
  assert_repo_required_migrations || return 1
  assert_release_required_migrations "$candidate" || return 1
  assert_0151_runtime_privileges || return 1
  echo '  ✓ Image-capacity migration verified; the predecessor still serves traffic.'
}
