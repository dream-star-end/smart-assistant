#!/usr/bin/env bash
# Existing CLI and timer entrypoint; one implementation for preview and apply.
set -euo pipefail
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
exec python3 -IBu "$(dirname "${BASH_SOURCE[0]}")/lib/merged_worktree_gc.py" "$@"
