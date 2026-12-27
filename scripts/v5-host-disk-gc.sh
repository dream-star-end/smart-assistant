#!/usr/bin/env bash
# =============================================================================
# v5-host-disk-gc.sh — Release-window-safe host disk GC for V5 Selfhost
# (OCV5-1148 / Subtask 4.4).
#
# Modes:
#   --dry-run   Default. Read-only inspection; reports protected set & candidates.
#   --apply     Discover unlocked; bounded commit only after fresh release checks.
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
export LC_ALL=C
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD="$SCRIPT_DIR/lib/v5_disk_gc_guard.py"
TSX_HELPER="$SCRIPT_DIR/lib/v5_disk_gc_tsx.py"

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
  124/137  Commit deadline reached; some work may have completed. Re-scan, never replay a plan.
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

IS_DEFAULT_HOST_LAYOUT=0
if [[ -z "${OC_DISK_GC_OPT_DIR:-}" && -z "${OC_DISK_GC_VAR_DIR:-}" ]]; then
  IS_DEFAULT_HOST_LAYOUT=1
fi

DOCKER_BIN="${OC_DISK_GC_DOCKER_BIN:-docker}"
STATE_FILE="${OC_DISK_GC_STATE_FILE:-/run/openclaude-v5-selfhost/cutover-survivor.state}"
DEPLOY_LOCK_FILE="${OC_DISK_GC_DEPLOY_LOCK:-/run/openclaude-v5-selfhost/deploy.lock}"
ENV_FILE="${OC_DISK_GC_ENV_FILE:-/etc/openclaude/commercial-v5-selfhost.env}"
HISTORY_FILE="${OC_DISK_GC_HISTORY_FILE:-/etc/openclaude/runtime-tuple-selfhost.history}"
OPT_DIR="${OC_DISK_GC_OPT_DIR:-/opt/openclaude}"
VAR_DIR="${OC_DISK_GC_VAR_DIR:-/var/lib/openclaude-v5-selfhost}"
REGISTRY_FILE="${OC_DISK_GC_REGISTRY_FILE:-$OPT_DIR/worktrees-registry.json}"
CONTAINER_PREFIX="${OC_DISK_GC_CONTAINER_PREFIX:-oc-v5-u}"

if (( IS_DEFAULT_HOST_LAYOUT == 1 )); then
  LOG_DIR="${OC_DISK_GC_LOG_DIR:-/var/log/openclaude-v5-selfhost}"
  SYS_TMP_DIR="${OC_DISK_GC_SYS_TMP_DIR:-/tmp}"
  SESSION_BRAINS_DIR="${OC_DISK_GC_SESSION_BRAINS_DIR:-/var/lib/docker/volumes/oc-v5-data-u3/_data/antigravity-cli/session-brains}"
  ARTIFACT_CAS_OBJECTS_DIR="${OC_DISK_GC_ARTIFACT_CAS_DIR:-/root/.openclaude-v5-selfhost/artifact-cas/objects}"
  OCTEST_PG_ENABLED="${OC_DISK_GC_OCTEST_PG_ENABLED:-1}"
else
  LOG_DIR="${OC_DISK_GC_LOG_DIR:-$VAR_DIR/log/openclaude-v5-selfhost}"
  SYS_TMP_DIR="${OC_DISK_GC_SYS_TMP_DIR:-}"
  SESSION_BRAINS_DIR="${OC_DISK_GC_SESSION_BRAINS_DIR:-}"
  ARTIFACT_CAS_OBJECTS_DIR="${OC_DISK_GC_ARTIFACT_CAS_DIR:-}"
  OCTEST_PG_ENABLED="${OC_DISK_GC_OCTEST_PG_ENABLED:-0}"
fi
TSX_TMP_DIR="${OC_DISK_GC_TSX_TMP_DIR:-${SYS_TMP_DIR:+$SYS_TMP_DIR/tsx-0}}"
RUNTIME_RELEASES_DIR="${OC_DISK_GC_RUNTIME_RELEASES_DIR:-$VAR_DIR/runtime-releases}"
OCTEST_PG_PORT="${OC_DISK_GC_OCTEST_PG_PORT:-55432}"

IMAGE_MAX_AGE_DAYS="${OC_DISK_GC_IMAGE_MAX_AGE_DAYS:-7}"
CACHE_MAX_AGE_DAYS="${OC_DISK_GC_CACHE_MAX_AGE_DAYS:-14}"
ORPHAN_MAX_AGE_DAYS="${OC_DISK_GC_ORPHAN_MAX_AGE_DAYS:-7}"
SYS_TMP_MAX_AGE_DAYS="${OC_DISK_GC_SYS_TMP_MAX_AGE_DAYS:-2}"
SESSION_BRAINS_MAX_AGE_DAYS="${OC_DISK_GC_SESSION_BRAINS_MAX_AGE_DAYS:-14}"
ARTIFACT_CAS_MAX_AGE_DAYS="${OC_DISK_GC_ARTIFACT_CAS_MAX_AGE_DAYS:-3}"
TSX_TMP_MAX_AGE_MINUTES="${OC_DISK_GC_TSX_TMP_MAX_AGE_MINUTES:-360}"
RUNTIME_RELEASES_KEEP="${OC_DISK_GC_RUNTIME_RELEASES_KEEP:-2}"
RUNTIME_RELEASES_MIN_AGE_HOURS="${OC_DISK_GC_RUNTIME_RELEASES_MIN_AGE_HOURS:-6}"
BUILDER_PRUNE_UNTIL="${OC_DISK_GC_BUILDER_UNTIL:-168h}"

for n in "$IMAGE_MAX_AGE_DAYS" "$CACHE_MAX_AGE_DAYS" "$ORPHAN_MAX_AGE_DAYS" "$SYS_TMP_MAX_AGE_DAYS" "$SESSION_BRAINS_MAX_AGE_DAYS" "$ARTIFACT_CAS_MAX_AGE_DAYS" "$TSX_TMP_MAX_AGE_MINUTES" "$RUNTIME_RELEASES_KEEP" "$RUNTIME_RELEASES_MIN_AGE_HOURS"; do
  [[ "$n" =~ ^[0-9]+$ ]] || die_safe "invalid age threshold: $n"
done

command -v "$DOCKER_BIN" >/dev/null 2>&1 || die_safe "docker is unavailable"
command -v jq >/dev/null 2>&1 || die_safe "jq is unavailable"
command -v find >/dev/null 2>&1 || die_safe "find is unavailable"
command -v date >/dev/null 2>&1 || die_safe "date is unavailable"

# Only the private singleton spans discovery. A busy or unknown release
# window at either boundary is a zero-write skip, not a reason to wait.
command -v python3 >/dev/null || die_safe "python3 unavailable"
[[ -f "$GUARD" && -f "$TSX_HELPER" ]] || die_safe "missing disk GC helper"
check_processes() {
  local rc=0
  [[ "${OC_DISK_GC_SKIP_PROCESS_CHECK:-0}" != 1 ]] || return 0
  pgrep -f 'deploy-v5-selfhost\.sh|deploy-v5\.sh' >/dev/null 2>&1 || rc=$?
  [[ "$rc" == 1 ]] || die_safe "deploy process active or process check unavailable"
}
if [[ -e "$STATE_FILE" || -L "$STATE_FILE" ]]; then
  [[ -f "$STATE_FILE" && -r "$STATE_FILE" ]] || die_safe "unreadable cutover state: $STATE_FILE"
  cutover_phase="$(grep -E '^phase=' "$STATE_FILE" | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
  [[ "$cutover_phase" == "committed" ]] || die_safe "cutover-survivor.state phase='$cutover_phase' (expected committed)"
fi

check_processes
tmp_gc_dir="$(mktemp -d)" || die_safe "cannot allocate temp dir"
trap 'rm -rf -- "$tmp_gc_dir"' EXIT
: > "$tmp_gc_dir/candidates.nul"
guard() {
  python3 -I -B "$GUARD" "$1" "$DEPLOY_LOCK_FILE" "$VAR_DIR/lease.db" "$STATE_FILE" "$tmp_gc_dir"
}
if [[ "$MODE" == apply ]]; then
  command -v timeout >/dev/null && command -v flock >/dev/null || die_safe "missing timeout/flock"
  run_dir="${DEPLOY_LOCK_FILE%/*}"
  [[ -d "$run_dir" && ! -L "$run_dir" && -O "$run_dir" && ! -L "$run_dir/disk-gc.lock" ]] || die_safe "unsafe GC lock directory"
  [[ ! -e "$run_dir/disk-gc.lock" || -f "$run_dir/disk-gc.lock" ]] || die_safe "invalid GC lock"
  exec 8>>"$run_dir/disk-gc.lock" || die_safe "GC lock unavailable"
  flock -n 8 || die_safe "GC already running"
  guard probe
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
  [[ -L "$candidate" || ( ! -d "$candidate" && ! -f "$candidate" ) ]] && return 0
  [[ -n "${protected_paths[$candidate]:-}" ]] && return 0
  if [[ -e "$candidate" || -L "$candidate" ]]; then
    resolved="$(readlink -f -- "$candidate" 2>/dev/null || true)"
    resolved="${resolved%/}"
    [[ -n "$resolved" && -n "${protected_paths[$resolved]:-}" ]] && return 0
  fi
  return 1
}

load_protections() {
protected_image_ids=()
protected_image_refs=()
protected_paths=()
retired_worktree_paths=()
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
  registry_rows="$(jq -r '.worktrees | to_entries[] | [.key, (.value.status // "active")] | @tsv' "$REGISTRY_FILE")" || die_safe "registry read failed"
  while IFS=$'\t' read -r wt_path wt_status; do
    [[ -n "$wt_path" ]] || continue
    if [[ "$wt_status" == "retired" || "$wt_status" == "removed" ]]; then
      retired_worktree_paths["${wt_path%/}"]=1
    else
      add_protected_path "$wt_path"
    fi
  done <<<"$registry_rows"
fi

# Protect active git worktrees registered in main donor repos
for donor_repo in "$OPT_DIR/openclaude-v5-selfhost" "$OPT_DIR/openclaude-v5-aurora"; do
  if [[ -d "$donor_repo/.git" || -f "$donor_repo/.git" ]] && command -v git >/dev/null 2>&1; then
    wt_list="$(git -c safe.directory='*' -C "$donor_repo" worktree list --porcelain 2>/dev/null)" || die_safe "worktree registry unavailable"
    while IFS= read -r wt_line; do
      if [[ "$wt_line" == worktree\ * ]]; then
        add_protected_path "${wt_line#worktree }"
      fi
    done <<<"$wt_list"
  fi
done

(( ${#protected_image_ids[@]} > 0 )) || die_safe "protected image set resolved empty"

if [[ -n "$RUNTIME_RELEASES_DIR" && -d "$RUNTIME_RELEASES_DIR" && ! -L "$RUNTIME_RELEASES_DIR" ]]; then
  real_rt_dir="$(readlink -f -- "$RUNTIME_RELEASES_DIR" 2>/dev/null || printf '%s' "${RUNTIME_RELEASES_DIR%/}")"
  real_rt_dir="${real_rt_dir%/}"
  add_protected_path "$RUNTIME_RELEASES_DIR/runtime-current"
  add_protected_path "$RUNTIME_RELEASES_DIR/runtime-previous"
  running_cids="$("$DOCKER_BIN" ps -q 2>/dev/null)" || die_safe "failed to list running containers for runtime-releases mount check"
  while IFS= read -r cid; do
    [[ -n "$cid" ]] || continue
    mounts_raw="$("$DOCKER_BIN" inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$cid" 2>/dev/null)" \
      || die_safe "failed to inspect mounts for running container $cid"
    while IFS= read -r msrc; do
      [[ "$msrc" == /* ]] || continue
      add_protected_path "$msrc"
      msrc_real="$(readlink -f -- "$msrc" 2>/dev/null || printf '%s' "${msrc%/}")"
      if [[ "$msrc_real" == "$real_rt_dir/"* ]]; then
        rel_seg="${msrc_real#"$real_rt_dir"/}"
        rel_seg="${rel_seg%%/*}"
        if [[ "$rel_seg" == rel-* ]]; then add_protected_path "$real_rt_dir/$rel_seg"; fi
      fi
    done <<<"$mounts_raw"
  done <<<"$running_cids"
fi
}

# Canonicalize keys, not insertion order. Docker and git enumeration may
# legitimately be in different orders at the two boundaries.
snapshot() {
  {
    printf 'id:%s\0' "${!protected_image_ids[@]}"
    printf 'ref:%s\0' "${!protected_image_refs[@]}"
    printf 'path:%s\0' "${!protected_paths[@]}"
    printf 'retired:%s\0' "${!retired_worktree_paths[@]}"
    # A release can move into the newest-two set without a pin change.
    if [[ -d "$RUNTIME_RELEASES_DIR" && ! -L "$RUNTIME_RELEASES_DIR" ]]; then
      find -P "$RUNTIME_RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -name 'rel-*' -printf 'runtime:%D:%i:%T@:%f\0'
    fi
  } | sort -z > "$1"
}

load_protections
snapshot "$tmp_gc_dir/initial.nul"
printf '%s\0' "${!protected_paths[@]}" > "$tmp_gc_dir/protected.nul"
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
var_delete_list="$tmp_gc_dir/var-delete.nul"
: > "$var_delete_list"
delete_var_count=0

for sub in artifact-cache box-replay-messages host-log-policy-evidence; do
  dir="$VAR_DIR/$sub"
  [[ -d "$dir" ]] || continue
  sub_list="$tmp_gc_dir/sub-${sub}.nul"
  : > "$sub_list"
  sub_count=0
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] var_entry=%s\n' "$entry"
      continue
    fi
    printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
    printf '%s\0' "$entry" >> "$sub_list"
    printf '%s\0' "$entry" >> "$var_delete_list"
    (( sub_count += 1 ))
    (( delete_var_count += 1 ))
  done < <(find -P "$dir" -mindepth 1 -maxdepth 1 -mtime +"$CACHE_MAX_AGE_DAYS" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
  if (( sub_count > 0 )); then
    sub_kb="$( (xargs -0 -r du -sk -- < "$sub_list" 2>/dev/null || true) | awk '{s+=$1} END {print s+0}')"
    sub_b="$(( sub_kb * 1024 ))"
    (( reclaim_bytes += sub_b ))
    printf '[CANDIDATE] var_dir=%s count=%d size=%s (>%sd)\n' "$dir" "$sub_count" "$(format_bytes "$sub_b")" "$CACHE_MAX_AGE_DAYS"
  fi
done

# ── Tier 4: Orphaned / retired worktrees & tmp (>7d) ─────────────────────────
declare -a delete_orphan_paths=()
if [[ -d "$OPT_DIR/worktrees" ]]; then
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] worktree=%s\n' "$entry"
      continue
    fi
    sz_b="$(entry_bytes "$entry")"
    (( reclaim_bytes += sz_b ))
    printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
    delete_orphan_paths+=("$entry")
    if [[ -n "${retired_worktree_paths[${entry%/}]:-}" ]]; then
      printf '[CANDIDATE] retired_worktree=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$ORPHAN_MAX_AGE_DAYS"
    else
      printf '[CANDIDATE] orphan_worktree=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$ORPHAN_MAX_AGE_DAYS"
    fi
  done < <(find -P "$OPT_DIR/worktrees" -mindepth 1 -maxdepth 1 -mtime +"$ORPHAN_MAX_AGE_DAYS" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
fi

if [[ -d "$OPT_DIR/tmp" ]]; then
  tmp_list="$tmp_gc_dir/tmp.nul"
  : > "$tmp_list"
  tmp_count=0
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then
      printf '[PROTECTED] tmp_entry=%s\n' "$entry"
      continue
    fi
    printf '%s\0' "$entry" >> "$tmp_list"
    printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
    delete_orphan_paths+=("$entry")
    (( tmp_count += 1 ))
  done < <(find -P "$OPT_DIR/tmp" -mindepth 1 -maxdepth 1 -mtime +"$ORPHAN_MAX_AGE_DAYS" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
  if (( tmp_count > 0 )); then
    tmp_kb="$( (xargs -0 -r du -sk -- < "$tmp_list" 2>/dev/null || true) | awk '{s+=$1} END {print s+0}')"
    tmp_b="$(( tmp_kb * 1024 ))"
    (( reclaim_bytes += tmp_b ))
    printf '[CANDIDATE] tmp_dir=%s/tmp count=%d size=%s (>%sd)\n' "$OPT_DIR" "$tmp_count" "$(format_bytes "$tmp_b")" "$ORPHAN_MAX_AGE_DAYS"
  fi
fi

# ── Tier 5a: Stale /tmp build & queued-send artifacts (>2d, not in use) ──────
declare -a delete_sys_tmp_paths=()
if [[ -n "$SYS_TMP_DIR" && -d "$SYS_TMP_DIR" && ! -L "$SYS_TMP_DIR" ]]; then
  declare -a raw_sys_tmp_candidates=()
  declare -A sys_stamps=()
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    [[ -L "$entry" ]] && continue
    raw_sys_tmp_candidates+=("$entry")
    sys_stamps["$entry"]="$stamp"
  done < <(
    find -P "$SYS_TMP_DIR" -mindepth 1 -maxdepth 1 \
      \( -name 'queued-send-app-*' -o -name 'oc-profile-worker-build-*' \) \
      -mtime +"$SYS_TMP_MAX_AGE_DAYS" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true
  )

  if (( ${#raw_sys_tmp_candidates[@]} > 0 )); then
    real_sys_tmp="$(readlink -f -- "$SYS_TMP_DIR" 2>/dev/null || printf '%s' "${SYS_TMP_DIR%/}")"
    real_sys_tmp="${real_sys_tmp%/}"
    declare -A busy_sys_tmp_bases=()
    if [[ -d /proc ]]; then
      while IFS= read -r target_path; do
        [[ "$target_path" == "$real_sys_tmp/"* ]] || continue
        rel_sub="${target_path#"$real_sys_tmp"/}"
        top_seg="${rel_sub%%/*}"
        [[ -n "$top_seg" ]] && busy_sys_tmp_bases["$top_seg"]=1
      done < <(
        printf '%s\0' /proc/[0-9]*/cwd /proc/[0-9]*/fd/* 2>/dev/null \
          | xargs -0 -r readlink -- 2>/dev/null || true
      )
    fi

    for entry in "${raw_sys_tmp_candidates[@]}"; do
      stamp="${sys_stamps[$entry]}"
      if is_protected_path "$entry"; then
        printf '[PROTECTED] sys_tmp=%s\n' "$entry"
        continue
      fi
      base_entry="$(basename "$entry")"
      if [[ -n "${busy_sys_tmp_bases[$base_entry]:-}" ]] \
        || { command -v fuser >/dev/null 2>&1 && fuser -s "$entry" 2>/dev/null; }; then
        printf '[KEEP_BUSY] sys_tmp=%s\n' "$entry"
        continue
      fi
      if [[ -d "$entry" ]] && [[ -n "$(find -P "$entry" ! -mtime +"$SYS_TMP_MAX_AGE_DAYS" -print -quit 2>/dev/null || true)" ]]; then
        printf '[KEEP_YOUNG] sys_tmp=%s\n' "$entry"
        continue
      fi
      sz_b="$(entry_bytes "$entry")"
      (( reclaim_bytes += sz_b ))
      printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
      delete_sys_tmp_paths+=("$entry")
      printf '[CANDIDATE] sys_tmp=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$SYS_TMP_MAX_AGE_DAYS"
    done
  fi
fi

# ── Tier 5b: Idle *_test databases on local test PG cluster (:55432 ONLY) ────
declare -a delete_octest_dbs=()
# Idle does not mean abandoned: stable fixtures can be between runs and
# gate slots between workers. Only gateTestDb can verify the ownership token.
octest_gc_candidate() {
  [[ "$1" =~ ^[a-zA-Z0-9_]+_test$ && "$1" != openclaude_test &&
     "$1" != openclaude_commercial_test && "$1" != ocv5_gate_* ]]
}
run_octest_psql() {
  if [[ -n "${OC_DISK_GC_PSQL_BIN:-}" ]]; then
    "$OC_DISK_GC_PSQL_BIN" -p "$OCTEST_PG_PORT" -d postgres "$@"
  elif [[ "$(id -u)" -eq 0 ]] && command -v runuser >/dev/null 2>&1; then
    runuser -u postgres -- psql -p "$OCTEST_PG_PORT" -d postgres "$@"
  elif [[ "$(id -u)" -eq 0 ]] && command -v sudo >/dev/null 2>&1; then
    sudo -u postgres psql -p "$OCTEST_PG_PORT" -d postgres "$@"
  else
    psql -p "$OCTEST_PG_PORT" -d postgres "$@"
  fi
}

is_octest_pg_reachable() {
  if [[ -n "${OC_DISK_GC_PG_ISREADY_BIN:-}" ]]; then
    "$OC_DISK_GC_PG_ISREADY_BIN" -p "$OCTEST_PG_PORT" -q >/dev/null 2>&1
    return $?
  fi
  command -v pg_isready >/dev/null 2>&1 || return 1
  pg_isready -p "$OCTEST_PG_PORT" -q >/dev/null 2>&1
}

if [[ "$OCTEST_PG_ENABLED" == "1" ]]; then
  if [[ "$OCTEST_PG_PORT" != 55432 ]]; then
    printf '[WARN] v5-host-disk-gc: refusing octest PG GC on forbidden/invalid port=%s\n' "$OCTEST_PG_PORT" >&2
  elif is_octest_pg_reachable; then
    octest_query="SELECT d.datname || E'\t' || pg_database_size(d.oid)
FROM pg_database d
WHERE current_setting('port')::int = ${OCTEST_PG_PORT}
  AND current_setting('port')::int = 55432
  AND d.datistemplate = false
  AND d.datallowconn = true
  AND d.datname LIKE '%\\_test' ESCAPE '\\'
  AND d.datname ~ '^[a-zA-Z0-9_]+_test$'
  AND d.datname !~ '^ocv5_gate_'
  AND d.datname NOT IN ('openclaude_test', 'openclaude_commercial_test', 'postgres', 'template0', 'template1', 'openclaude_v5_selfhost', 'openclaude_personal_sessions')
  AND NOT EXISTS (
    SELECT 1 FROM pg_stat_activity a
    WHERE a.datid = d.oid
      AND a.pid <> pg_backend_pid()
  )
ORDER BY d.datname;"
    if octest_rows="$(run_octest_psql -X -A -t -q -c "$octest_query" 2>/dev/null)"; then
      while IFS=$'\t' read -r db_name db_bytes; do
        [[ -n "$db_name" ]] || continue
        octest_gc_candidate "$db_name" || continue
        [[ "$db_bytes" =~ ^[0-9]+$ ]] || db_bytes=0
        (( reclaim_bytes += db_bytes ))
        delete_octest_dbs+=("$db_name")
        printf '[CANDIDATE] octest_db=%s port=%s size=%s\n' "$db_name" "$OCTEST_PG_PORT" "$(format_bytes "$db_bytes")"
      done <<<"$octest_rows"
    else
      printf '[WARN] v5-host-disk-gc: failed to query octest PG on port %s (skipping DB GC)\n' "$OCTEST_PG_PORT" >&2
    fi
  fi
fi

# ── Tier 5c: Historical antigravity-cli session-brains subdirs (>14d) ────────
declare -a delete_session_brain_paths=()
if [[ -n "$SESSION_BRAINS_DIR" && -d "$SESSION_BRAINS_DIR" && ! -L "$SESSION_BRAINS_DIR" ]]; then
  parent_brains_dir="$(dirname "$SESSION_BRAINS_DIR")"
  if [[ ! -L "$parent_brains_dir" ]]; then
    while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
      [[ -d "$entry" && ! -L "$entry" ]] || continue
      if is_protected_path "$entry"; then
        printf '[PROTECTED] session_brain=%s\n' "$entry"
        continue
      fi
      if [[ -n "$(find -P "$entry" ! -mtime +"$SESSION_BRAINS_MAX_AGE_DAYS" -print -quit 2>/dev/null || true)" ]]; then
        continue
      fi
      sz_b="$(entry_bytes "$entry")"
      (( reclaim_bytes += sz_b ))
      printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
      delete_session_brain_paths+=("$entry")
      printf '[CANDIDATE] session_brain=%s size=%s (>%sd)\n' "$entry" "$(format_bytes "$sz_b")" "$SESSION_BRAINS_MAX_AGE_DAYS"
    done < <(find -P "$SESSION_BRAINS_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +"$SESSION_BRAINS_MAX_AGE_DAYS" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
  fi
fi

# ── Tier 5d: Stale artifact-cas/objects files (>3d) ──────────────────────────
artifact_cas_delete_list="$tmp_gc_dir/artifact-cas-delete.nul"
: > "$artifact_cas_delete_list"
delete_artifact_cas_count=0
if [[ -n "$ARTIFACT_CAS_OBJECTS_DIR" && -d "$ARTIFACT_CAS_OBJECTS_DIR" && ! -L "$ARTIFACT_CAS_OBJECTS_DIR" ]]; then
  cas_min_age_mins="$(( ARTIFACT_CAS_MAX_AGE_DAYS * 1440 ))"
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    if is_protected_path "$entry"; then continue; fi
    printf '%s\0%s\0' "$stamp" "$entry" >> "$tmp_gc_dir/candidates.nul"
    printf '%s\0' "$entry" >> "$artifact_cas_delete_list"
    (( delete_artifact_cas_count += 1 ))
  done < <(find -P "$ARTIFACT_CAS_OBJECTS_DIR" -mindepth 1 -maxdepth 2 -type f -mmin +"$cas_min_age_mins" -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
  if (( delete_artifact_cas_count > 0 )); then
    cas_kb="$( (xargs -0 -r du -sk -- < "$artifact_cas_delete_list" 2>/dev/null || true) | awk '{s+=$1} END {print s+0}')"
    cas_b="$(( cas_kb * 1024 ))"
    (( reclaim_bytes += cas_b ))
    printf '[CANDIDATE] artifact_cas_dir=%s count=%d size=%s (>%sd)\n' "$ARTIFACT_CAS_OBJECTS_DIR" "$delete_artifact_cas_count" "$(format_bytes "$cas_b")" "$ARTIFACT_CAS_MAX_AGE_DAYS"
  fi
fi

# ── Tier 5e: one flat TSX inventory; repeat the busy check at commit ───────
tsx_sweep() {
  python3 -I -B "$TSX_HELPER" "$1" "$TSX_TMP_DIR" "$TSX_TMP_MAX_AGE_MINUTES" \
    "$tmp_gc_dir/tsx.json" "$tmp_gc_dir/protected.nul"
}
tsx_totals="$(tsx_sweep plan)" || die_safe "TSX planning failed"
read -r tsx_count tsx_bytes <<<"$tsx_totals"
reclaim_bytes=$(( reclaim_bytes + tsx_bytes ))
printf '[CANDIDATE] tsx_cache count=%s allocated_bytes=%s\n' "$tsx_count" "$tsx_bytes"

# ── Tier 5f: Unmounted stale runtime-releases/rel-* (keep latest 2 & mounts) ─
declare -a delete_runtime_release_paths=()
if [[ -n "$RUNTIME_RELEASES_DIR" && -d "$RUNTIME_RELEASES_DIR" && ! -L "$RUNTIME_RELEASES_DIR" ]]; then
  rt_sorted_list="$tmp_gc_dir/rt-releases.tsv"
  declare -A rt_stamps=()
  : > "$rt_sorted_list"
  while IFS= read -r -d '' stamp && IFS= read -r -d '' entry; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    base_entry="$(basename "$entry")"
    [[ "$base_entry" =~ ^rel-[A-Za-z0-9._-]+$ ]] || continue
    rt_stamps["$entry"]="$stamp"
    mtime_epoch="$(stat -c '%Y' -- "$entry" 2>/dev/null || true)"
    [[ "$mtime_epoch" =~ ^[0-9]+$ ]] || continue
    printf '%s\t%s\n' "$mtime_epoch" "$entry" >> "$rt_sorted_list"
  done < <(find -P "$RUNTIME_RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -name 'rel-*' -printf '%D:%i:%T@:%C@:%s\0%p\0' 2>/dev/null || true)
  rt_rank=0
  rt_min_age_mins="$(( RUNTIME_RELEASES_MIN_AGE_HOURS * 60 ))"
  while IFS=$'\t' read -r _ rel_entry; do
    [[ -n "$rel_entry" ]] || continue
    (( rt_rank += 1 ))
    if (( rt_rank <= RUNTIME_RELEASES_KEEP )) || is_protected_path "$rel_entry"; then
      printf '[PROTECTED] runtime_release=%s\n' "$rel_entry"
      continue
    fi
    if (( rt_min_age_mins > 0 )) && [[ -z "$(find -P "$rel_entry" -maxdepth 0 -mmin +"$rt_min_age_mins" -print -quit 2>/dev/null || true)" ]]; then
      printf '[KEEP_YOUNG] runtime_release=%s\n' "$rel_entry"
      continue
    fi
    sz_b="$(entry_bytes "$rel_entry")"
    (( reclaim_bytes += sz_b ))
    printf '%s\0%s\0' "${rt_stamps[$rel_entry]}" "$rel_entry" >> "$tmp_gc_dir/candidates.nul"
    delete_runtime_release_paths+=("$rel_entry")
    printf '[CANDIDATE] runtime_release=%s size=%s\n' "$rel_entry" "$(format_bytes "$sz_b")"
  done < <(sort -t$'\t' -k1,1nr "$rt_sorted_list")
fi

auto_gc() {
# ── Controlled Auto-GC stage (oc-auto-gc.ts) ─────────────────────────────────
if [[ "${SKIP_OC_AUTO_GC:-0}" != "1" ]]; then
  AUTO_GC_SCRIPT="$SCRIPT_DIR/oc-auto-gc.ts"
  if [[ -f "$AUTO_GC_SCRIPT" ]]; then
    auto_gc_cmd=()
    if command -v tsx >/dev/null 2>&1; then
      auto_gc_cmd=(tsx "$AUTO_GC_SCRIPT")
    elif [[ -f "$SCRIPT_DIR/../node_modules/tsx/dist/cli.mjs" ]] && command -v node >/dev/null 2>&1; then
      auto_gc_cmd=(node "$SCRIPT_DIR/../node_modules/tsx/dist/cli.mjs" "$AUTO_GC_SCRIPT")
    elif [[ -f "/opt/openclaude/openclaude-v5-selfhost/node_modules/tsx/dist/cli.mjs" ]] && command -v node >/dev/null 2>&1; then
      auto_gc_cmd=(node "/opt/openclaude/openclaude-v5-selfhost/node_modules/tsx/dist/cli.mjs" "$AUTO_GC_SCRIPT")
    elif [[ -f "/opt/openclaude/node_modules/tsx/dist/cli.mjs" ]] && command -v node >/dev/null 2>&1; then
      auto_gc_cmd=(node "/opt/openclaude/node_modules/tsx/dist/cli.mjs" "$AUTO_GC_SCRIPT")
    elif command -v npx >/dev/null 2>&1; then
      auto_gc_cmd=(npx --no-install tsx "$AUTO_GC_SCRIPT")
    fi

    if (( ${#auto_gc_cmd[@]} > 0 )); then
      protect_args=()
      [[ -e "$OPT_DIR/openclaude-v5-selfhost-live" ]] && protect_args+=(--live-dir "$OPT_DIR/openclaude-v5-selfhost-live")
      [[ -e "$OPT_DIR/openclaude-v5-selfhost" ]] && protect_args+=(--donor-dir "$OPT_DIR/openclaude-v5-selfhost")
      [[ -e "$OPT_DIR/openclaude-v5-aurora" ]] && protect_args+=(--donor-dir "$OPT_DIR/openclaude-v5-aurora")

      run_auto_gc_with_targets() {
        local gc_root="$1"
        shift
        local -a target_specs=("$@")
        (( ${#target_specs[@]} > 0 )) || return 0
        if ! "${auto_gc_cmd[@]}" "--$MODE" --root "$gc_root" "${target_specs[@]}" "${protect_args[@]}"; then
          printf '[WARN] v5-host-disk-gc: oc-auto-gc.ts exited non-zero for root=%s (non-blocking)\n' "$gc_root" >&2
        fi
      }

      if [[ -d "$OPT_DIR" && ! -L "$OPT_DIR" ]]; then
        opt_target_args=()
        for spec in \
          "temp-logs:tmp/logs" \
          "temp-logs:logs" \
          "stale-artifacts:artifacts" \
          "stale-artifacts:tmp/artifacts" \
          "build-cache:.cache" \
          "build-cache:.vite" \
          "build-cache:coverage"; do
          rel_dir="${spec#*:}"
          if [[ -d "$OPT_DIR/$rel_dir" && ! -L "$OPT_DIR/$rel_dir" ]]; then
            opt_target_args+=(--target "$spec")
          fi
        done
        run_auto_gc_with_targets "$OPT_DIR" "${opt_target_args[@]}"
      fi

      if [[ -n "$LOG_DIR" && -d "$LOG_DIR" && ! -L "$LOG_DIR" ]]; then
        log_target_args=()
        for spec in \
          "temp-logs:host-memory" \
          "temp-logs:tmp" \
          "temp-logs:logs"; do
          rel_dir="${spec#*:}"
          if [[ -d "$LOG_DIR/$rel_dir" && ! -L "$LOG_DIR/$rel_dir" ]]; then
            log_target_args+=(--target "$spec")
          fi
        done
        run_auto_gc_with_targets "$LOG_DIR" "${log_target_args[@]}"
      fi
    else
      printf '[WARN] v5-host-disk-gc: skipping oc-auto-gc.ts (tsx/npx unavailable)\n' >&2
    fi
  fi
fi

}

commit_gc() {
  declare -A protected_image_ids=() protected_image_refs=() protected_paths=() retired_worktree_paths=()
  check_processes
  load_protections
  snapshot "$tmp_gc_dir/current.nul"
  cmp -s "$tmp_gc_dir/initial.nul" "$tmp_gc_dir/current.nul" || die_safe "protection set changed"
  guard validate
  declare -A skipped_candidates=()
  if [[ -f "$tmp_gc_dir/skipped-candidates.nul" ]]; then
    while IFS= read -r -d '' sp; do
      [[ -n "$sp" ]] && skipped_candidates["$sp"]=1
    done < "$tmp_gc_dir/skipped-candidates.nul"
  fi
  printf '[disk-gc] commit started\n'
  # Never report a partial commit as systemd's successful SAFE_SKIP.
  trap 'if [[ $? == 75 ]]; then exit 1; fi' EXIT
  if (( delete_var_count > 0 )); then
    while IFS= read -r -d '' p; do
      [[ -n "$p" && -z "${skipped_candidates[$p]:-}" ]] || continue
      rm -rf -- "$p"
    done < "$var_delete_list"
  fi
  for p in "${delete_orphan_paths[@]}"; do
    [[ -z "${skipped_candidates[$p]:-}" ]] || continue
    rm -rf -- "$p"
  done
  for p in "${delete_sys_tmp_paths[@]}"; do
    [[ -n "$p" && "$p" != "/" && ! -L "$p" && -z "${skipped_candidates[$p]:-}" ]] || continue
    rm -rf -- "$p"
  done
  for db_name in "${delete_octest_dbs[@]}"; do
    octest_gc_candidate "$db_name" || continue
    [[ "$OCTEST_PG_PORT" == 55432 ]] || continue
    if ! run_octest_psql -X -q -c "DROP DATABASE \"${db_name}\";" >/dev/null 2>&1; then
      printf '[WARN] v5-host-disk-gc: skipped dropping octest_db=%s (became busy or unreachable)\n' "$db_name" >&2
    fi
  done
  for p in "${delete_session_brain_paths[@]}"; do
    [[ -n "$p" && "$p" != "/" && -d "$p" && ! -L "$p" && -z "${skipped_candidates[$p]:-}" ]] || continue
    rm -rf -- "$p"
  done
  if (( delete_artifact_cas_count > 0 )); then
    while IFS= read -r -d '' p; do
      [[ -n "$p" && -z "${skipped_candidates[$p]:-}" ]] || continue
      rm -f -- "$p"
    done < "$artifact_cas_delete_list"
  fi
  tsx_totals="$(tsx_sweep apply)"
  read -r tsx_count tsx_bytes <<<"$tsx_totals"
  printf '[disk-gc] tsx_deleted=%s allocated_bytes=%s\n' "$tsx_count" "$tsx_bytes"
  for p in "${delete_runtime_release_paths[@]}"; do
    [[ -n "$p" && "$p" != "/" && -d "$p" && ! -L "$p" && -z "${skipped_candidates[$p]:-}" ]] || continue
    rm -rf -- "$p"
  done
  auto_gc
  for img_id in "${delete_image_ids[@]}"; do
    "$DOCKER_BIN" rmi "$img_id"
  done
  "$DOCKER_BIN" builder prune --filter "until=${BUILDER_PRUNE_UNTIL}" -f
}

if [[ "$MODE" == apply ]]; then
  # Send only Bash's own quoted declarations via a private pipe (not
  # command-line args, user input or an executable file in /tmp). Build
  # the closure before taking the three release locks; no reloading code
  # from the canonical checkout in the middle of a run.
  {
    declare -p MODE SAFE_SKIP SCRIPT_DIR GUARD TSX_HELPER DOCKER_BIN ENV_FILE HISTORY_FILE \
      OPT_DIR VAR_DIR REGISTRY_FILE CONTAINER_PREFIX RUNTIME_RELEASES_DIR STATE_FILE DEPLOY_LOCK_FILE \
      TSX_TMP_DIR TSX_TMP_MAX_AGE_MINUTES LOG_DIR BUILDER_PRUNE_UNTIL OCTEST_PG_PORT tmp_gc_dir \
      delete_image_ids delete_var_count var_delete_list delete_orphan_paths delete_sys_tmp_paths \
      delete_octest_dbs delete_session_brain_paths delete_artifact_cas_count artifact_cas_delete_list \
      delete_runtime_release_paths
    declare -f die_safe check_processes guard normalize_image_id add_protected_image_id add_protected_path \
      load_protections snapshot octest_gc_candidate run_octest_psql tsx_sweep auto_gc commit_gc
    echo 'commit_gc </dev/null'
  } | guard commit
else
  printf '[DRY_RUN] would run: %s builder prune --filter until=%s -f\n' "$DOCKER_BIN" "$BUILDER_PRUNE_UNTIL"
  auto_gc
fi

printf 'summary mode=%s protected_images=%d delete_images=%d delete_var_entries=%d delete_orphan_entries=%d estimated_reclaim_bytes=%s estimated_reclaim_human=%s delete_sys_tmp_entries=%d delete_octest_dbs=%d delete_session_brains=%d delete_artifact_cas_entries=%d delete_tsx_tmp_entries=%d delete_runtime_releases=%d\n' \
  "$MODE" \
  "$protected_image_count" \
  "${#delete_image_ids[@]}" \
  "$delete_var_count" \
  "${#delete_orphan_paths[@]}" \
  "$reclaim_bytes" \
  "$(format_bytes "$reclaim_bytes")" \
  "${#delete_sys_tmp_paths[@]}" \
  "${#delete_octest_dbs[@]}" \
  "${#delete_session_brain_paths[@]}" \
  "$delete_artifact_cas_count" \
  "$tsx_count" \
  "${#delete_runtime_release_paths[@]}"
