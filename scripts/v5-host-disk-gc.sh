#!/usr/bin/env bash
# =============================================================================
# v5-host-disk-gc.sh — Release-window-safe host disk GC for V5 Selfhost
# (OCV5-1148 / Subtask 4.4).
#
# Modes:
#   --dry-run   Default. Read-only inspection; reports protected set & candidates.
#   --apply     Execute tiered deletions and docker prune after all gates pass.
#   --help      Show usage and exit 0.
#
# Safety contract (fail-closed, SAFE_SKIP=75 with ZERO deletions):
#   1. Cutover state (/run/openclaude-v5-selfhost/cutover-survivor.state) must
#      be absent or have phase=committed.
#   2. No active deploy-v5-selfhost.sh / deploy-v5.sh process may be running.
#   3. Protection set (oc-v5-u* images, OC_RUNTIME_IMAGE_ID, last 2
#      OC_HOTCFG_HISTORY tuples, live/slot-A/slot-B/prev/donor paths,
#      worktrees-registry.json, lease.db*, frontdoor-state.json) must resolve
#      cleanly before any deletion candidate is computed.
# =============================================================================

set -Eeuo pipefail

SAFE_SKIP=75

MODE="dry-run"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: v5-host-disk-gc.sh [--dry-run | --apply]

Options:
  --dry-run   Preview protected items and reclaimable targets without deleting (default).
  --apply     Delete non-protected stale images/caches/orphans and prune Docker builder cache.
  -h, --help  Show this help message.

Exit codes:
  0   Completed cleanly.
  75  SAFE_SKIP — active deploy/cutover window or protection-set resolution failure (zero deletions).
EOF
      exit 0
      ;;
    *)
      printf 'ERROR: unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

die_safe() {
  printf 'SAFE-SKIP: v5-host-disk-gc: %s\n' "$*" >&2
  exit "$SAFE_SKIP"
}

DOCKER_BIN="${OC_DISK_GC_DOCKER_BIN:-docker}"
STATE_FILE="${OC_DISK_GC_STATE_FILE:-/run/openclaude-v5-selfhost/cutover-survivor.state}"
DEPLOY_LOCK_FILE="${OC_DISK_GC_DEPLOY_LOCK:-/run/openclaude-v5-selfhost/deploy.lock}"
ENV_FILE="${OC_DISK_GC_ENV_FILE:-/etc/openclaude/commercial-v5-selfhost.env}"
HISTORY_FILE="${OC_DISK_GC_HISTORY_FILE:-/etc/openclaude/runtime-tuple-selfhost.history}"
OPT_DIR="${OC_DISK_GC_OPT_DIR:-/opt/openclaude}"
VAR_DIR="${OC_DISK_GC_VAR_DIR:-/var/lib/openclaude-v5-selfhost}"
REGISTRY_FILE="${OC_DISK_GC_REGISTRY_FILE:-$OPT_DIR/worktrees-registry.json}"
CONTAINER_PREFIX="${OC_DISK_GC_CONTAINER_PREFIX:-oc-v5-u}"

IMAGE_MAX_AGE_DAYS="${OC_DISK_GC_IMAGE_MAX_AGE_DAYS:-7}"
CACHE_MAX_AGE_DAYS="${OC_DISK_GC_CACHE_MAX_AGE_DAYS:-14}"
ORPHAN_MAX_AGE_DAYS="${OC_DISK_GC_ORPHAN_MAX_AGE_DAYS:-7}"
BUILDER_PRUNE_UNTIL="${OC_DISK_GC_BUILDER_UNTIL:-168h}"

for n in "$IMAGE_MAX_AGE_DAYS" "$CACHE_MAX_AGE_DAYS" "$ORPHAN_MAX_AGE_DAYS"; do
  [[ "$n" =~ ^[0-9]+$ ]] || die_safe "invalid age threshold: $n"
done

command -v "$DOCKER_BIN" >/dev/null 2>&1 || die_safe "docker is unavailable"
command -v jq >/dev/null 2>&1 || die_safe "jq is unavailable"
command -v find >/dev/null 2>&1 || die_safe "find is unavailable"
command -v date >/dev/null 2>&1 || die_safe "date is unavailable"

# ── Gate 1: Cutover survivor state & active deploy exclusivity ───────────────
if [[ -e "$STATE_FILE" || -L "$STATE_FILE" ]]; then
  [[ -f "$STATE_FILE" && -r "$STATE_FILE" ]] || die_safe "unreadable cutover state: $STATE_FILE"
  cutover_phase="$(grep -E '^phase=' "$STATE_FILE" | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
  [[ "$cutover_phase" == "committed" ]] || die_safe "cutover-survivor.state phase='$cutover_phase' (expected committed)"
fi

if [[ "${OC_DISK_GC_SKIP_PROCESS_CHECK:-0}" != "1" ]] && command -v pgrep >/dev/null 2>&1; then
  active_deploys="$(pgrep -f 'deploy-v5-selfhost\.sh|deploy-v5\.sh' 2>/dev/null | grep -vxE "$$|$PPID" || true)"
  if [[ -n "$active_deploys" ]]; then
    die_safe "active deploy process detected: $(printf '%s' "$active_deploys" | tr '\n' ' ')"
  fi
fi

if [[ "$MODE" == "apply" && -e "$DEPLOY_LOCK_FILE" ]] && command -v flock >/dev/null 2>&1; then
  exec 9<"$DEPLOY_LOCK_FILE" || die_safe "cannot open deploy lock: $DEPLOY_LOCK_FILE"
  flock -n 9 || die_safe "deploy lock is currently held: $DEPLOY_LOCK_FILE"
fi

# ── Gate 2: Resolve complete protection set before computing deletions ───────
declare -A protected_image_ids=()
declare -A protected_image_refs=()
declare -A protected_paths=()
declare -A retired_worktree_paths=()

normalize_image_id() {
  local raw="$1"
  raw="${raw#sha256:}"
  printf '%s' "$raw"
}

add_protected_image_id() {
  local raw="$1" norm
  [[ -n "$raw" ]] || return 0
  norm="$(normalize_image_id "$raw")"
  [[ "$norm" =~ ^[0-9a-f]{12,64}$ ]] || die_safe "invalid protected image id: $raw"
  protected_image_ids["$norm"]=1
  protected_image_ids["${norm:0:12}"]=1
}

add_protected_path() {
  local p="$1" resolved
  [[ -n "$p" ]] || return 0
  protected_paths["${p%/}"]=1
  if [[ -e "$p" || -L "$p" ]]; then
    resolved="$(readlink -f -- "$p" 2>/dev/null || true)"
    [[ -n "$resolved" ]] && protected_paths["${resolved%/}"]=1
  fi
  return 0
}

is_protected_path() {
  local candidate="${1%/}" resolved=""
  [[ -n "${protected_paths[$candidate]:-}" ]] && return 0
  if [[ -e "$candidate" || -L "$candidate" ]]; then
    resolved="$(readlink -f -- "$candidate" 2>/dev/null || true)"
    resolved="${resolved%/}"
    [[ -n "$resolved" && -n "${protected_paths[$resolved]:-}" ]] && return 0
  fi
  return 1
}

# (a) Inspect active/stopped oc-v5-u* containers
cids="$("$DOCKER_BIN" ps -a --filter "name=^/?${CONTAINER_PREFIX}" --format '{{.ID}}' 2>/dev/null)" \
  || die_safe "failed to list ${CONTAINER_PREFIX}* containers"
while IFS= read -r cid; do
  [[ -n "$cid" ]] || continue
  line="$("$DOCKER_BIN" inspect --format '{{.Image}}{{"\t"}}{{.Config.Image}}' "$cid" 2>/dev/null)" \
    || die_safe "failed to inspect container $cid"
  c_img_id="${line%%$'\t'*}"
  c_img_ref="${line#*$'\t'}"
  add_protected_image_id "$c_img_id"
  [[ -n "$c_img_ref" ]] && protected_image_refs["$c_img_ref"]=1
done <<<"$cids"

# (b) Parse commercial-v5-selfhost.env for OC_RUNTIME_IMAGE_ID and tuple paths
[[ -f "$ENV_FILE" && -r "$ENV_FILE" ]] || die_safe "unreadable env file: $ENV_FILE"
env_img_id="$(grep -E '^OC_RUNTIME_IMAGE_ID=' "$ENV_FILE" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '[:space:]' || true)"
[[ -n "$env_img_id" ]] || die_safe "OC_RUNTIME_IMAGE_ID missing in $ENV_FILE"
add_protected_image_id "$env_img_id"

env_img_ref="$(grep -E '^OC_RUNTIME_IMAGE=' "$ENV_FILE" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '[:space:]' || true)"
[[ -n "$env_img_ref" ]] && protected_image_refs["$env_img_ref"]=1

env_rt_rel="$(grep -E '^OC_RUNTIME_RELEASE=' "$ENV_FILE" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '[:space:]' || true)"
env_bundle="$(grep -E '^OC_PLATFORM_BUNDLE=' "$ENV_FILE" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '[:space:]' || true)"
add_protected_path "$env_rt_rel"
add_protected_path "$env_bundle"

# (c) Parse last 2 OC_HOTCFG_HISTORY records
if [[ -e "$HISTORY_FILE" ]]; then
  [[ -f "$HISTORY_FILE" && -r "$HISTORY_FILE" ]] || die_safe "unreadable history file: $HISTORY_FILE"
  hist_tail="$(grep -v '^[[:space:]]*$' "$HISTORY_FILE" | tail -n 2 || true)"
  while IFS= read -r hline; do
    [[ -n "$hline" ]] || continue
    jq -e 'type == "object"' >/dev/null 2>&1 <<<"$hline" \
      || die_safe "malformed JSON in $HISTORY_FILE"
    h_img_id="$(jq -r '.image_id // empty' <<<"$hline")"
    h_img_ref="$(jq -r '.image // empty' <<<"$hline")"
    h_rel="$(jq -r '.release // empty' <<<"$hline")"
    h_bun="$(jq -r '.bundle // empty' <<<"$hline")"
    h_mrel="$(jq -r '.masterRelease // empty' <<<"$hline")"
    h_pmrel="$(jq -r '.previousMasterRelease // empty' <<<"$hline")"
    [[ -n "$h_img_id" ]] && add_protected_image_id "$h_img_id"
    [[ -n "$h_img_ref" ]] && protected_image_refs["$h_img_ref"]=1
    add_protected_path "$h_rel"
    add_protected_path "$h_bun"
    add_protected_path "$h_mrel"
    add_protected_path "$h_pmrel"
  done <<<"$hist_tail"
fi

# (d) Protect live, slot-A, slot-B, prev, donor, and critical state files
add_protected_path "$OPT_DIR/openclaude-v5-selfhost-live"
add_protected_path "$OPT_DIR/openclaude-v5-selfhost-slot-A"
add_protected_path "$OPT_DIR/openclaude-v5-selfhost-slot-B"
add_protected_path "$OPT_DIR/openclaude-v5-selfhost"
add_protected_path "$OPT_DIR/openclaude-v5-aurora"
if [[ -f "$OPT_DIR/openclaude-v5-selfhost-releases/.prev-release" && ! -L "$OPT_DIR/openclaude-v5-selfhost-releases/.prev-release" ]]; then
  prev_rel="$(tr -d '[:space:]' < "$OPT_DIR/openclaude-v5-selfhost-releases/.prev-release" || true)"
  if [[ -n "$prev_rel" ]]; then
    case "$prev_rel" in
      /*) add_protected_path "$prev_rel" ;;
      *) add_protected_path "$OPT_DIR/openclaude-v5-selfhost-releases/$prev_rel" ;;
    esac
  fi
fi

add_protected_path "$VAR_DIR/lease.db"
add_protected_path "$VAR_DIR/lease.db-shm"
add_protected_path "$VAR_DIR/lease.db-wal"
add_protected_path "$VAR_DIR/frontdoor-state.json"

# (e) Parse worktrees-registry.json (active worktrees protected; retired/removed tracked)
if [[ -e "$REGISTRY_FILE" ]]; then
  [[ -f "$REGISTRY_FILE" && -r "$REGISTRY_FILE" ]] || die_safe "unreadable registry: $REGISTRY_FILE"
  jq -e '.worktrees | type == "object"' "$REGISTRY_FILE" >/dev/null 2>&1 \
    || die_safe "invalid JSON structure in $REGISTRY_FILE"
  while IFS=$'\t' read -r wt_path wt_status; do
    [[ -n "$wt_path" ]] || continue
    if [[ "$wt_status" == "retired" || "$wt_status" == "removed" ]]; then
      retired_worktree_paths["${wt_path%/}"]=1
    else
      add_protected_path "$wt_path"
    fi
  done < <(jq -r '.worktrees | to_entries[] | [.key, (.value.status // "active")] | @tsv' "$REGISTRY_FILE")
fi

# Protect active git worktrees registered in main donor repos
for donor_repo in "$OPT_DIR/openclaude-v5-selfhost" "$OPT_DIR/openclaude-v5-aurora"; do
  if [[ -d "$donor_repo/.git" || -f "$donor_repo/.git" ]] && command -v git >/dev/null 2>&1; then
    while IFS= read -r wt_line; do
      if [[ "$wt_line" == worktree\ * ]]; then
        add_protected_path "${wt_line#worktree }"
      fi
    done < <(git -c safe.directory='*' -C "$donor_repo" worktree list --porcelain 2>/dev/null || true)
  fi
done

(( ${#protected_image_ids[@]} > 0 )) || die_safe "protected image set resolved empty"

# ── Helpers for size & age parsing ───────────────────────────────────────────
if [[ -n "${OC_DISK_GC_NOW_EPOCH:-}" && "${OC_DISK_GC_NOW_EPOCH}" =~ ^[0-9]+$ ]]; then
  NOW_EPOCH="$OC_DISK_GC_NOW_EPOCH"
else
  NOW_EPOCH="$(date -u +%s)"
fi

parse_docker_created_epoch() {
  local raw="$1" cleaned epoch
  # GNU date rejects trailing timezone abbreviations like " +0000 UTC"; strip trailing " UTC"/" +0000 UTC" safely.
  cleaned="$(printf '%s' "$raw" | sed -E 's/ [A-Z]{2,5}$//')"
  epoch="$(date -u -d "$cleaned" +%s 2>/dev/null || true)"
  [[ "$epoch" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$epoch"
}

parse_human_size_bytes() {
  local raw="${1^^}" num unit
  if [[ "$raw" =~ ^([0-9]+(\.[0-9]+)?)(B|KB|KIB|MB|MIB|GB|GIB|TB|TIB)$ ]]; then
    num="${BASH_REMATCH[1]}"
    unit="${BASH_REMATCH[3]}"
    awk -v n="$num" -v u="$unit" 'BEGIN {
      m = 1;
      if (u == "KB") m = 1000;
      else if (u == "KIB") m = 1024;
      else if (u == "MB") m = 1000^2;
      else if (u == "MIB") m = 1024^2;
      else if (u == "GB") m = 1000^3;
      else if (u == "GIB") m = 1024^3;
      else if (u == "TB") m = 1000^4;
      else if (u == "TIB") m = 1024^4;
      printf "%.0f", n * m;
    }'
  else
    printf '0'
  fi
}

format_bytes() {
  local b="$1"
  awk -v b="$b" 'BEGIN {
    if (b >= 1073741824) printf "%.2fGiB", b / 1073741824;
    else if (b >= 1048576) printf "%.2fMiB", b / 1048576;
    else if (b >= 1024) printf "%.2fKiB", b / 1024;
    else printf "%dB", b;
  }'
}

entry_bytes() {
  local p="$1" kb
  kb="$(du -sk -- "$p" 2>/dev/null | awk '{print $1}' || true)"
  if [[ "$kb" =~ ^[0-9]+$ ]]; then
    printf '%s' "$(( kb * 1024 ))"
  else
    printf '0'
  fi
}

# ── Tier 1: Old non-protected openclaude-runtime Docker images (>7d) ─────────
images_raw="$("$DOCKER_BIN" images --no-trunc --format '{{.ID}}{{"\t"}}{{.Repository}}:{{.Tag}}{{"\t"}}{{.CreatedAt}}{{"\t"}}{{.Size}}' 2>/dev/null)" \
  || die_safe "failed to list docker images"

declare -A seen_delete_img_ids=()
declare -a delete_image_ids=()
declare -a delete_image_summaries=()
declare -A seen_protected_img_display=()
reclaim_bytes=0
protected_image_count=0

while IFS=$'\t' read -r img_id img_ref img_created img_size; do
  [[ -n "$img_id" ]] || continue
  [[ "$img_ref" == *openclaude-runtime* ]] || continue
  norm_id="$(normalize_image_id "$img_id")"
  short_id="${norm_id:0:12}"

  if [[ -n "${protected_image_ids[$norm_id]:-}" || -n "${protected_image_ids[$short_id]:-}" || -n "${protected_image_refs[$img_ref]:-}" ]]; then
    if [[ -z "${seen_protected_img_display[$short_id]:-}" ]]; then
      seen_protected_img_display["$short_id"]=1
      (( protected_image_count += 1 ))
      printf '[PROTECTED] image=%s ref=%s size=%s\n' "$short_id" "$img_ref" "$img_size"
    fi
    continue
  fi

  created_epoch="$(parse_docker_created_epoch "$img_created")" \
    || die_safe "cannot parse CreatedAt for image $short_id: $img_created"
  age_days="$(( (NOW_EPOCH - created_epoch) / 86400 ))"
  if (( age_days > IMAGE_MAX_AGE_DAYS )); then
    if [[ -z "${seen_delete_img_ids[$norm_id]:-}" ]]; then
      seen_delete_img_ids["$norm_id"]=1
      sz_b="$(parse_human_size_bytes "$img_size")"
      (( reclaim_bytes += sz_b ))
      delete_image_ids+=("$img_id")
      delete_image_summaries+=("${short_id} (${img_ref}, age=${age_days}d, size=${img_size})")
      printf '[CANDIDATE] image=%s ref=%s age=%sd size=%s\n' "$short_id" "$img_ref" "$age_days" "$img_size"
    fi
  else
    printf '[KEEP_YOUNG] image=%s ref=%s age=%sd size=%s\n' "$short_id" "$img_ref" "$age_days" "$img_size"
  fi
done <<<"$images_raw"

# ── Tier 3: Stale /var/lib/openclaude-v5-selfhost caches (>14d) ──────────────
tmp_gc_dir="$(mktemp -d)" || die_safe "cannot allocate temp dir"
trap 'rm -rf -- "$tmp_gc_dir"' EXIT
var_delete_list="$tmp_gc_dir/var-delete.nul"
: > "$var_delete_list"
delete_var_count=0

for sub in artifact-cache box-replay-messages host-log-policy-evidence; do
  dir="$VAR_DIR/$sub"
  [[ -d "$dir" ]] || continue
  sub_list="$tmp_gc_dir/sub-${sub}.nul"
  : > "$sub_list"
  sub_count=0
  while IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] var_entry=%s\n' "$entry"
      continue
    fi
    printf '%s\0' "$entry" >> "$sub_list"
    printf '%s\0' "$entry" >> "$var_delete_list"
    (( sub_count += 1 ))
    (( delete_var_count += 1 ))
  done < <(find -P "$dir" -mindepth 1 -maxdepth 1 -mtime +"$CACHE_MAX_AGE_DAYS" -print0 2>/dev/null || true)
  if (( sub_count > 0 )); then
    sub_kb="$(xargs -0 -r du -sk -- < "$sub_list" 2>/dev/null | awk '{s+=$1} END {print s+0}')"
    sub_b="$(( sub_kb * 1024 ))"
    (( reclaim_bytes += sub_b ))
    printf '[CANDIDATE] var_dir=%s count=%d size=%s (>%sd)\n' "$dir" "$sub_count" "$(format_bytes "$sub_b")" "$CACHE_MAX_AGE_DAYS"
  fi
done

# ── Tier 4: Orphaned / retired worktrees & tmp (>7d) ─────────────────────────
declare -a delete_orphan_paths=()
if [[ -d "$OPT_DIR/worktrees" ]]; then
  while IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] worktree=%s\n' "$entry"
      continue
    fi
    sz_b="$(entry_bytes "$entry")"
    (( reclaim_bytes += sz_b ))
    delete_orphan_paths+=("$entry")
    if [[ -n "${retired_worktree_paths[${entry%/}]:-}" ]]; then
      printf '[CANDIDATE] retired_worktree=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$ORPHAN_MAX_AGE_DAYS"
    else
      printf '[CANDIDATE] orphan_worktree=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$ORPHAN_MAX_AGE_DAYS"
    fi
  done < <(find -P "$OPT_DIR/worktrees" -mindepth 1 -maxdepth 1 -mtime +"$ORPHAN_MAX_AGE_DAYS" -print0 2>/dev/null || true)
fi

if [[ -d "$OPT_DIR/tmp" ]]; then
  tmp_list="$tmp_gc_dir/tmp.nul"
  : > "$tmp_list"
  tmp_count=0
  while IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] tmp_entry=%s\n' "$entry"
      continue
    fi
    printf '%s\0' "$entry" >> "$tmp_list"
    delete_orphan_paths+=("$entry")
    (( tmp_count += 1 ))
  done < <(find -P "$OPT_DIR/tmp" -mindepth 1 -maxdepth 1 -mtime +"$ORPHAN_MAX_AGE_DAYS" -print0 2>/dev/null || true)
  if (( tmp_count > 0 )); then
    tmp_kb="$(xargs -0 -r du -sk -- < "$tmp_list" 2>/dev/null | awk '{s+=$1} END {print s+0}')"
    tmp_b="$(( tmp_kb * 1024 ))"
    (( reclaim_bytes += tmp_b ))
    printf '[CANDIDATE] tmp_dir=%s/tmp count=%d size=%s (>%sd)\n' "$OPT_DIR" "$tmp_count" "$(format_bytes "$tmp_b")" "$ORPHAN_MAX_AGE_DAYS"
  fi
fi

# ── Execute (only in --apply) ────────────────────────────────────────────────
if [[ "$MODE" == "apply" ]]; then
  for img_id in "${delete_image_ids[@]}"; do
    "$DOCKER_BIN" rmi "$img_id"
  done
  "$DOCKER_BIN" builder prune --filter "until=${BUILDER_PRUNE_UNTIL}" -f
  if (( delete_var_count > 0 )); then
    xargs -0 -r rm -rf -- < "$var_delete_list"
  fi
  for p in "${delete_orphan_paths[@]}"; do
    rm -rf -- "$p"
  done
else
  printf '[DRY_RUN] would run: %s builder prune --filter until=%s -f\n' "$DOCKER_BIN" "$BUILDER_PRUNE_UNTIL"
fi

printf 'summary mode=%s protected_images=%d delete_images=%d delete_var_entries=%d delete_orphan_entries=%d estimated_reclaim_bytes=%s estimated_reclaim_human=%s\n' \
  "$MODE" \
  "$protected_image_count" \
  "${#delete_image_ids[@]}" \
  "$delete_var_count" \
  "${#delete_orphan_paths[@]}" \
  "$reclaim_bytes" \
  "$(format_bytes "$reclaim_bytes")"

# ── Controlled Auto-GC stage (oc-auto-gc.ts) ─────────────────────────────────
if [[ "${SKIP_OC_AUTO_GC:-0}" != "1" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  AUTO_GC_SCRIPT="$SCRIPT_DIR/oc-auto-gc.ts"
  if [[ -f "$AUTO_GC_SCRIPT" ]]; then
    auto_gc_cmd=()
    if command -v tsx >/dev/null 2>&1; then
      auto_gc_cmd=(tsx "$AUTO_GC_SCRIPT")
    elif [[ -f "$SCRIPT_DIR/../node_modules/tsx/dist/cli.mjs" ]] && command -v node >/dev/null 2>&1; then
      auto_gc_cmd=(node "$SCRIPT_DIR/../node_modules/tsx/dist/cli.mjs" "$AUTO_GC_SCRIPT")
    elif command -v npx >/dev/null 2>&1; then
      auto_gc_cmd=(npx --no-install tsx "$AUTO_GC_SCRIPT")
    fi

    if (( ${#auto_gc_cmd[@]} > 0 )); then
      auto_gc_args=("--$MODE" --root "$OPT_DIR")
      [[ -e "$OPT_DIR/openclaude-v5-selfhost-live" ]] && auto_gc_args+=(--live-dir "$OPT_DIR/openclaude-v5-selfhost-live")
      [[ -e "$OPT_DIR/openclaude-v5-selfhost" ]] && auto_gc_args+=(--donor-dir "$OPT_DIR/openclaude-v5-selfhost")
      [[ -e "$OPT_DIR/openclaude-v5-aurora" ]] && auto_gc_args+=(--donor-dir "$OPT_DIR/openclaude-v5-aurora")
      if ! "${auto_gc_cmd[@]}" "${auto_gc_args[@]}"; then
        printf '[WARN] v5-host-disk-gc: oc-auto-gc.ts exited non-zero (non-blocking)\n' >&2
      fi
    else
      printf '[WARN] v5-host-disk-gc: skipping oc-auto-gc.ts (tsx/npx unavailable)\n' >&2
    fi
  fi
fi
