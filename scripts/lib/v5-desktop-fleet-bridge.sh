# shellcheck shell=bash
FLEET_BRIDGE_PIN=""

# Temporary second, positive eligibility proof. Never called on an SSH/DB error.
assert_desktop_fleet_bridge() {
  local metadata="$1" location="$2" csv="$3" pin ledger sql64 dir proof kind source result
  local row phase active candidate candidate_release
  [[ "$MODE" == deploy && "$WITH_DIST" == 1 && "$RESTART_EGRESS" == 1 &&
     "$ALLOW_UNVERIFIED_CI" == 0 && -n "${OC_V5_RELEASE_QUEUE_ID:-}" &&
     -z "${RESUME_BUILT_RELEASE:-}" && -z "${EMERGENCY_INCIDENT:-}" ]] || return 1
  commercial_graceful_drain_cutover_enabled || return 1
  "$RELEASE_QUEUE_SCRIPT" assert --id "$OC_V5_RELEASE_QUEUE_ID" >&2 || return 1
  pin="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID")" || return 1
  [[ "$pin" =~ ^[0-9a-f]{40}$ && "$pin" == "$(git -C "$REPO_ROOT" rev-parse HEAD)" ]] || return 1
  row="$(ds_read_row)" || return 1
  IFS='|' read -r _ phase _ candidate active candidate_release _ <<<"$row"
  [[ "$phase" == stable && -z "$candidate$candidate_release" && -n "$active" ]] || return 1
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
  FLEET_BRIDGE_PIN="$pin"
  echo "  ✓ OCV5-1453: exact bridge pin $pin; verified 384 ledger rows, six unique indexes, Contract absent"
}
