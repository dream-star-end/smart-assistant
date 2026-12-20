# shellcheck shell=bash
# OCV5-1456: only a pinned commercial release, unchanged image, and two
# independent, immutable runtime paths qualify. No shared runtime-current mount.
_reset_commercial_runtime_dual_slot_state() {
  COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE=0
  COMMERCIAL_RUNTIME_DUAL_SLOT_OLD=""
  COMMERCIAL_RUNTIME_DUAL_SLOT_NEW=""
  COMMERCIAL_RUNTIME_DUAL_SLOT_SOURCE=""
  COMMERCIAL_RUNTIME_DUAL_SLOT_DIGEST=""
}

commercial_dual_slot_required() {
  [[ "${REQUIRE_DUAL_SLOT:-0}" == 1 || -n "${FLEET_BRIDGE_PIN:-}" ]]
}

# A trace is not evidence of success. Only join with a completed, deployed
# queue item after the operator has checked the full release and classified it.
COMMERCIAL_PREPARE_STARTED_AT=""
commercial_stage_time() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
commercial_emit_stage_times() {
  [[ "${DRY:-1}" == 0 && "${OC_V5_RELEASE_QUEUE_ID:-}" =~ ^rq-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ &&
     "${CI_GREEN_PASSED_SHA:-}" =~ ^[0-9a-f]{40}$ && -n "${COMMERCIAL_PREPARE_STARTED_AT:-}" ]] || return 0
  local kind=unclassified
  [[ -z "${FLEET_BRIDGE_PIN:-}" ]] || kind=bridge
  jq -cn --arg id "$OC_V5_RELEASE_QUEUE_ID" --arg sha "$CI_GREEN_PASSED_SHA" --arg kind "$kind" \
    --arg a "$COMMERCIAL_PREPARE_STARTED_AT" --arg b "$1" --arg c "$2" --arg d "$3" --arg e "$4" \
    '{event:"commercial-stage-times",id:$id,canonical_sha:$sha,kind:$kind,prepare_started_at:$a,
      prepared_at:$b,cutover_started_at:$c,cutover_finished_at:$d,verified_at:$e}' >&2 ||
    echo '⚠ unable to emit commercial phase times' >&2
}

commercial_assert_runtime_dual_slot_ready() {
  local prev="$1" target="$2" old="$3" old_image="$4" new="${BUILT_RUNTIME_RELEASE:-}"
  local root="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}"
  local pin probe kind source base bun digest
  commercial_dual_slot_required || return 1
  [[ "$DRY" != 1 && "${WITH_DIST:-0}" == 1 && -n "${OC_V5_RELEASE_QUEUE_ID:-}" &&
     "${ALLOW_UNVERIFIED_CI:-0}" == 0 && -n "${RUNTIME_IMAGE_REF:-}" &&
     "$old_image" =~ ^sha256:[a-f0-9]{64}$ && "$old_image" == "${RUNTIME_IMAGE_ID:-}" &&
     "$root" == /var/lib/openclaude-v5/runtime-releases && "$old" != "$new" &&
     "$old" == "$root"/rel-* && "$new" == "$root"/rel-* &&
     "${old#"$root"/}" =~ ^rel-[0-9a-f]{12}$ && "${new#"$root"/}" =~ ^rel-[0-9a-f]{12}$ ]] || return 1
  pin="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID")" || return 1
  [[ "$pin" =~ ^[a-f0-9]{40}$ ]] || return 1
  probe="$(release_marker_probe "$target")" || return 1
  IFS=$'\t' read -r kind source _ <<<"$probe"
  [[ "$kind" == strong && "$source" == "$pin" ]] || return 1
  assert_release_metadata_matches_commit "$target" "$pin" || return 1
  base="$(compute_runtime_input_digest "$pin" "$old_image")" || return 1
  bun="$(commercial_resolve_remote_host_bun_version)" || return 1
  digest="$(commercial_runtime_digest_with_bun "$base" "$bun")" || return 1
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || return 1
  # Verify both sides *before* the first canary CAS. Do not trust a directory
  # name, short commit, an image tag, or a build cache hit by itself.
  ssh "$KL_HOST" bash -s -- "$old" "$new" "$old_image" "$digest" "$bun" "$RUNTIME_INPUT_DIGEST_V4_ALG" "$V5_ENV" <<'REMOTE' || return 1
set -euo pipefail
for dir in "$1" "$2"; do
  [[ "$(realpath -e "$dir")" == "$dir" && -f "$dir/MANIFEST.json" && ! -L "$dir/MANIFEST.json" ]] || exit 1
  [[ "$(stat -c %u "$dir")" == 0 && "$(stat -c %u "$dir/MANIFEST.json")" == 0 ]] || exit 1
done
link="${1%/*}/runtime-current"
[[ ! -e "$link" && ! -L "$link" && -r "$7" ]] || exit 1
mount="$(awk -F= '$1=="OC_RUNTIME_SYMLINK_MOUNT"{print $2}' "$7")"
[[ -z "$mount" || "$mount" == 0 ]] || exit 1
jq -e --arg digest "$4" --arg img "$3" --arg bun "$5" --arg alg "$6" '
  .inputDigest == $digest and .inputDigestAlg == $alg and .bunVersion == $bun and
  .inputDigestProvenance.imageId == $img and .inputDigestProvenance.bunVersion == $bun and
  .inputDigestProvenance.alg == $alg' "$2/MANIFEST.json" >/dev/null
REMOTE
  commercial_verify_runtime_donor_full "$new" || return 1
  commercial_verify_runtime_donor_full "$old" || return 1
  hotcfg_rmt oc_hotcfg_assert_tuple_viable "$RUNTIME_IMAGE_REF" "$old_image" "$old" || return 1
  hotcfg_rmt oc_hotcfg_assert_tuple_viable "$RUNTIME_IMAGE_REF" "$old_image" "$new" || return 1
  hotcfg_rmt oc_hotcfg_assert_master_runtime_batch_pair "$V5_ENV" "$target" "$prev" || return 1
  COMMERCIAL_RUNTIME_DUAL_SLOT_OLD="$old"
  COMMERCIAL_RUNTIME_DUAL_SLOT_NEW="$new"
  COMMERCIAL_RUNTIME_DUAL_SLOT_SOURCE="$pin"
  COMMERCIAL_RUNTIME_DUAL_SLOT_DIGEST="$digest"
  COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE=1
}

# v1 has no runtime change. v2 is an extension of the same durable handoff,
# never an independent side effect that could race the bundle journal.
_dual_slot_valid_transition() {
  local data="$1" root="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}"
  local releases="${RELEASES_ROOT:-/opt/openclaude/openclaude-v5-releases}"
  _jq_object_match "$data" --arg root "$root" --arg releases "$releases" '
    def child($base; $pattern):
       type=="string" and startswith($base+"/") and (ltrimstr($base+"/") | test($pattern));
    if .schemaVersion == 1 then
      (has("newRuntimeRelease") or has("candidateSourceCommit") or has("runtimeInputDigest")) | not
    else
      .schemaVersion == 2 and (.status=="pending" or .status=="applying" or .status=="applied") and
      (.generation | type=="number" and . >= 1 and . == floor) and
      ([.oldSlot,.candidateSlot] | sort == ["A","B"]) and
      (.candidateSourceCommit | test("^[a-f0-9]{40}$")) and (.runtimeInputDigest | test("^[a-f0-9]{64}$")) and
      (.imageId | test("^sha256:[a-f0-9]{64}$")) and
      (.runtimeRelease | child($root; "^rel-[0-9a-f]{12}$")) and
      (.newRuntimeRelease | child($root; "^rel-[0-9a-f]{12}$")) and .runtimeRelease != .newRuntimeRelease and
      (.candidateRelease | child($releases; "^rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$")) and
      (.previousRelease | child($releases; "^rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$")) and
      ((.candidateRelease | split("/")[-1] | split("-")[1]) as $short | .candidateSourceCommit | startswith($short)) and
      .candidateRelease != .previousRelease and (.oldBundleRev | test("^[a-f0-9]{12}$")) and
      (.newBundleRev | test("^[a-f0-9]{12}$"))
    end' || return 1
  if jq -e '.schemaVersion==2' >/dev/null <<<"$data"; then
    jq -e --arg br "$OC_HOTCFG_PLATFORM_ROOT" '
      .newBundle == ($br+"/bundles/"+.newBundleRev) and
      .oldBundle == ($br+"/bundles/"+.oldBundleRev)' >/dev/null <<<"$data" || return 1
  elif _runtime_handoff_required; then
    return 1
  fi
}

_runtime_handoff_required() {
  [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 || "${DS_operation_id:-}" == p3-deploy-bg-rt-* ]]
}

_runtime_candidate_probe() {
  local slot="$1" release="$2" image="$3" response
  response="$(slot_priv_control_call "$slot" GET '/internal/v5/cutover-readiness?capabilities=1' '' 5)" || return 1
  _jq_object_match "$response" --arg s "$slot" --arg r "$release" --arg i "$image" '
    .ok == true and .slot == $s and .runtimeRelease == $r and .runtimeImageId == $i'
}

# Checkpoint for normal and resumed finalize (including after Step 6).
verify_pending_runtime_candidate() {
  local slot="$1" generation="$2" target="$3" read_out doc
  _runtime_handoff_required || return 0
  read_out="$(_read_remote_dual_slot_bundle_transition)" || return 1
  [[ "$read_out" == PRESENT:* ]] || return 1
  doc="${read_out#PRESENT:}"
  _dual_slot_valid_transition "$doc" || return 1
  jq -e --arg slot "$slot" --arg gen "$generation" --arg target "$target" '
    .schemaVersion==2 and .candidateRelease==$target and .candidateSlot==$slot and
    (.generation|tostring)==$gen' >/dev/null <<<"$doc" || return 1
  if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
    jq -e --arg digest "$COMMERCIAL_RUNTIME_DUAL_SLOT_DIGEST" --arg pin "$COMMERCIAL_RUNTIME_DUAL_SLOT_SOURCE" \
      --arg new "$COMMERCIAL_RUNTIME_DUAL_SLOT_NEW" --arg old "$COMMERCIAL_RUNTIME_DUAL_SLOT_OLD" '
      .runtimeInputDigest==$digest and .candidateSourceCommit==$pin and
      .newRuntimeRelease==$new and .runtimeRelease==$old' >/dev/null <<<"$doc" || return 1
  fi
  _runtime_candidate_probe "$slot" "$(jq -r .newRuntimeRelease <<<"$doc")" "$(jq -r .imageId <<<"$doc")"
}
