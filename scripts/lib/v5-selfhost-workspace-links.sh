# shellcheck shell=bash
# OCV5-549: workspace links in an existing worktree node_modules.
#
# deploy-v5-selfhost.sh skips `npm ci` when the worktree already has node_modules (other worktrees
# share it; reinstalling under them is disruptive). A workspace package added later (P0c:
# @openclaude/kernel) then has no node_modules/<name> link there, and anything run from the worktree
# (migration runner, seed CLI) fails with ERR_MODULE_NOT_FOUND once code imports it.
#
# ws_links_ensure <repo>: for every root package.json workspace, node_modules/<name> must be a link
# to that workspace. Missing → create the same relative link `npm ci` would; only when every
# dependency the package declares is already installed (else exit 1: run npm ci). Present but not
# pointing at the workspace → exit 1 (never repaired silently). DRY=1 → print, change nothing.
# Prints one line per link created; nothing when all links are in place.

ws_links_ensure() { # <repo-root>
  local mode=ensure
  if [[ "${DRY:-0}" == 1 ]]; then mode=plan; fi
  python3 -I -B "$(dirname "${BASH_SOURCE[0]}")/v5-workspace-links.py" "$mode" "$1"
}
