# shellcheck shell=bash
FLEET_BRIDGE_PIN=""

# Compensation is not a new admission. Only attest a bridge already recorded
# by deploy_state, never the candidate. Recheck both the sealed tree and the
# live database below; a forward queue pin cannot be substituted during abort.
_fleet_bridge_recovery_pin() {
  local metadata="$1" phase="$2" active="$3" previous="$4" cand="$5" cand_release="$6"
  local target proof kind source
  [[ "$DRY" == 0 && "${MUTATION_LEASE_BYPASSED:-1}" == 0 && "${MUTATION_LEASE_ACTIVE:-0}" == 1 &&
     "${ALLOW_LEGACY_MANIFEST_MISSING:-0}" == 0 && -n "$active" ]] || return 1
  assert_mutation_lease_alive fleet-bridge-recovery >&2 || return 1
  case "$phase:$MODE" in
    aborting:abort|aborting:recover|aborting:deploy)
      [[ -n "$cand" && -n "$cand_release" && "$cand_release" != "$active" ]] || return 1
      target="$active" ;;
    stable:recover|stable:rollback)
      [[ -z "$cand$cand_release" ]] || return 1
      target="$active"
      if [[ "$metadata" != "$active/deploy/v5/release-metadata.json" ]]; then
        # Only a rollback between the two separately built copies of this
        # exact bridge can require the pre-Contract proof for the predecessor.
        [[ -n "$previous" && "$previous" != "$active" ]] || return 1
        target="$previous"
      fi ;;
    *) return 1 ;;
  esac
  [[ "$metadata" == "$target/deploy/v5/release-metadata.json" ]] || return 1
  proof="$(release_marker_probe "$active")" || return 1
  IFS=$'\t' read -r kind source _ <<<"$proof"
  [[ "$kind" == strong && "$source" =~ ^[0-9a-f]{40}$ ]] || return 1
  # The target's own marker and metadata must also match this exact source.
  printf '%s\n' "$source"
}

# Temporary second, positive eligibility proof. Never called on an SSH/DB error.
assert_desktop_fleet_bridge() {
  local metadata="$1" location="$2" csv="$3" pin ledger sql64 dir proof kind source result
  local row phase active candidate candidate_release previous recovery=0
  [[ "$ALLOW_UNVERIFIED_CI" == 0 && -z "${RESUME_BUILT_RELEASE:-}" && -z "${EMERGENCY_INCIDENT:-}" ]] || return 1
  row="$(ds_read_row)" || return 1
  IFS='|' read -r _ phase _ candidate active candidate_release _ _ _ _ _ _ _ previous <<<"$row"
  if [[ "$MODE" == deploy && "$phase" == stable ]]; then
    [[ "${REQUIRE_DUAL_SLOT:-0}" == 1 && "$WITH_DIST" == 1 && "$RESTART_EGRESS" == 1 &&
       -n "${OC_V5_RELEASE_QUEUE_ID:-}" && -z "$candidate$candidate_release" && -n "$active" ]] || return 1
    commercial_graceful_drain_cutover_enabled || return 1
    "$RELEASE_QUEUE_SCRIPT" assert --id "$OC_V5_RELEASE_QUEUE_ID" >&2 || return 1
    pin="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID")" || return 1
    [[ "$pin" =~ ^[0-9a-f]{40}$ && "$pin" == "$(git -C "$REPO_ROOT" rev-parse HEAD)" ]] || return 1
  else
    [[ "$location" == remote ]] || return 1
    pin="$(_fleet_bridge_recovery_pin "$metadata" "$phase" "$active" "$previous" "$candidate" "$candidate_release")" || return 1
    recovery=1
  fi
  proof="$(release_marker_probe "$active")" || return 1
  IFS=$'\t' read -r kind source _ <<<"$proof"
  # Allow a second separately queued build of the same protected bridge to
  # establish a compatible previous_active_release before retiring indexes.
  [[ "$kind" == strong && ( "$source" == 0652508cb096eeea317772e0eba8df1127a7af39 ||
     "$source" == "$pin" ) ]] || return 1
  assert_release_metadata_matches_commit "$active" "$source" || return 1
  case "$location" in
    local)
      [[ "$metadata" == "$RELEASE_METADATA" ]] || return 1
      assert_clean_source_tree || return 1
      ;;
    remote)
      dir="${metadata%/deploy/v5/release-metadata.json}"
      proof="$(release_marker_probe "$dir")" || return 1
      IFS=$'\t' read -r kind source _ <<<"$proof"
      [[ "$kind" == strong && "$source" == "$pin" ]] || return 1
      assert_release_metadata_matches_commit "$dir" "$pin" || return 1
      ;;
    *) return 1 ;;
  esac
  ledger="$(cd "$REPO_ROOT" && node scripts/lib/v5-desktop-fleet-bridge.mjs "$pin" "$csv")" || return 1
  [[ "$ledger" =~ ^[a-z0-9_,]+$ ]] || return 1
  sql64="$(git -C "$REPO_ROOT" show "$pin:scripts/lib/v5-desktop-fleet-bridge.sql" | base64 -w0)" || return 1
  [[ -n "$sql64" ]] || return 1
  result="$(ssh "$KL_HOST" bash -s -- "$V5_ENV" "$ledger" "$sql64" <<'REMOTE'
set -euo pipefail
url="$(grep '^DATABASE_URL=' "$1" | tail -n 1 | cut -d= -f2-)"
[[ -n "$url" ]] || exit 1
{
  echo 'BEGIN READ ONLY; PREPARE fleet_bridge(text) AS'
  printf '%s' "$3" | base64 -d
  echo
  echo "EXECUTE fleet_bridge(:'ledger'); COMMIT;"
} | psql "$url" -XqAt -v ON_ERROR_STOP=1 -v ledger="$2"
REMOTE
  )" || return 1
  [[ "$result" == t ]] || return 1
  if [[ "$recovery" == 0 ]]; then FLEET_BRIDGE_PIN="$pin"; fi
  echo "  ✓ OCV5-1453: exact bridge pin $pin; verified 386 ledger rows, six unique indexes, Contract absent"
}
