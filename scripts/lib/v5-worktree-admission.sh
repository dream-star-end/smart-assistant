# Shared by both host checkout tools. No deploy lock or background wait.
# The parent owns the fd so that the next creator sees the actual allocation.
v5_worktree_admit() {
  local budget="$1" admission_fd
  shift
  exec {admission_fd}>>/run/openclaude-v5-selfhost/worktree-create.lock || return 75
  if ! flock -n "$admission_fd"; then
    echo "另一棵开发树正在初始化；请稍后再试，或用 git worktree list 查找本任务已有树。" >&2
    exec {admission_fd}>&-
    return 75
  fi
  (
    # Git, npm and their children must not retain the lock after setup.
    exec {admission_fd}>&-
    python3 -I -B "$(dirname "${BASH_SOURCE[0]}")/v5_space_budget.py" "$budget" || exit "$?"
    "$@"
  )
  exec {admission_fd}>&-
}
