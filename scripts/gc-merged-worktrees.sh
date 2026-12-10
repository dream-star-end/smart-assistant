#!/usr/bin/env bash
# gc-merged-worktrees.sh — Zero-friction safe garbage collector for merged `workspace/wt-*` worktrees (W3-2).
#
# Hard safety invariants (ALL must hold before removing a worktree):
#   1. Path matches `*/workspace/wt-*` (never touches canonical repos or non-wt directories).
#   2. Not in canonical allowlist (`openclaude`, `openclaude-v5-selfhost`, `openclaude-v5-aurora`),
#      not the main worktree, not the current working directory (or ancestor/descendant),
#      and not explicitly allowlisted via `--keep <name>`.
#   3. `merged=YES`: worktree HEAD commit is an ancestor of `--target-branch`
#      (default: `origin/feat/v5-aurora-rewrite`, fallback `feat/v5-aurora-rewrite`).
#   4. `dirty=0`: `git status --porcelain` is completely empty (no uncommitted or untracked files).
#   5. `mtime > 24h`: both the worktree root directory and its git index/HEAD are older than
#      `--min-age-hours` (default: 24).
#
# Usage:
#   bash scripts/gc-merged-worktrees.sh [--dry-run | --apply]
#                                       [--repo <canonical-repo-dir>]
#                                       [--target-branch <git-ref>]
#                                       [--min-age-hours <N>]
#                                       [--keep <wt-basename>]...
#
# Default mode is `--dry-run` (read-only preview). Pass `--apply` to execute `git worktree remove`.

set -euo pipefail

MODE="dry-run"
REPO_DIR=""
TARGET_BRANCH=""
MIN_AGE_HOURS=24
KEEP_NAMES=("wt-arch-rot-audit")

usage() {
  cat <<'EOF'
Usage: bash scripts/gc-merged-worktrees.sh [options]
  --dry-run                Preview eligible worktrees without removing anything (default)
  --apply                  Remove eligible worktrees via `git worktree remove` (no --force)
  --repo <dir>             Canonical git repository path (default: /opt/openclaude/openclaude-v5-selfhost or git root)
  --target-branch <ref>    Merge target ref (default: origin/feat/v5-aurora-rewrite, fallback feat/v5-aurora-rewrite)
  --min-age-hours <N>      Minimum age in hours before eligibility (default: 24)
  --keep <name>            Extra worktree basename to exempt (repeatable)
  -h, --help               Show this help
EOF
}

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
    --repo)
      REPO_DIR="${2:-}"
      [[ -n "$REPO_DIR" ]] || { echo "[gc-worktrees] --repo requires a path" >&2; exit 2; }
      shift 2
      ;;
    --target-branch)
      TARGET_BRANCH="${2:-}"
      [[ -n "$TARGET_BRANCH" ]] || { echo "[gc-worktrees] --target-branch requires a git ref" >&2; exit 2; }
      shift 2
      ;;
    --min-age-hours)
      MIN_AGE_HOURS="${2:-}"
      [[ "$MIN_AGE_HOURS" =~ ^[0-9]+$ ]] || { echo "[gc-worktrees] --min-age-hours must be a non-negative integer" >&2; exit 2; }
      shift 2
      ;;
    --keep)
      [[ -n "${2:-}" ]] || { echo "[gc-worktrees] --keep requires a worktree basename" >&2; exit 2; }
      KEEP_NAMES+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[gc-worktrees] unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=safe.directory
export GIT_CONFIG_VALUE_0='*'

if [[ -z "$REPO_DIR" ]]; then
  if [[ -d "/opt/openclaude/openclaude-v5-selfhost/.git" ]] || [[ -f "/opt/openclaude/openclaude-v5-selfhost/.git" ]]; then
    REPO_DIR="/opt/openclaude/openclaude-v5-selfhost"
  else
    REPO_DIR="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
  fi
fi

if ! git -C "$REPO_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  echo "[gc-worktrees] ERROR: not a git repository: $REPO_DIR" >&2
  exit 2
fi

if [[ -z "$TARGET_BRANCH" ]]; then
  if git -C "$REPO_DIR" rev-parse --verify --quiet "origin/feat/v5-aurora-rewrite^{commit}" >/dev/null 2>&1; then
    TARGET_BRANCH="origin/feat/v5-aurora-rewrite"
  elif git -C "$REPO_DIR" rev-parse --verify --quiet "feat/v5-aurora-rewrite^{commit}" >/dev/null 2>&1; then
    TARGET_BRANCH="feat/v5-aurora-rewrite"
  else
    TARGET_BRANCH="HEAD"
  fi
fi

if ! git -C "$REPO_DIR" rev-parse --verify --quiet "${TARGET_BRANCH}^{commit}" >/dev/null 2>&1; then
  echo "[gc-worktrees] ERROR: target branch/ref does not exist: $TARGET_BRANCH" >&2
  exit 2
fi

CWD_REAL="$(pwd -P)"
MAIN_WT_REAL="$(cd "$REPO_DIR" && pwd -P)"
NOW_EPOCH="$(date +%s)"
MIN_AGE_SEC=$(( MIN_AGE_HOURS * 3600 ))

is_canonical_or_protected() {
  local p="$1"
  local real_p="$p"
  if [[ -d "$p" ]]; then
    real_p="$(cd "$p" && pwd -P)"
  fi
  case "$real_p" in
    "$MAIN_WT_REAL"|"/opt/openclaude/openclaude"|"/opt/openclaude/openclaude-v5-selfhost"|"/opt/openclaude/openclaude-v5-aurora")
      return 0
      ;;
  esac
  # Protect current working directory (exact, ancestor, or descendant)
  if [[ "$CWD_REAL" == "$real_p" || "$CWD_REAL" == "$real_p/"* || "$real_p" == "$CWD_REAL/"* ]]; then
    return 0
  fi
  return 1
}

is_keep_listed() {
  local base="$1"
  local k
  for k in "${KEEP_NAMES[@]}"; do
    if [[ "$base" == "$k" ]]; then
      return 0
    fi
  done
  return 1
}

stat_mtime() {
  local target="$1"
  if stat -c %Y "$target" >/dev/null 2>&1; then
    stat -c %Y "$target"
  else
    stat -f %m "$target"
  fi
}

latest_worktree_mtime() {
  local wt_path="$1"
  local newest=0
  local m
  if [[ -e "$wt_path" ]]; then
    m="$(stat_mtime "$wt_path" 2>/dev/null || echo 0)"
    (( m > newest )) && newest=$m
  fi
  local git_dir
  git_dir="$(git -C "$wt_path" rev-parse --git-dir 2>/dev/null || true)"
  if [[ -n "$git_dir" ]]; then
    if [[ "$git_dir" != /* ]]; then
      git_dir="${wt_path}/${git_dir}"
    fi
    for f in "$git_dir/HEAD" "$git_dir/index" "$git_dir/logs/HEAD"; do
      if [[ -e "$f" ]]; then
        m="$(stat_mtime "$f" 2>/dev/null || echo 0)"
        (( m > newest )) && newest=$m
      fi
    done
  fi
  echo "$newest"
}

TOTAL=0
ELIGIBLE=0
REMOVED=0
SKIPPED_NON_WT=0
SKIPPED_PROTECTED=0
SKIPPED_UNMERGED=0
SKIPPED_DIRTY=0
SKIPPED_RECENT=0
SKIPPED_LEASED=0
SKIPPED_MISSING=0
RECLAIM_KB=0

# Returns 0 if worktree has an active (unexpired) .oc-wt-lease.json; 1 otherwise.
has_active_lease() {
  local wt_path="$1"
  local lease_file="$wt_path/.oc-wt-lease.json"
  [[ -f "$lease_file" ]] || return 1
  local expires_epoch=""
  expires_epoch="$(python3 -c '
import datetime, json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
    raw = data.get("expiresAt")
    if isinstance(raw, (int, float)):
        print(int(raw))
    elif isinstance(raw, str) and raw.strip():
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        print(int(dt.timestamp()))
except Exception:
    pass
' "$lease_file" 2>/dev/null || true)"
  if [[ "$expires_epoch" =~ ^[0-9]+$ ]] && (( NOW_EPOCH < expires_epoch )); then
    return 0
  fi
  return 1
}

declare -a WT_PATHS=()
declare -a WT_HEADS=()

cur_path=""
cur_head=""
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" == worktree\ * ]]; then
    cur_path="${line#worktree }"
    cur_head=""
  elif [[ "$line" == HEAD\ * ]]; then
    cur_head="${line#HEAD }"
  elif [[ -z "$line" && -n "$cur_path" ]]; then
    WT_PATHS+=("$cur_path")
    WT_HEADS+=("$cur_head")
    cur_path=""
    cur_head=""
  fi
done < <(git -C "$REPO_DIR" worktree list --porcelain; echo "")

echo "[gc-worktrees] mode=${MODE} repo=${REPO_DIR} target=${TARGET_BRANCH} minAgeHours=${MIN_AGE_HOURS}"

for idx in "${!WT_PATHS[@]}"; do
  wt_path="${WT_PATHS[$idx]}"
  wt_head="${WT_HEADS[$idx]}"
  TOTAL=$((TOTAL + 1))

  if is_canonical_or_protected "$wt_path"; then
    SKIPPED_PROTECTED=$((SKIPPED_PROTECTED + 1))
    continue
  fi

  # Strictly restrict GC to */workspace/wt-* directories
  if [[ "$wt_path" != */workspace/wt-* ]]; then
    SKIPPED_NON_WT=$((SKIPPED_NON_WT + 1))
    continue
  fi

  wt_base="$(basename "$wt_path")"
  if is_keep_listed "$wt_base"; then
    SKIPPED_PROTECTED=$((SKIPPED_PROTECTED + 1))
    echo "  [SKIP:keep]     ${wt_path}"
    continue
  fi

  if [[ ! -d "$wt_path" ]]; then
    SKIPPED_MISSING=$((SKIPPED_MISSING + 1))
    echo "  [SKIP:missing]  ${wt_path}"
    continue
  fi

  # Invariant: active .oc-wt-lease.json protects the worktree until expiresAt
  if has_active_lease "$wt_path"; then
    SKIPPED_LEASED=$((SKIPPED_LEASED + 1))
    echo "  [SKIP:leased]   ${wt_path}"
    continue
  fi

  # Invariant: merged=YES
  if [[ -z "$wt_head" ]] || ! git -C "$REPO_DIR" merge-base --is-ancestor "$wt_head" "$TARGET_BRANCH" 2>/dev/null; then
    SKIPPED_UNMERGED=$((SKIPPED_UNMERGED + 1))
    echo "  [SKIP:unmerged] ${wt_path} (head=${wt_head:0:9})"
    continue
  fi

  # Invariant: dirty=0 (ignore expired .oc-wt-lease.json metadata file)
  dirty_count="$(git --no-optional-locks -C "$wt_path" status --porcelain 2>/dev/null | { grep -vxF '?? .oc-wt-lease.json' || true; } | wc -l | tr -d ' ')"
  if [[ "$dirty_count" != "0" ]]; then
    SKIPPED_DIRTY=$((SKIPPED_DIRTY + 1))
    echo "  [SKIP:dirty]    ${wt_path} (dirty=${dirty_count})"
    continue
  fi

  # Invariant: mtime > MIN_AGE_HOURS
  last_mtime="$(latest_worktree_mtime "$wt_path")"
  age_sec=$(( NOW_EPOCH - last_mtime ))
  if (( age_sec < MIN_AGE_SEC )); then
    age_h=$(( age_sec / 3600 ))
    SKIPPED_RECENT=$((SKIPPED_RECENT + 1))
    echo "  [SKIP:recent]   ${wt_path} (age=${age_h}h < ${MIN_AGE_HOURS}h)"
    continue
  fi

  size_kb="$(du -sk "$wt_path" 2>/dev/null | awk '{print $1}' || echo 0)"
  size_mb=$(( size_kb / 1024 ))
  age_h=$(( age_sec / 3600 ))
  ELIGIBLE=$((ELIGIBLE + 1))
  RECLAIM_KB=$((RECLAIM_KB + size_kb))

  if [[ "$MODE" == "apply" ]]; then
    echo "  [REMOVE]        ${wt_path} (merged=YES dirty=0 age=${age_h}h size=${size_mb}MB)"
    rm -f -- "$wt_path/.oc-wt-lease.json" 2>/dev/null || true
    if git -C "$REPO_DIR" worktree remove "$wt_path"; then
      REMOVED=$((REMOVED + 1))
    else
      echo "  [WARN]          failed to remove ${wt_path}" >&2
    fi
  else
    echo "  [DRY-RUN]       ${wt_path} (merged=YES dirty=0 age=${age_h}h size=${size_mb}MB)"
  fi
done

if [[ "$MODE" == "apply" ]]; then
  git -C "$REPO_DIR" worktree prune
fi

RECLAIM_MB=$(( RECLAIM_KB / 1024 ))
echo "[gc-worktrees] summary: total=${TOTAL} eligible=${ELIGIBLE} removed=${REMOVED} reclaimable=${RECLAIM_MB}MB skipped(protected=${SKIPPED_PROTECTED}, nonWt=${SKIPPED_NON_WT}, leased=${SKIPPED_LEASED}, unmerged=${SKIPPED_UNMERGED}, dirty=${SKIPPED_DIRTY}, recent=${SKIPPED_RECENT}, missing=${SKIPPED_MISSING})"
