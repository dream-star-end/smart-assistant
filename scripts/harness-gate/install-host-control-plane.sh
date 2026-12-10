#!/usr/bin/env bash
# install-host-control-plane.sh — Idempotent host installer for the OCV5-906 4-Gate Control Plane.
#
# Installs into ${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}:
#   - bin/oc-governor (0755, root:root)
#   - bin/agent-audit-approval (0755, root:root)
#   - bin/sync-referee (0755, root:root)
#   - bin/gh-pr-merge-guard (0755, root:root; optionally also installed to /usr/local/bin/gh via --install-gh-guard)
#   - control/ (0755 dir, 0644 state files writable only by root; read-only to containers)
#   - Initializes control/mode.json = autonomous only if absent (never clobbers active locks!)
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
SOURCE_DIR="$SCRIPT_DIR"
SYNC_REFEREE_NOW=0
INSTALL_GH_GUARD=0
GH_WRAPPER_DEST="${OC_GH_WRAPPER_DEST:-/usr/local/bin/gh}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) GOV_ROOT="${2:-}"; shift 2 ;;
    --source-dir) SOURCE_DIR="${2:-}"; shift 2 ;;
    --sync-referee) SYNC_REFEREE_NOW=1; shift ;;
    --install-gh-guard) INSTALL_GH_GUARD=1; shift ;;
    --gh-wrapper-dest) GH_WRAPPER_DEST="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: install-host-control-plane.sh [--root DIR] [--source-dir DIR] [--sync-referee] [--install-gh-guard] [--gh-wrapper-dest PATH]"
      exit 0
      ;;
    *)
      echo "✗ [install-host-control-plane] unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

[[ -f "$SOURCE_DIR/oc-governor.sh" ]] || { echo "✗ missing $SOURCE_DIR/oc-governor.sh" >&2; exit 1; }
[[ -f "$SOURCE_DIR/agent-audit-approval.sh" ]] || { echo "✗ missing $SOURCE_DIR/agent-audit-approval.sh" >&2; exit 1; }
[[ -f "$SOURCE_DIR/sync-referee.sh" ]] || { echo "✗ missing $SOURCE_DIR/sync-referee.sh" >&2; exit 1; }

BIN_DIR="$GOV_ROOT/bin"
CTRL_DIR="$GOV_ROOT/control"
APPROVALS_DIR="$CTRL_DIR/a0-approvals"
VOUCHERS_DIR="$CTRL_DIR/blast-vouchers"
CONVERGENCE_DIR="$CTRL_DIR/audit-convergence"
CONVERGENCE_LOCKS_DIR="$CONVERGENCE_DIR/.locks"
PENDING_APPROVALS_DIR="$CTRL_DIR/pending-approvals"
PENDING_LOCKS_DIR="$PENDING_APPROVALS_DIR/.locks"
STEWARD_DIR="$GOV_ROOT/steward-receipts"

# Pre-mkdir/chmod lstat/O_NOFOLLOW validation: reject any existing symlink or non-directory BEFORE install -d / chmod!
python3 - "$GOV_ROOT" "$BIN_DIR" "$CTRL_DIR" "$APPROVALS_DIR" "$VOUCHERS_DIR" "$CONVERGENCE_DIR" "$CONVERGENCE_LOCKS_DIR" "$PENDING_APPROVALS_DIR" "$PENDING_LOCKS_DIR" "$STEWARD_DIR" "$INSTALL_GH_GUARD" "$GH_WRAPPER_DEST" <<'PY'
import os, stat, sys

(
    gov_root, bin_dir, ctrl_dir, approvals_dir, vouchers_dir,
    conv_dir, conv_locks_dir, pending_dir, pending_locks_dir, steward_dir,
    install_gh_s, gh_dest
) = sys.argv[1:]

if ".." in gov_root.replace("\\", "/").split("/"):
    sys.stderr.write(f"✗ [install-host-control-plane] UNSAFE_CONTROL_DIR: '..' forbidden in --root: {gov_root}\n")
    sys.exit(1)

for d in (
    gov_root, bin_dir, ctrl_dir, approvals_dir, vouchers_dir,
    conv_dir, conv_locks_dir, pending_dir, pending_locks_dir, steward_dir,
):
    if not os.path.lexists(d):
        continue
    st = os.lstat(d)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        sys.stderr.write(f"✗ [install-host-control-plane] UNSAFE_CONTROL_DIR: symlink or non-directory refused: {d}\n")
        sys.exit(1)

for f in (
    os.path.join(bin_dir, "oc-governor"),
    os.path.join(bin_dir, "agent-audit-approval"),
    os.path.join(bin_dir, "sync-referee"),
    os.path.join(bin_dir, "gh-pr-merge-guard"),
    os.path.join(ctrl_dir, "mode.json"),
    os.path.join(ctrl_dir, "breaker.json"),
    os.path.join(ctrl_dir, "cost-breaker.json"),
    os.path.join(ctrl_dir, "audit.jsonl"),
    os.path.join(ctrl_dir, "rollbacks.jsonl"),
):
    if os.path.lexists(f):
        fst = os.lstat(f)
        if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode):
            sys.stderr.write(f"✗ [install-host-control-plane] UNSAFE_CONTROL_FILE: symlink or non-regular file refused: {f}\n")
            sys.exit(1)

if install_gh_s == "1":
    gh_dir = os.path.dirname(os.path.abspath(gh_dest))
    if os.path.lexists(gh_dir):
        gst = os.lstat(gh_dir)
        if stat.S_ISLNK(gst.st_mode) or not stat.S_ISDIR(gst.st_mode):
            sys.stderr.write(f"✗ [install-host-control-plane] UNSAFE_GH_WRAPPER_DIR: symlink or non-directory refused: {gh_dir}\n")
            sys.exit(1)
    if os.path.lexists(gh_dest):
        wst = os.lstat(gh_dest)
        if stat.S_ISLNK(wst.st_mode) or not stat.S_ISREG(wst.st_mode):
            sys.stderr.write(f"✗ [install-host-control-plane] UNSAFE_GH_WRAPPER_DEST: symlink or non-regular file refused: {gh_dest}\n")
            sys.exit(1)
PY

install -d -m 0755 "$GOV_ROOT" "$BIN_DIR" "$CTRL_DIR" "$APPROVALS_DIR" "$VOUCHERS_DIR" "$CONVERGENCE_DIR" "$CONVERGENCE_LOCKS_DIR" "$PENDING_APPROVALS_DIR" "$PENDING_LOCKS_DIR" "$STEWARD_DIR"
install -m 0755 "$SOURCE_DIR/oc-governor.sh" "$BIN_DIR/oc-governor"
install -m 0755 "$SOURCE_DIR/agent-audit-approval.sh" "$BIN_DIR/agent-audit-approval"
install -m 0755 "$SOURCE_DIR/sync-referee.sh" "$BIN_DIR/sync-referee"
if [[ -f "$SOURCE_DIR/gh-pr-merge-guard.sh" ]]; then
  install -m 0755 "$SOURCE_DIR/gh-pr-merge-guard.sh" "$BIN_DIR/gh-pr-merge-guard"
fi
if [[ "$INSTALL_GH_GUARD" == "1" ]]; then
  [[ -f "$SOURCE_DIR/gh-pr-merge-guard.sh" ]] || { echo "✗ missing $SOURCE_DIR/gh-pr-merge-guard.sh" >&2; exit 1; }
  gh_dest_dir="$(dirname "$GH_WRAPPER_DEST")"
  install -d -m 0755 "$gh_dest_dir"
  tmp_gh="${GH_WRAPPER_DEST}.tmp.$$"
  install -m 0755 "$SOURCE_DIR/gh-pr-merge-guard.sh" "$tmp_gh"
  if [[ "$(id -u)" == "0" && "${OC_INSTALL_SKIP_CHOWN:-0}" != "1" ]]; then
    chown root:root "$tmp_gh"
  fi
  mv -f "$tmp_gh" "$GH_WRAPPER_DEST"
fi

NOW_UTC="${OC_GOVERNOR_NOW_ISO:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
ACTOR="$(id -un 2>/dev/null || echo root)"

init_json_if_absent() {
  local path="$1" content="$2"
  [[ ! -L "$path" ]] || { echo "✗ [install-host-control-plane] refusing symlink $path" >&2; exit 1; }
  if [[ ! -f "$path" ]]; then
    local tmp="${path}.tmp.$$"
    printf '%s\n' "$content" >"$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$path"
  else
    chmod 0644 "$path"
  fi
}

init_json_if_absent "$CTRL_DIR/mode.json" "$(cat <<EOF
{
  "schemaVersion": 1,
  "mode": "autonomous",
  "autoMergeFrozen": false,
  "reason": "initial host control-plane installation",
  "updatedAt": "${NOW_UTC}",
  "updatedBy": "${ACTOR}"
}
EOF
)"

init_json_if_absent "$CTRL_DIR/breaker.json" '{
  "schemaVersion": 1,
  "tripped": false
}'

init_json_if_absent "$CTRL_DIR/cost-breaker.json" '{
  "schemaVersion": 1,
  "tripped": false
}'

for logf in "$CTRL_DIR/audit.jsonl" "$CTRL_DIR/rollbacks.jsonl"; do
  [[ ! -L "$logf" ]] || { echo "✗ [install-host-control-plane] refusing symlink $logf" >&2; exit 1; }
  [[ -f "$logf" ]] || : >"$logf"
  chmod 0644 "$logf"
done

chmod 0755 "$GOV_ROOT" "$BIN_DIR" "$CTRL_DIR" "$APPROVALS_DIR" "$VOUCHERS_DIR" "$CONVERGENCE_DIR" "$CONVERGENCE_LOCKS_DIR" "$PENDING_APPROVALS_DIR" "$PENDING_LOCKS_DIR" "$STEWARD_DIR"

if [[ "$(id -u)" == "0" && "${OC_INSTALL_SKIP_CHOWN:-0}" != "1" ]]; then
  chown -R root:root "$BIN_DIR" "$CTRL_DIR" "$STEWARD_DIR"
fi

if [[ "$SYNC_REFEREE_NOW" == "1" ]]; then
  OC_GOVERNOR_ROOT="$GOV_ROOT" "$BIN_DIR/sync-referee"
fi

python3 -c 'import json,sys; print(json.dumps({"ok":True,"root":sys.argv[1],"binDir":sys.argv[2],"controlDir":sys.argv[3]}))' \
  "$GOV_ROOT" "$BIN_DIR" "$CTRL_DIR"
