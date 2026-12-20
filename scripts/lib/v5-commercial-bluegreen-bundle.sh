# shellcheck shell=bash
# v5-commercial-bluegreen-bundle.sh — Commercial dual-slot graceful cutover with OC_PLATFORM_BUNDLE changes.
#
# Allows ordinary commercial deploys carrying platform-bundle changes (`hc_bundle=1`) to stay on
# the zero-503 dual-slot graceful drain lane instead of falling back to single-slot zero-dispatch
# idle wait:
#   1) Precheck gate verifies target release supports `/internal/v5/refresh-platform-bundle`,
#      remote `platform/current` matches live `OC_PLATFORM_BUNDLE`, new bundle `MANIFEST.json`
#      exists, and no unresolved `.dual-slot-bundle-transition.json` remains.
#   2) Canary prewarm boots candidate with live `.env` (old bundle, zero clash with old slot) and
#      verifies candidate `platformBundleRefreshSupported=true` + rev-pinned `oc_hotcfg_canary_boot`
#      for the new bundle without touching live `platform/current` or `.env`.
#   3) Right before `phase='finalizing'`, persists `.dual-slot-bundle-transition.json` (`pending`).
#   4) In `finalize_run_steps` after Step 5 four gates (candidate already owns Caddy + leader + VIP)
#      and BEFORE Step 6 precommit `smoke`/`minimum_functional_core`, atomically updates `.env` +
#      `platform/current` and immediately hot-refreshes candidate in-memory `runtimeTuple` over
#      private loopback (`<20ms` window; inline rollback on failure).
#   5) After Step 7 commits `phase='stable'` and before `--egress` activation, appends a `joint`
#      record to `runtime-tuple.history` and clears `.dual-slot-bundle-transition.json` so any
#      subsequent post-egress `( ROLLBACK_N=1 rollback )` atomically reverts master + bundle.
#
# Sourced by scripts/lib/v5-commercial-bluegreen-stage.sh (not executed directly).
# v2 also pins an independent immutable runtime for the candidate before boot.
# runtimeRelease is always the rollback path. newRuntimeRelease is committed
# only with the candidate; older v1 bundle-only records retain their semantics.

COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=0
COMMERCIAL_BUNDLE_DUAL_SLOT_OLD=""
COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV=""
COMMERCIAL_BUNDLE_DUAL_SLOT_NEW=""
COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV=""

_reset_commercial_bundle_dual_slot_state() {
  COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=0
  COMMERCIAL_BUNDLE_DUAL_SLOT_OLD=""
  COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV=""
  COMMERCIAL_BUNDLE_DUAL_SLOT_NEW=""
  COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV=""
}

_dual_slot_bundle_transition_file() {
  printf '%s\n' "${DUAL_SLOT_BUNDLE_TRANSITION_FILE:-${RELEASES_ROOT:-/opt/openclaude/releases}/.dual-slot-bundle-transition.json}"
}

_normalize_dual_slot_release_path() { # <release_or_empty>
  local r="${1:-}"
  if [[ -n "$r" && "$r" != /* ]]; then
    r="${RELEASES_ROOT:-/opt/openclaude/releases}/$r"
  fi
  printf '%s\n' "$r"
}

_read_remote_dual_slot_bundle_transition() { # stdout: "ABSENT" or "PRESENT:<content>"; non-zero on SSH failure
  local remote_path b64
  remote_path="$(_dual_slot_bundle_transition_file)"
  b64="$(printf '%s' "$remote_path" | base64 -w0)" || return 1
  timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE'
set -Eeuo pipefail
path="$(printf '%s' "$1" | base64 -d)"
if [[ ! -e "$path" && ! -L "$path" ]]; then
  echo "ABSENT"
  exit 0
fi
[[ -f "$path" && ! -L "$path" ]] || { echo "INVALID_FILE_TYPE:$path" >&2; exit 1; }
printf 'PRESENT:'
cat "$path"
REMOTE
}

commercial_assert_bundle_dual_slot_ready() { # <target_rel> <cur_bundle> <want_bundle>
  local target_rel="$1" cur_bundle="${2:-}" want_bundle="${3:-}"
  _reset_commercial_bundle_dual_slot_state

  local root="${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5/platform}"
  local new_rev="${BUILT_BUNDLE_REV:-}"
  if [[ ! "$new_rev" =~ ^[0-9a-f]{12}$ || "$want_bundle" != "${root}/bundles/${new_rev}" ]]; then
    echo "  · platform bundle 双槽准入失败:BUILT_BUNDLE_REV(${new_rev:-<empty>})或目标路径($want_bundle)非法 → fail-closed 回退单槽强空窗"
    return 1
  fi
  if [[ -z "$cur_bundle" || "$cur_bundle" != "${root}/bundles/"* ]]; then
    echo "  · platform bundle 双槽准入失败:当前 OC_PLATFORM_BUNDLE(${cur_bundle:-<empty>})非标准 bundles/<12hex> → fail-closed 回退单槽强空窗"
    return 1
  fi
  local cur_rev="${cur_bundle#"${root}/bundles/"}"
  if [[ ! "$cur_rev" =~ ^[0-9a-f]{12}$ || "$cur_bundle" != "${root}/bundles/${cur_rev}" ]]; then
    echo "  · platform bundle 双槽准入失败:当前 bundle rev(${cur_rev:-<empty>})非 12hex → fail-closed 回退单槽强空窗"
    return 1
  fi

  if [[ "$DRY" == 1 ]]; then
    COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=1
    COMMERCIAL_BUNDLE_DUAL_SLOT_OLD="$cur_bundle"
    COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV="$cur_rev"
    COMMERCIAL_BUNDLE_DUAL_SLOT_NEW="$want_bundle"
    COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV="$new_rev"
    return 0
  fi

  local norm_target trans_file probe_b64 probe_out=""
  norm_target="$(_normalize_dual_slot_release_path "$target_rel")"
  trans_file="$(_dual_slot_bundle_transition_file)"
  probe_b64="$(jq -cn \
    --arg root "$root" \
    --arg want "$want_bundle" \
    --arg curRev "$cur_rev" \
    --arg transFile "$trans_file" \
    --arg target "$norm_target" \
    '{root:$root,want:$want,curRev:$curRev,transFile:$transFile,target:$target}' | base64 -w0)" || return 1

  if ! probe_out="$(timeout --signal=KILL 15s ssh "$KL_HOST" "bash -s -- $probe_b64" <<'REMOTE' 2>/dev/null
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
root="$(jq -r '.root' <<<"$req")"
want="$(jq -r '.want' <<<"$req")"
cur_rev="$(jq -r '.curRev' <<<"$req")"
trans_file="$(jq -r '.transFile' <<<"$req")"
target="$(jq -r '.target' <<<"$req")"

[[ -f "$want/MANIFEST.json" ]] || { echo "MISSING_MANIFEST:$want/MANIFEST.json"; exit 0; }
[[ -L "$root/current" ]] || { echo "CURRENT_NOT_SYMLINK:$root/current"; exit 0; }
cur_link="$(readlink "$root/current" 2>/dev/null || true)"
[[ "$cur_link" == "bundles/${cur_rev}" ]] || { echo "CURRENT_DRIFT:actual=${cur_link:-<none>}:expected=bundles/${cur_rev}"; exit 0; }
if [[ -e "$trans_file" || -L "$trans_file" ]]; then
  st="$(jq -r '.status // "invalid"' "$trans_file" 2>/dev/null || echo "unreadable")"
  echo "UNRESOLVED_TRANSITION:status=${st}"
  exit 0
fi
cutover_ts="$target/packages/commercial/src/deploy/cutoverReadiness.ts"
if [[ ! -f "$cutover_ts" ]] || ! grep -Fq '/internal/v5/refresh-platform-bundle' "$cutover_ts"; then
  echo "TARGET_MISSING_REFRESH_ENDPOINT:$cutover_ts"
  exit 0
fi
echo "OK"
REMOTE
  )"; then
    echo "  · platform bundle 双槽准入失败:远端状态探测 SSH 失败 → fail-closed 回退单槽强空窗"
    return 1
  fi
  if [[ "$probe_out" != "OK" ]]; then
    echo "  · platform bundle 双槽准入失败:远端前提不满足(${probe_out:-<empty>})→ fail-closed 回退单槽强空窗"
    return 1
  fi

  COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=1
  COMMERCIAL_BUNDLE_DUAL_SLOT_OLD="$cur_bundle"
  COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV="$cur_rev"
  COMMERCIAL_BUNDLE_DUAL_SLOT_NEW="$want_bundle"
  COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV="$new_rev"
  return 0
}

verify_candidate_bundle_refresh_ready() { # <cand_slot>
  local cand="$1"
  [[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]] || return 0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 核验候选槽($cand) platformBundleRefreshSupported=true 并执行新 bundle($COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV) rev-pinned canary_boot"
    return 0
  fi
  echo "── 核验候选槽($cand) platform bundle 热刷新能力与新 bundle($COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV) rev-pinned canary_boot ──"
  local resp=""
  if ! resp="$(slot_priv_control_call "$cand" GET "/internal/v5/cutover-readiness?capabilities=1" "" 5)"; then
    echo "✗ 候选槽($cand) GET /internal/v5/cutover-readiness?capabilities=1 调用失败" >&2
    return 1
  fi
  if ! _jq_object_match "$resp" --arg slot "$cand" \
    '.ok == true and .slot == $slot and ((.capabilities | type) == "object" and .capabilities.platformBundleRefreshSupported == true)'; then
    echo "✗ 候选槽($cand) 未宣告 capabilities.platformBundleRefreshSupported=true:$resp" >&2
    return 1
  fi

  local img_id="${RUNTIME_IMAGE_ID:-}" rt_rel="${BUILT_RUNTIME_RELEASE:-}"
  [[ -n "$img_id" ]] || img_id="$(remote_env_get OC_RUNTIME_IMAGE_ID 2>/dev/null || true)"
  if [[ -z "$img_id" ]]; then
    local img_ref=""
    img_ref="$(remote_env_get OC_RUNTIME_IMAGE 2>/dev/null || true)"
    [[ -z "$img_ref" ]] || img_id="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}' '$img_ref'" 2>/dev/null || true)"
  fi
  [[ -n "$rt_rel" ]] || rt_rel="$(remote_env_get OC_RUNTIME_RELEASE 2>/dev/null || true)"
  if ! hotcfg_rmt oc_hotcfg_canary_boot "$img_id" "$OC_HOTCFG_PLATFORM_ROOT" "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV" "$rt_rel"; then
    echo "✗ 候选新 platform bundle($COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV) rev-pinned canary_boot 校验失败" >&2
    return 1
  fi
  echo "  ✓ 候选槽($cand) platformBundleRefreshSupported=true 且新 bundle($COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV) canary_boot 通过(live current/.env 未触碰)"
  return 0
}

register_dual_slot_pending_bundle_transition() { # <target_rel> <prev_rel> <generation> <cand_slot> <old_slot> [require_rt_rel]
  [[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]] || return 0
  local target_rel="$1" prev_rel="$2" generation="$3" cand_slot="$4" old_slot="$5"
  local require_rt_rel="${6:-0}"
  if [[ "${hc_release:-0}" == 1 || -n "${BUILT_RUNTIME_RELEASE:-}" ]]; then
    require_rt_rel=1
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 登记 durable dual-slot bundle transition(status=pending, gen=$generation, slot=$old_slot→$cand_slot, bundle=$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV→$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV)"
    return 0
  fi
  if [[ -z "$target_rel" || -z "$prev_rel" || ! "$generation" =~ ^[1-9][0-9]*$ \
    || ( "$cand_slot" != A && "$cand_slot" != B ) || ( "$old_slot" != A && "$old_slot" != B ) \
    || -z "$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD" || ! "$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV" =~ ^[0-9a-f]{12}$ \
    || -z "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW" || ! "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV" =~ ^[0-9a-f]{12}$ ]]; then
    echo "✗ register_dual_slot_pending_bundle_transition 参数或 bundle 状态非法(gen=${generation:-<empty>} cand=${cand_slot:-<empty>} old=${old_slot:-<empty>})" >&2
    return 1
  fi

  local norm_target norm_prev trans_file req_b64 old_rt="${BUILT_RUNTIME_RELEASE:-}" runtime_plan=null
  norm_target="$(_normalize_dual_slot_release_path "$target_rel")"
  norm_prev="$(_normalize_dual_slot_release_path "$prev_rel")"
  trans_file="$(_dual_slot_bundle_transition_file)"
  if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
    old_rt="$COMMERCIAL_RUNTIME_DUAL_SLOT_OLD"
    [[ "${BUILT_RUNTIME_RELEASE:-}" == "$COMMERCIAL_RUNTIME_DUAL_SLOT_NEW" && "$old_rt" != "$BUILT_RUNTIME_RELEASE" ]] || return 1
    runtime_plan="$(jq -cn --arg next "$BUILT_RUNTIME_RELEASE" --arg id "$RUNTIME_IMAGE_ID" \
      --arg source "$COMMERCIAL_RUNTIME_DUAL_SLOT_SOURCE" --arg digest "$COMMERCIAL_RUNTIME_DUAL_SLOT_DIGEST" \
      '{schemaVersion:2, newRuntimeRelease:$next, imageId:$id, candidateSourceCommit:$source, runtimeInputDigest:$digest}')" || return 1
  fi

  req_b64="$(jq -cn \
    --arg envFile "$V5_ENV" \
    --arg transFile "$trans_file" \
    --argjson generation "$generation" \
    --arg candidateSlot "$cand_slot" \
    --arg oldSlot "$old_slot" \
    --arg candidateRelease "$norm_target" \
    --arg previousRelease "$norm_prev" \
    --arg oldBundle "$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD" \
    --arg oldBundleRev "$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV" \
    --arg newBundle "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW" \
    --arg newBundleRev "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV" \
    --arg requireRtRel "$require_rt_rel" \
    --arg expectedRtRel "$old_rt" \
    --argjson runtimePlan "$runtime_plan" \
    '{
      envFile: $envFile,
      transFile: $transFile,
      generation: $generation,
      candidateSlot: $candidateSlot,
      oldSlot: $oldSlot,
      candidateRelease: $candidateRelease,
      previousRelease: $previousRelease,
      oldBundle: $oldBundle,
      oldBundleRev: $oldBundleRev,
      newBundle: $newBundle,
      newBundleRev: $newBundleRev,
      requireRtRel: $requireRtRel,
      expectedRtRel: $expectedRtRel,
      runtimePlan: $runtimePlan
    }' | base64 -w0)" || return 1

  if ! timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
env_file="$(jq -r '.envFile' <<<"$req")"
path="$(jq -r '.transFile' <<<"$req")"
generation="$(jq -r '.generation' <<<"$req")"
cand_slot="$(jq -r '.candidateSlot' <<<"$req")"
old_slot="$(jq -r '.oldSlot' <<<"$req")"
cand_rel="$(jq -r '.candidateRelease' <<<"$req")"
prev_rel="$(jq -r '.previousRelease' <<<"$req")"
old_bundle="$(jq -r '.oldBundle' <<<"$req")"
old_rev="$(jq -r '.oldBundleRev' <<<"$req")"
new_bundle="$(jq -r '.newBundle' <<<"$req")"
new_rev="$(jq -r '.newBundleRev' <<<"$req")"
require_rt_rel="$(jq -r '.requireRtRel' <<<"$req")"
expected_rt_rel="$(jq -r '.expectedRtRel' <<<"$req")"
[[ ! -e "$path" && ! -L "$path" ]] || { echo 'FATAL: outstanding bundle transition' >&2; exit 1; }

[[ -r "$env_file" ]] || { echo "FATAL: unreadable env file: $env_file" >&2; exit 1; }
env_get() {
  local key="$1"
  grep -E "^[[:space:]]*${key}=" "$env_file" 2>/dev/null | tail -n1 | cut -d= -f2- || true
}
fsync_path() {
  python3 - "$1" <<'OC_FSYNC'
import os, sys
fd = os.open(sys.argv[1], os.O_RDONLY)
try:
    os.fsync(fd)
finally:
    os.close(fd)
OC_FSYNC
}

image="$(env_get OC_RUNTIME_IMAGE)"
image_id="$(env_get OC_RUNTIME_IMAGE_ID)"
runtime_release="$(env_get OC_RUNTIME_RELEASE)"
live_bundle="$(env_get OC_PLATFORM_BUNDLE)"

[[ "$live_bundle" == "$old_bundle" ]] || {
  echo "FATAL: OC_PLATFORM_BUNDLE drift in $env_file (expected=$old_bundle actual=${live_bundle:-<empty>})" >&2
  exit 1
}
[[ -n "${image//[[:space:]]/}" ]] || {
  echo "FATAL: OC_RUNTIME_IMAGE missing/empty in $env_file" >&2
  exit 1
}
[[ -n "${image_id//[[:space:]]/}" ]] || {
  echo "FATAL: OC_RUNTIME_IMAGE_ID missing/empty in $env_file" >&2
  exit 1
}
if [[ "$require_rt_rel" == "1" && -z "${runtime_release//[[:space:]]/}" ]]; then
  echo "FATAL: OC_RUNTIME_RELEASE missing/empty in $env_file while hc_release=1" >&2
  exit 1
fi
if [[ -n "$expected_rt_rel" && "$runtime_release" != "$expected_rt_rel" ]]; then
  echo "FATAL: OC_RUNTIME_RELEASE drift in $env_file (expected=$expected_rt_rel actual=${runtime_release:-<empty>})" >&2
  exit 1
fi

runtime_plan="$(jq -c '.runtimePlan' <<<"$req")"
if [[ "$runtime_plan" != null ]]; then
  next="$(jq -er '.newRuntimeRelease' <<<"$runtime_plan")"
  [[ "$image_id" == "$(jq -er '.imageId' <<<"$runtime_plan")" &&
     "$image_id" =~ ^sha256:[0-9a-f]{64}$ &&
     "${next%/*}" == "${runtime_release%/*}" && "${next##*/}" =~ ^rel-[a-f0-9]{12}$ &&
     "${runtime_release##*/}" =~ ^rel-[a-f0-9]{12}$ && "$runtime_release" != "$next" &&
     "$(realpath -e "$next")" == "$next" && "$(realpath -e "$runtime_release")" == "$runtime_release" &&
     ! -e "${next%/*}/runtime-current" && ! -L "${next%/*}/runtime-current" ]] || exit 1
  mount="$(env_get OC_RUNTIME_SYMLINK_MOUNT)"
  [[ -z "$mount" || "$mount" == 0 ]] || exit 1
  jq -e --argjson plan "$runtime_plan" '.sourceCommit==$plan.candidateSourceCommit and
    (.sourceCommit|test("^[a-f0-9]{40}$"))' "$cand_rel/.complete" >/dev/null
  jq -e --argjson plan "$runtime_plan" --arg name "${next##*/}" '
      .inputDigest==$plan.runtimeInputDigest and (.inputDigest|test("^[a-f0-9]{64}$")) and
      .inputDigestProvenance.imageId==$plan.imageId and ("rel-"+.digest[0:12])==$name
    ' "$next/MANIFEST.json" >/dev/null
fi
data="$(jq -cn \
  --argjson runtimePlan "$runtime_plan" \
  --argjson generation "$generation" \
  --arg candidateSlot "$cand_slot" \
  --arg oldSlot "$old_slot" \
  --arg candidateRelease "$cand_rel" \
  --arg previousRelease "$prev_rel" \
  --arg oldBundle "$old_bundle" \
  --arg oldBundleRev "$old_rev" \
  --arg newBundle "$new_bundle" \
  --arg newBundleRev "$new_rev" \
  --arg image "$image" \
  --arg imageId "$image_id" \
  --arg runtimeRelease "$runtime_release" \
  '{
    schemaVersion: 1,
    status: "pending",
    generation: $generation,
    candidateSlot: $candidateSlot,
    oldSlot: $oldSlot,
    candidateRelease: $candidateRelease,
    previousRelease: $previousRelease,
    oldBundle: $oldBundle,
    oldBundleRev: $oldBundleRev,
    newBundle: $newBundle,
    newBundleRev: $newBundleRev,
    image: $image,
    imageId: $imageId,
    runtimeRelease: $runtimeRelease
  } + ($runtimePlan // {})')"

dir="$(dirname "$path")"
tmp="${path}.tmp.$$"
umask 077
mkdir -p "$dir"
printf '%s\n' "$data" >"$tmp"
chmod 600 "$tmp"
fsync_path "$tmp"
mv -f "$tmp" "$path"
fsync_path "$dir"
REMOTE
  then
    echo "✗ register_dual_slot_pending_bundle_transition 远端读取/校验旧 tuple 或落盘失败" >&2
    return 1
  fi
  echo "  ✓ 已登记 durable dual-slot bundle handoff(status=pending, gen=$generation, $COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV → $COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV)"
  return 0
}

apply_dual_slot_bundle_transition_if_pending() { # <cand_slot> <generation>
  local cand="$1" generation="$2"
  if [[ "$DRY" == 1 ]]; then
    if [[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
      echo "  [dry-run] 双槽 Step 5 后原子翻转 .env + platform/current($COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV → $COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV)并热刷新 candidate=$cand"
    fi
    return 0
  fi

  local read_out="" raw_json=""
  read_out="$(_read_remote_dual_slot_bundle_transition)" || {
    echo "✗ 读取远端 dual-slot bundle transition 状态文件失败" >&2
    return 1
  }
  if [[ "$read_out" == ABSENT ]]; then
    if _runtime_handoff_required; then return 1; fi
    return 0
  fi
  raw_json="${read_out#PRESENT:}"
  if ! _dual_slot_valid_transition "$raw_json"; then
    echo "✗ 远端 dual-slot bundle transition 状态文件损坏或 schemaVersion 非法:$raw_json" >&2
    return 1
  fi

  local file_gen file_cand status old_rev new_rev
  file_gen="$(jq -r '(.generation // "") | tostring' <<<"$raw_json" 2>/dev/null || true)"
  [[ "$file_gen" == "$generation" ]] || return 1

  file_cand="$(jq -r '.candidateSlot // ""' <<<"$raw_json" 2>/dev/null || true)"
  status="$(jq -r '.status // ""' <<<"$raw_json" 2>/dev/null || true)"
  old_rev="$(jq -r '.oldBundleRev // ""' <<<"$raw_json" 2>/dev/null || true)"
  new_rev="$(jq -r '.newBundleRev // ""' <<<"$raw_json" 2>/dev/null || true)"
  if [[ "$file_cand" != "$cand" || ! "$status" =~ ^(pending|applying|applied)$ \
    || ! "$old_rev" =~ ^[0-9a-f]{12}$ || ! "$new_rev" =~ ^[0-9a-f]{12}$ ]]; then
    echo "✗ dual-slot bundle transition 元数据不匹配(cand=$file_cand/$cand status=$status old=$old_rev new=$new_rev)" >&2
    return 1
  fi

  if ! assert_mutation_lease_alive "finalize-bundle-flip"; then
    echo "✗ production-mutation lease 失活(finalize-bundle-flip)；crash-stop 保留现场" >&2
    exit 86
  fi
  if jq -e '.schemaVersion==2' >/dev/null <<<"$raw_json"; then
    _runtime_candidate_probe "$cand" "$(jq -r .newRuntimeRelease <<<"$raw_json")" \
      "$(jq -r .imageId <<<"$raw_json")" || return 1
  fi

  local cand_priv trans_file remote_lib req_b64
  cand_priv="$(slot_priv "$cand")" || return 1
  trans_file="$(_dual_slot_bundle_transition_file)"
  remote_lib="${OC_HOTCFG_REMOTE_LIB:-${HOTCFG_REMOTE_LIB:-/var/lib/openclaude-v5/.deploy-lib/v5-runtime-release-lib.sh}}"
  hotcfg_ship_lib || return 1

  echo "── 双槽 Step 5 后原子激活新 platform bundle($old_rev → $new_rev)并热刷新 candidate=$cand(127.0.0.1:$cand_priv)──"
  req_b64="$(jq -cn \
    --arg transFile "$trans_file" \
    --arg remoteLib "$remote_lib" \
    --arg fallbackLib "${RUNTIME_LIB:-}" \
    --arg platformRoot "$OC_HOTCFG_PLATFORM_ROOT" \
    --arg releasesRoot "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}" \
    --arg envFile "$V5_ENV" \
    --arg histFile "$OC_HOTCFG_HISTORY" \
    --arg journalHash "$(printf %s "$raw_json" | sha256sum | cut -d' ' -f1)" \
    --arg candSlot "$cand" \
    --argjson candPriv "$cand_priv" \
    '{
      transFile: $transFile,
      remoteLib: $remoteLib,
      fallbackLib: $fallbackLib,
      platformRoot: $platformRoot,
      releasesRoot: $releasesRoot,
      envFile: $envFile,
      histFile: $histFile,
      journalHash: $journalHash,
      candSlot: $candSlot,
      candPriv: $candPriv
    }' | base64 -w0)" || return 1

  if ! timeout --signal=KILL 30s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
trans_file="$(jq -r '.transFile' <<<"$req")"
remote_lib="$(jq -r '.remoteLib' <<<"$req")"
fallback_lib="$(jq -r '.fallbackLib' <<<"$req")"
platform_root="$(jq -r '.platformRoot' <<<"$req")"
releases_root="$(jq -r '.releasesRoot' <<<"$req")"
env_file="$(jq -r '.envFile' <<<"$req")"
hist_file="$(jq -r '.histFile' <<<"$req")"
cand_slot="$(jq -r '.candSlot' <<<"$req")"
cand_priv="$(jq -r '.candPriv' <<<"$req")"

[[ -f "$trans_file" ]] || { echo "FATAL: missing transition file $trans_file" >&2; exit 1; }
doc="$(cat "$trans_file")"
[[ "$(printf %s "$doc" | sha256sum | cut -d' ' -f1)" == "$(jq -r '.journalHash' <<<"$req")" ]] || exit 1
status="$(jq -r '.status' <<<"$doc")"
old_bundle="$(jq -r '.oldBundle' <<<"$doc")"
old_rev="$(jq -r '.oldBundleRev' <<<"$doc")"
new_bundle="$(jq -r '.newBundle' <<<"$doc")"
new_rev="$(jq -r '.newBundleRev' <<<"$doc")"
prev_rel="$(jq -r '.previousRelease' <<<"$doc")"
image="$(jq -r '.image' <<<"$doc")"
image_id="$(jq -r '.imageId' <<<"$doc")"
runtime_release="$(jq -r '.runtimeRelease' <<<"$doc")"
next_runtime="$(jq -r '.newRuntimeRelease // .runtimeRelease' <<<"$doc")"
if [[ "$runtime_release" != "$next_runtime" ]]; then
  cand_rel="$(jq -er '.candidateRelease' <<<"$doc")"
  [[ -d "$runtime_release" && -d "$next_runtime" && ! -L "$next_runtime" &&
     ! -L "$next_runtime/MANIFEST.json" && ! -L "$releases_root/runtime-current" && ! -e "$releases_root/runtime-current" ]] || exit 1
  jq -e --argjson doc "$doc" '.sourceCommit==$doc.candidateSourceCommit' "$cand_rel/.complete" >/dev/null
  jq -e --argjson doc "$doc" --arg name "${next_runtime##*/}" '
    .inputDigest==$doc.runtimeInputDigest and .inputDigestProvenance.imageId==$doc.imageId
      and ("rel-"+.digest[0:12])==$name' "$next_runtime/MANIFEST.json" >/dev/null
fi

export OC_HOTCFG_PLATFORM_ROOT="$platform_root"
export OC_HOTCFG_RELEASES_ROOT="$releases_root"
export OC_HOTCFG_ENV_FILE="$env_file"
export OC_HOTCFG_HISTORY="$hist_file"
export OC_HOTCFG_ONNXRUNTIME_INSTALL_CUDA=skip
if [[ -f "$remote_lib" ]]; then
  # shellcheck disable=SC1090
  . "$remote_lib"
elif [[ -n "$fallback_lib" && -f "$fallback_lib" ]]; then
  # shellcheck disable=SC1090
  . "$fallback_lib"
else
  echo "FATAL: missing runtime release lib ($remote_lib)" >&2
  exit 1
fi

[[ -r "$env_file" ]] || { echo "FATAL: unreadable env file $env_file" >&2; exit 1; }
secret="$(grep -E '^OC_EGRESS_SECRET=' "$env_file" | tail -n1 | cut -d= -f2- || true)"
if [[ -z "$secret" || "$secret" =~ [[:cntrl:]] ]]; then
  echo "FATAL: invalid or missing OC_EGRESS_SECRET in $env_file" >&2
  exit 1
fi
secret_esc="${secret//\\/\\\\}"
secret_esc="${secret_esc//\"/\\\"}"
refresh_body="$(jq -cn --arg p "$new_bundle" '{bundlePath:$p}')"

call_refresh() {
  local resp=""
  if ! resp="$(printf 'header = "x-oc-egress-secret: %s"\nheader = "Content-Type: application/json"\n' "$secret_esc" \
    | curl -fsS --max-time 5 --config - -X POST --data-binary "$refresh_body" "http://127.0.0.1:${cand_priv}/internal/v5/refresh-platform-bundle" 2>&1)"; then
    echo "POST /internal/v5/refresh-platform-bundle failed: ${resp:-<empty>}" >&2
    return 1
  fi
  if ! jq -e -s --arg rev "$new_rev" --arg slot "$cand_slot" --arg old "$runtime_release" \
    --arg new "$next_runtime" --arg image "$image_id" \
    'length == 1 and (.[0] | type == "object" and .ok == true and (.slot // $slot) == $slot and .bundleRev == $rev and
      ($old==$new or (.slot==$slot and .runtimeRelease==$new and .runtimeImageId==$image)))' >/dev/null 2>&1 <<<"$resp"; then
    echo "POST /internal/v5/refresh-platform-bundle invalid payload: ${resp:-<empty>}" >&2
    return 1
  fi
  return 0
}

write_transition_status() {
  local next_st="$1" updated tmp="${trans_file}.tmp.$$" dir
  dir="$(dirname "$trans_file")"
  updated="$(jq -c --arg st "$next_st" '.status = $st' <<<"$doc")" || return 1
  umask 077
  printf '%s\n' "$updated" >"$tmp" || return 1
  chmod 600 "$tmp" 2>/dev/null || true
  oc_hotcfg_fsync_path "$tmp" || return 1
  mv -f "$tmp" "$trans_file" || return 1
  oc_hotcfg_fsync_path "$dir" || return 1
  doc="$updated"
}

# Guard against out-of-band tuple drift in $env_file before mutating status or .env:
cur_image="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE)"
cur_image_id="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE_ID)"
cur_rt_rel="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)"
cur_bundle="$(oc_hotcfg_env_get "$env_file" OC_PLATFORM_BUNDLE)"
if [[ "$cur_image" != "$image" || "$cur_image_id" != "$image_id" ||
      ! ( "$cur_rt_rel" == "$runtime_release" && "$cur_bundle" == "$old_bundle" ||
         "$status" != pending && "$cur_rt_rel" == "$next_runtime" && "$cur_bundle" == "$new_bundle" ) ]]; then
  echo "FATAL: live tuple drift in $env_file before bundle flip (live=${cur_image}|${cur_image_id}|${cur_rt_rel} != snapshot=${image}|${image_id}|${runtime_release})" >&2
  exit 1
fi
if [[ "$status" == "pending" && "$cur_bundle" != "$old_bundle" ]]; then
  echo "FATAL: live OC_PLATFORM_BUNDLE drift in $env_file before pending apply (live=${cur_bundle:-<empty>} != expected=$old_bundle)" >&2
  exit 1
fi

# Idempotent fast-path for --recover resuming at finalizing step 5/6 after bundle was already applied:
if [[ "$status" == "applied" \
  && "$(readlink "$platform_root/current" 2>/dev/null || true)" == "bundles/${new_rev}" \
  && "$cur_rt_rel" == "$next_runtime" \
  && "$cur_bundle" == "$new_bundle" ]]; then
  if call_refresh; then
    exit 0
  fi
fi

write_transition_status "applying"

if [[ -z "$(oc_hotcfg_history_last_committed "$hist_file")" ]]; then
  if ! oc_hotcfg_history_append "$hist_file" "$image" "$image_id" "$runtime_release" "$old_bundle" "$prev_rel" prestate prestate ""; then
    echo "FATAL: failed to write initial prestate to $hist_file" >&2
    exit 1
  fi
fi

# Tight <20ms window: write .env tuple -> atomic mv -T platform/current -> loopback HTTP refresh candidate!
apply_failed=0
if ! oc_hotcfg_env_write_tuple "$env_file" "$image" "$image_id" "$next_runtime" "$new_bundle"; then
  echo "FATAL: oc_hotcfg_env_write_tuple($new_bundle) failed" >&2
  apply_failed=1
elif ! oc_hotcfg_flip_current "$new_rev" "$platform_root"; then
  echo "FATAL: oc_hotcfg_flip_current($new_rev) failed" >&2
  apply_failed=1
elif [[ "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)" != "$next_runtime" ]] || ! call_refresh; then
  apply_failed=1
fi

if [[ "$apply_failed" != 0 ]]; then
  echo "⚠ dual-slot bundle apply 失败 → 立即在同一 SSH 事务内回退 platform/current($old_rev) + env($old_bundle)" >&2
  oc_hotcfg_flip_current "$old_rev" "$platform_root" || echo "ERROR: inline rollback flip_current($old_rev) failed" >&2
  oc_hotcfg_env_write_tuple "$env_file" "$image" "$image_id" "$runtime_release" "$old_bundle" || echo "ERROR: inline rollback env_write_tuple($old_bundle) failed" >&2
  exit 1
fi

write_transition_status "applied"
REMOTE
  then
    echo "✗ 双槽 platform bundle 切换或候选槽($cand)热刷新失败(已尝试就地还原 $old_rev)" >&2
    return 1
  fi

  echo "  ✓ 双槽 platform bundle 已原子切换至 $new_rev 且候选槽($cand)内存 runtimeTuple 热刷新通过"
  return 0
}

commit_dual_slot_bundle_transition_history() { # <target_rel> <prev_rel> <generation>
  local target_rel="$1" prev_rel="$2" generation="$3"
  if [[ "$DRY" == 1 ]]; then
    if [[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
      echo "  [dry-run] 追加 runtime-tuple.history(transitionKind=joint, master=$target_rel, bundle=$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW)并清理状态文件"
    fi
    return 0
  fi

  local read_out="" raw_json=""
  read_out="$(_read_remote_dual_slot_bundle_transition)" || return 1
  if [[ "$read_out" == ABSENT ]]; then
    if _runtime_handoff_required; then return 1; fi
    return 0
  fi
  raw_json="${read_out#PRESENT:}"
  _dual_slot_valid_transition "$raw_json" || {
    echo "✗ commit_dual_slot_bundle_transition_history: 状态文件损坏:$raw_json" >&2
    return 1
  }

  local file_gen status
  file_gen="$(jq -r '(.generation // "") | tostring' <<<"$raw_json" 2>/dev/null || true)"
  [[ "$file_gen" == "$generation" ]] || return 1
  status="$(jq -r '.status // ""' <<<"$raw_json" 2>/dev/null || true)"
  if [[ "$status" != "applied" ]]; then
    echo "✗ commit_dual_slot_bundle_transition_history 要求 status=applied(实得 status=${status:-<empty>} gen=$generation)" >&2
    return 1
  fi

  local norm_target norm_prev trans_file remote_lib req_b64
  norm_target="$(_normalize_dual_slot_release_path "$target_rel")"
  norm_prev="$(_normalize_dual_slot_release_path "$prev_rel")"
  if jq -e '.schemaVersion==2' >/dev/null <<<"$raw_json"; then
    jq -e --arg active "$norm_target" --arg prev "$norm_prev" \
      '.candidateRelease==$active and .previousRelease==$prev' >/dev/null <<<"$raw_json" || return 1
    _runtime_candidate_probe "$(jq -r .candidateSlot <<<"$raw_json")" "$(jq -r .newRuntimeRelease <<<"$raw_json")" \
      "$(jq -r .imageId <<<"$raw_json")" || return 1
  fi
  trans_file="$(_dual_slot_bundle_transition_file)"
  remote_lib="${OC_HOTCFG_REMOTE_LIB:-${HOTCFG_REMOTE_LIB:-/var/lib/openclaude-v5/.deploy-lib/v5-runtime-release-lib.sh}}"
  hotcfg_ship_lib || return 1

  req_b64="$(jq -cn \
    --arg transFile "$trans_file" \
    --arg remoteLib "$remote_lib" \
    --arg fallbackLib "${RUNTIME_LIB:-}" \
    --arg platformRoot "$OC_HOTCFG_PLATFORM_ROOT" \
    --arg releasesRoot "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}" \
    --arg envFile "$V5_ENV" \
    --arg histFile "$OC_HOTCFG_HISTORY" \
    --arg journalHash "$(printf %s "$raw_json" | sha256sum | cut -d' ' -f1)" \
    --arg targetRel "$norm_target" \
    --arg prevRel "$norm_prev" \
    '{
      transFile: $transFile,
      remoteLib: $remoteLib,
      fallbackLib: $fallbackLib,
      platformRoot: $platformRoot,
      releasesRoot: $releasesRoot,
      envFile: $envFile,
      histFile: $histFile,
      journalHash: $journalHash,
      targetRel: $targetRel,
      prevRel: $prevRel
    }' | base64 -w0)" || return 1

  timeout --signal=KILL 15s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE' || return 1
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
trans_file="$(jq -r '.transFile' <<<"$req")"
remote_lib="$(jq -r '.remoteLib' <<<"$req")"
fallback_lib="$(jq -r '.fallbackLib' <<<"$req")"
platform_root="$(jq -r '.platformRoot' <<<"$req")"
releases_root="$(jq -r '.releasesRoot' <<<"$req")"
env_file="$(jq -r '.envFile' <<<"$req")"
hist_file="$(jq -r '.histFile' <<<"$req")"
target_rel="$(jq -r '.targetRel' <<<"$req")"
prev_rel="$(jq -r '.prevRel' <<<"$req")"

[[ -f "$trans_file" && ! -L "$trans_file" ]] || exit 1
doc="$(cat "$trans_file")"
[[ "$(printf %s "$doc" | sha256sum | cut -d' ' -f1)" == "$(jq -r '.journalHash' <<<"$req")" ]] || exit 1
[[ "$(jq -r '.status // ""' <<<"$doc")" == "applied" ]] || exit 1
new_bundle="$(jq -r '.newBundle' <<<"$doc")"
image="$(jq -r '.image' <<<"$doc")"
image_id="$(jq -r '.imageId' <<<"$doc")"
runtime_release="$(jq -r '.newRuntimeRelease // .runtimeRelease' <<<"$doc")"
[[ -n "$target_rel" ]] || target_rel="$(jq -r '.candidateRelease' <<<"$doc")"
[[ -n "$prev_rel" ]] || prev_rel="$(jq -r '.previousRelease' <<<"$doc")"

export OC_HOTCFG_PLATFORM_ROOT="$platform_root"
export OC_HOTCFG_RELEASES_ROOT="$releases_root"
export OC_HOTCFG_ENV_FILE="$env_file"
export OC_HOTCFG_HISTORY="$hist_file"
if [[ -f "$remote_lib" ]]; then
  # shellcheck disable=SC1090
  . "$remote_lib"
elif [[ -n "$fallback_lib" && -f "$fallback_lib" ]]; then
  # shellcheck disable=SC1090
  . "$fallback_lib"
else
  echo "FATAL: missing runtime release lib ($remote_lib)" >&2
  exit 1
fi

if [[ "$(jq -r .schemaVersion <<<"$doc")" == 2 ]]; then
  [[ "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)" == "$runtime_release" &&
     "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE_ID)" == "$image_id" &&
     "$(oc_hotcfg_env_get "$env_file" OC_PLATFORM_BUNDLE)" == "$new_bundle" &&
     "$(readlink "$platform_root/current")" == "bundles/${new_bundle##*/}" ]] || exit 1
fi
last="$(oc_hotcfg_history_last_committed "$hist_file")"
if [[ -z "$last" ]] || ! jq -e --arg m "$target_rel" --arg b "$new_bundle" --arg r "$runtime_release" --arg i "$image_id" \
  '.masterRelease == $m and .bundle == $b and .release == $r and .image_id == $i' >/dev/null 2>&1 <<<"$last"; then
  oc_hotcfg_history_append "$hist_file" "$image" "$image_id" "$runtime_release" "$new_bundle" "$target_rel" "" "joint" "$prev_rel"
fi
if [[ -f "$env_file" ]]; then
  oc_hotcfg_rotate_env_baks "$env_file" 10 || true
fi
rm -f "$trans_file"
oc_hotcfg_fsync_path "$(dirname "$trans_file")" || true
REMOTE
  echo "  ✓ 已提交 dual-slot platform bundle joint history(master=$norm_target, gen=$generation)并清理状态文件"
  return 0
}

rollback_dual_slot_bundle_transition_if_present() { # <generation>
  local generation="${1:-0}"
  if [[ "$DRY" != 1 && "${DS_phase:-}" == aborting ]] && strict_egress_required; then
    strict_egress_restore "$DS_candidate_release" "$generation" || {
      mark_deploy_recovery_required "cannot verify original egress; preserve both masters and runtime journal"
      return 1
    }
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 检查并回退可能存在的 dual-slot bundle transition(gen=$generation)"
    return 0
  fi

  local read_out="" raw_json="" trans_file
  trans_file="$(_dual_slot_bundle_transition_file)"
  read_out="$(_read_remote_dual_slot_bundle_transition)" || {
    mark_deploy_recovery_required "dual-slot bundle rollback failed to read transition state ($trans_file)"
    return 1
  }
  [[ "$read_out" != "ABSENT" ]] || return 0
  raw_json="${read_out#PRESENT:}"
  if ! _dual_slot_valid_transition "$raw_json"; then
    mark_deploy_recovery_required "dual-slot bundle transition file corrupt during rollback ($trans_file)"
    return 1
  fi

  local file_gen status old_slot old_bundle old_rev image image_id runtime_release
  file_gen="$(jq -r '(.generation // "") | tostring' <<<"$raw_json" 2>/dev/null || true)"
  if [[ -n "$generation" && "$generation" != "0" && "$file_gen" != "$generation" ]]; then
    if jq -e '.schemaVersion==2' >/dev/null <<<"$raw_json"; then return 1; fi
    return 0
  fi

  status="$(jq -r '.status // ""' <<<"$raw_json" 2>/dev/null || true)"
  old_slot="$(jq -r '.oldSlot // ""' <<<"$raw_json" 2>/dev/null || true)"
  [[ -n "$old_slot" ]] || old_slot="${DS_active_slot:-}"
  old_bundle="$(jq -r '.oldBundle // ""' <<<"$raw_json" 2>/dev/null || true)"
  old_rev="$(jq -r '.oldBundleRev // ""' <<<"$raw_json" 2>/dev/null || true)"
  image="$(jq -r '.image // ""' <<<"$raw_json" 2>/dev/null || true)"
  image_id="$(jq -r '.imageId // ""' <<<"$raw_json" 2>/dev/null || true)"
  runtime_release="$(jq -r '.runtimeRelease // ""' <<<"$raw_json" 2>/dev/null || true)"

  case "$status" in
    applying|applied)
      if [[ -z "$old_bundle" || ! "$old_rev" =~ ^[0-9a-f]{12}$ ]]; then
        mark_deploy_recovery_required "dual-slot bundle rollback missing valid oldBundle/oldBundleRev(status=$status gen=$file_gen)"
        return 1
      fi
      local remote_lib req_b64
      remote_lib="${OC_HOTCFG_REMOTE_LIB:-${HOTCFG_REMOTE_LIB:-/var/lib/openclaude-v5/.deploy-lib/v5-runtime-release-lib.sh}}"
      if ! hotcfg_ship_lib; then
        mark_deploy_recovery_required "dual-slot bundle rollback failed to ship runtime release lib(gen=$file_gen)"
        return 1
      fi
      req_b64="$(jq -cn \
        --arg remoteLib "$remote_lib" \
        --arg fallbackLib "${RUNTIME_LIB:-}" \
        --arg platformRoot "$OC_HOTCFG_PLATFORM_ROOT" \
        --arg releasesRoot "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}" \
        --arg envFile "$V5_ENV" \
        --arg histFile "$OC_HOTCFG_HISTORY" \
        --arg oldBundle "$old_bundle" \
        --arg oldRev "$old_rev" \
        --arg image "$image" \
        --arg imageId "$image_id" \
        --arg runtimeRelease "$runtime_release" \
        --argjson transition "$raw_json" \
        '{
          remoteLib: $remoteLib,
          fallbackLib: $fallbackLib,
          platformRoot: $platformRoot,
          releasesRoot: $releasesRoot,
          envFile: $envFile,
          histFile: $histFile,
          oldBundle: $oldBundle,
          oldRev: $oldRev,
          image: $image,
          imageId: $imageId,
          transition: $transition,
          runtimeRelease: $runtimeRelease
        }' | base64 -w0)" || return 1

      if ! timeout --signal=KILL 20s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
remote_lib="$(jq -r '.remoteLib' <<<"$req")"
fallback_lib="$(jq -r '.fallbackLib' <<<"$req")"
platform_root="$(jq -r '.platformRoot' <<<"$req")"
releases_root="$(jq -r '.releasesRoot' <<<"$req")"
env_file="$(jq -r '.envFile' <<<"$req")"
hist_file="$(jq -r '.histFile' <<<"$req")"
old_bundle="$(jq -r '.oldBundle' <<<"$req")"
old_rev="$(jq -r '.oldRev' <<<"$req")"
image="$(jq -r '.image' <<<"$req")"
image_id="$(jq -r '.imageId' <<<"$req")"
runtime_release="$(jq -r '.runtimeRelease' <<<"$req")"

export OC_HOTCFG_PLATFORM_ROOT="$platform_root"
export OC_HOTCFG_RELEASES_ROOT="$releases_root"
export OC_HOTCFG_ENV_FILE="$env_file"
export OC_HOTCFG_HISTORY="$hist_file"
if [[ -f "$remote_lib" ]]; then
  # shellcheck disable=SC1090
  . "$remote_lib"
elif [[ -n "$fallback_lib" && -f "$fallback_lib" ]]; then
  # shellcheck disable=SC1090
  . "$fallback_lib"
else
  echo "FATAL: missing runtime release lib ($remote_lib)" >&2
  exit 1
fi

if jq -e '.transition.schemaVersion == 2' >/dev/null <<<"$req"; then
  live_rt="$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)"
  live_bundle="$(oc_hotcfg_env_get "$env_file" OC_PLATFORM_BUNDLE)"
  [[ "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE_ID)" == "$image_id" &&
     "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_IMAGE)" == "$image" &&
     -d "$runtime_release" && ! -L "$runtime_release" &&
     ( "$live_rt" == "$runtime_release" && "$live_bundle" == "$old_bundle" ||
       "$live_rt" == "$(jq -r .transition.newRuntimeRelease <<<"$req")" &&
       "$live_bundle" == "$(jq -r .transition.newBundle <<<"$req")" ) ]] || exit 1
fi
oc_hotcfg_flip_current "$old_rev" "$platform_root"
oc_hotcfg_env_write_tuple "$env_file" "$image" "$image_id" "$runtime_release" "$old_bundle"
[[ "$(oc_hotcfg_env_get "$env_file" OC_RUNTIME_RELEASE)" == "$runtime_release" ]] || exit 1
cur_link="$(readlink "$platform_root/current" 2>/dev/null || true)"
[[ "$cur_link" == "bundles/${old_rev}" ]] || { echo "FATAL: current link mismatch after rollback ($cur_link != bundles/${old_rev})" >&2; exit 1; }
[[ "$(oc_hotcfg_env_get "$env_file" OC_PLATFORM_BUNDLE)" == "$old_bundle" ]] || { echo "FATAL: env OC_PLATFORM_BUNDLE mismatch after rollback" >&2; exit 1; }
REMOTE
      then
        mark_deploy_recovery_required "dual-slot bundle rollback failed to restore current/env to $old_bundle(gen=$file_gen)"
        return 1
      fi
      local actual_env_bundle=""
      actual_env_bundle="$(remote_env_get OC_PLATFORM_BUNDLE 2>/dev/null || true)"
      if [[ "$actual_env_bundle" != "$old_bundle" ]]; then
        mark_deploy_recovery_required "dual-slot bundle rollback env verification mismatch(expected=$old_bundle actual=${actual_env_bundle:-<empty>} gen=$file_gen)"
        return 1
      fi
      # If old slot is already running and exposes a drifted in-memory platformBundleRev (!= old_rev),
      # hot-refresh its runtimeTuple back to old_bundle before allowing traffic revert (fail-closed on mismatch).
      if [[ "$old_slot" == A || "$old_slot" == B ]]; then
        local old_rd="" live_old_rev=""
        old_rd="$(slot_priv_control_call "$old_slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null || true)"
        if [[ -n "${old_rd//[[:space:]]/}" ]] && _jq_object_match "$old_rd" '.ok == true'; then
          live_old_rev="$(jq -r '.platformBundleRev // ""' <<<"$old_rd" 2>/dev/null || true)"
          if [[ -n "$live_old_rev" && "$live_old_rev" != "null" && "$live_old_rev" != "$old_rev" ]]; then
            echo "  · 检测到运行中旧槽($old_slot)内存 platformBundleRev=$live_old_rev != $old_rev → 调用 refresh-platform-bundle 刷回旧 bundle"
            local old_refresh_body old_rresp=""
            old_refresh_body="$(jq -cn --arg p "$old_bundle" '{bundlePath:$p}')"
            old_rresp="$(slot_priv_control_call "$old_slot" POST /internal/v5/refresh-platform-bundle "$old_refresh_body" 5 2>/dev/null || true)"
            if ! _jq_object_match "$old_rresp" --arg slot "$old_slot" --arg rev "$old_rev" \
              '.ok == true and (.slot // $slot) == $slot and .bundleRev == $rev'; then
              mark_deploy_recovery_required "dual-slot bundle rollback failed to refresh running old slot($old_slot) from $live_old_rev back to $old_rev(gen=$file_gen): ${old_rresp:-<empty>}"
              return 1
            fi
          fi
        fi
      fi
      echo "  ✓ 已回退 dual-slot platform bundle 至旧版本($old_rev)并正向核验 current + .env"
      ;;
    pending)
      echo "  · 清理尚未翻转的 pending dual-slot bundle transition(gen=$file_gen)"
      ;;
    *)
      mark_deploy_recovery_required "dual-slot bundle rollback encountered unknown transition status($status gen=$file_gen)"
      return 1
      ;;
  esac

  local del_b64
  del_b64="$(printf '%s' "$trans_file" | base64 -w0)" || return 1
  if ! timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $del_b64" <<'REMOTE'
set -Eeuo pipefail
path="$(printf '%s' "$1" | base64 -d)"
rm -f "$path"
sync -f "$(dirname "$path")" 2>/dev/null || sync
REMOTE
  then
    mark_deploy_recovery_required "dual-slot bundle rollback restored $old_rev but failed to remove $trans_file"
    return 1
  fi
  _reset_commercial_bundle_dual_slot_state
  return 0
}

clear_pending_dual_slot_bundle_transition_if_present() { # [generation]
  local generation="${1:-0}"
  [[ "$DRY" == 1 ]] && return 0
  local trans_file req_b64
  trans_file="$(_dual_slot_bundle_transition_file)"
  req_b64="$(jq -cn --arg path "$trans_file" --arg gen "$generation" '{path:$path,gen:$gen}' | base64 -w0)" || return 0
  timeout --signal=KILL 8s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
path="$(jq -r '.path' <<<"$req")"
gen="$(jq -r '.gen' <<<"$req")"
[[ -f "$path" ]] || exit 0
st="$(jq -r '.status // ""' "$path" 2>/dev/null || true)"
[[ "$st" == "pending" ]] || exit 0
if [[ -n "$gen" && "$gen" != "0" ]]; then
  fgen="$(jq -r '(.generation // "") | tostring' "$path" 2>/dev/null || true)"
  [[ "$fgen" == "$gen" ]] || exit 0
fi
rm -f "$path"
REMOTE
  _reset_commercial_bundle_dual_slot_state
  return 0
}

reconcile_dual_slot_bundle_transition_on_stable() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 对账 stable 态下可能遗留的 dual-slot bundle transition"
    return 0
  fi

  local read_out="" raw_json="" trans_file
  trans_file="$(_dual_slot_bundle_transition_file)"
  read_out="$(_read_remote_dual_slot_bundle_transition)" || {
    echo "✗ stable 恢复无法读取 dual-slot bundle transition 文件($trans_file)" >&2
    return 1
  }
  [[ "$read_out" != "ABSENT" ]] || return 0
  raw_json="${read_out#PRESENT:}"
  if ! _dual_slot_valid_transition "$raw_json"; then
    echo "✗ stable 恢复检测到损坏的 dual-slot bundle transition 文件($trans_file):$raw_json" >&2
    return 1
  fi

  local status cand_slot cand_rel prev_rel active_rel file_gen
  status="$(jq -r '.status // ""' <<<"$raw_json" 2>/dev/null || true)"
  cand_slot="$(jq -r '.candidateSlot // ""' <<<"$raw_json" 2>/dev/null || true)"
  cand_rel="$(_normalize_dual_slot_release_path "$(jq -r '.candidateRelease // ""' <<<"$raw_json" 2>/dev/null || true)")"
  prev_rel="$(_normalize_dual_slot_release_path "$(jq -r '.previousRelease // ""' <<<"$raw_json" 2>/dev/null || true)")"
  active_rel="$(_normalize_dual_slot_release_path "${DS_active_release:-}")"
  file_gen="$(jq -r '(.generation // "") | tostring' <<<"$raw_json" 2>/dev/null || true)"

  if [[ "$status" == "applied" && "${DS_active_slot:-}" == "$cand_slot" && -n "$active_rel" && "$active_rel" == "$cand_rel" ]]; then
    if jq -e '.schemaVersion==2' >/dev/null <<<"$raw_json"; then
      [[ "$file_gen" == "${DS_generation:-}" ]] || return 1
      if [[ -n "${DS_previous_active_release:-}" ]]; then
        [[ "$prev_rel" == "$(_normalize_dual_slot_release_path "$DS_previous_active_release")" ]] || return 1
      fi
      commit_dual_slot_bundle_transition_history "$cand_rel" "$prev_rel" "$file_gen"
      return $?
    fi
    local remote_lib req_b64
    remote_lib="${OC_HOTCFG_REMOTE_LIB:-${HOTCFG_REMOTE_LIB:-/var/lib/openclaude-v5/.deploy-lib/v5-runtime-release-lib.sh}}"
    hotcfg_ship_lib || return 1
    req_b64="$(jq -cn \
      --arg transFile "$trans_file" \
      --arg remoteLib "$remote_lib" \
      --arg fallbackLib "${RUNTIME_LIB:-}" \
      --arg platformRoot "$OC_HOTCFG_PLATFORM_ROOT" \
      --arg releasesRoot "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}" \
      --arg envFile "$V5_ENV" \
      --arg histFile "$OC_HOTCFG_HISTORY" \
      --arg candRel "$cand_rel" \
      --arg prevRel "$prev_rel" \
      '{
        transFile: $transFile,
        remoteLib: $remoteLib,
        fallbackLib: $fallbackLib,
        platformRoot: $platformRoot,
        releasesRoot: $releasesRoot,
        envFile: $envFile,
        histFile: $histFile,
        candRel: $candRel,
        prevRel: $prevRel
      }' | base64 -w0)" || return 1
    timeout --signal=KILL 15s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE' || return 1
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
trans_file="$(jq -r '.transFile' <<<"$req")"
remote_lib="$(jq -r '.remoteLib' <<<"$req")"
fallback_lib="$(jq -r '.fallbackLib' <<<"$req")"
platform_root="$(jq -r '.platformRoot' <<<"$req")"
releases_root="$(jq -r '.releasesRoot' <<<"$req")"
env_file="$(jq -r '.envFile' <<<"$req")"
hist_file="$(jq -r '.histFile' <<<"$req")"
cand_rel="$(jq -r '.candRel' <<<"$req")"
prev_rel="$(jq -r '.prevRel' <<<"$req")"

[[ -f "$trans_file" ]] || exit 0
doc="$(cat "$trans_file")"
[[ "$(jq -r '.status // ""' <<<"$doc")" == "applied" ]] || exit 1
new_bundle="$(jq -r '.newBundle' <<<"$doc")"
image="$(jq -r '.image' <<<"$doc")"
image_id="$(jq -r '.imageId' <<<"$doc")"
runtime_release="$(jq -r '.runtimeRelease' <<<"$doc")"

export OC_HOTCFG_PLATFORM_ROOT="$platform_root"
export OC_HOTCFG_RELEASES_ROOT="$releases_root"
export OC_HOTCFG_ENV_FILE="$env_file"
export OC_HOTCFG_HISTORY="$hist_file"
if [[ -f "$remote_lib" ]]; then
  # shellcheck disable=SC1090
  . "$remote_lib"
elif [[ -n "$fallback_lib" && -f "$fallback_lib" ]]; then
  # shellcheck disable=SC1090
  . "$fallback_lib"
else
  echo "FATAL: missing runtime release lib ($remote_lib)" >&2
  exit 1
fi

last="$(oc_hotcfg_history_last_committed "$hist_file")"
if [[ -z "$last" ]] || ! jq -e --arg m "$cand_rel" --arg b "$new_bundle" '.masterRelease == $m and .bundle == $b' >/dev/null 2>&1 <<<"$last"; then
  oc_hotcfg_history_append "$hist_file" "$image" "$image_id" "$runtime_release" "$new_bundle" "$cand_rel" "" "joint" "$prev_rel"
fi
if [[ -f "$env_file" ]]; then
  oc_hotcfg_rotate_env_baks "$env_file" 10 || true
fi
rm -f "$trans_file"
oc_hotcfg_fsync_path "$(dirname "$trans_file")" || true
REMOTE
    echo "  ✓ stable 恢复已幂等对账 dual-slot bundle history(master=$cand_rel, gen=$file_gen)并清理状态文件"
    return 0
  fi

  if [[ "$status" == "pending" && "$active_rel" != "$cand_rel" ]]; then
    local del_b64
    del_b64="$(printf '%s' "$trans_file" | base64 -w0)" || return 1
    timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $del_b64" <<'REMOTE' || return 1
set -Eeuo pipefail
path="$(printf '%s' "$1" | base64 -d)"
rm -f "$path"
sync -f "$(dirname "$path")" 2>/dev/null || sync
REMOTE
    echo "  ✓ stable 恢复已清理过期 pending dual-slot bundle transition(gen=$file_gen, candidate=$cand_rel != active=${active_rel:-<empty>})"
    return 0
  fi

  echo "✗ stable 恢复发现不一致的 dual-slot bundle transition(status=${status:-<empty>}, gen=${file_gen:-<empty>}, active=${DS_active_slot:-<none>}:${active_rel:-<empty>}, candidate=${cand_slot:-<none>}:${cand_rel:-<empty>})— fail-closed 拒绝静默清理" >&2
  return 1
}
