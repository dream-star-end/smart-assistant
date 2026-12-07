---
name: using-git-worktrees
description: "在开始新功能开发、高风险重构或执行实施计划前，建立或复用隔离的 Git Worktree 工作区，防止污染主工作区并验证干净的基线测试。"
version: 1.0.0
---

# Git Worktree 隔离工作区指南（Using Git Worktrees）

> **中文定位与适用场景**：当你需要并行开发功能、执行多步骤实施计划（如 `writing-plans` 产出）或进行高风险重构，且不希望污染当前主工作区和默认分支时，使用本技能安全检测、创建并初始化隔离的 Git Worktree。
>
> **OpenClaude 容器工作区注意事项**：
> - 先检测是否已处于编排系统预置的隔离 worktree 目录（避免“套娃”建 worktree）。
> - 在主仓库内新建 worktree 时，**必须**确认目标目录（如 `.worktrees/`）已被 `.gitignore` 忽略，或放在主仓库外的平级目录，严防把整个 worktree 树误提交进主仓库。
> - 若工作区通过软链接复用依赖目录（例如 `node_modules`），提交前务必检查 `git status`，切勿将依赖软链接或临时构建产物纳入版本控制。

## Overview

Ensure work happens in an isolated workspace. Prefer your platform's native worktree mechanism if one is already active or provided. Fall back to manual `git worktree` commands only when no native mechanism is available.

**Core principle:** Detect existing isolation first. Then use native tools or pre-provisioned workspaces. Then fall back to `git worktree`. Never fight the environment.

**Announce at start:** 简要向用户说明当前正在使用 `using-git-worktrees` 技能检测或创建隔离工作区。

## Step 0: Detect Existing Isolation

**Before creating anything, check if you are already in an isolated workspace.**

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
BRANCH=$(git branch --show-current)
```

**Submodule guard:** `GIT_DIR != GIT_COMMON` is also true inside git submodules. Before concluding "already in a worktree", verify you are not in a submodule:

```bash
# If this returns a path, you're in a submodule, not a worktree — treat as normal repo
git rev-parse --show-superproject-working-tree 2>/dev/null
```

**If `GIT_DIR != GIT_COMMON` (and not a submodule):** You are already in a linked worktree. Skip to Step 2 (Project Setup). Do NOT create another worktree.

Report with branch state:
- On a branch: "Already in isolated workspace at `<path>` on branch `<name>`."
- Detached HEAD: "Already in isolated workspace at `<path>` (detached HEAD, externally managed). Branch creation needed at finish time."

**If `GIT_DIR == GIT_COMMON` (or in a submodule):** You are in a normal repo checkout.

Has the user already indicated their worktree preference in your instructions? If not, ask for consent before creating a worktree:

> "是否需要我先为你创建一个隔离的 Git Worktree？这样可以避免改动污染你当前分支和工作区。"

Honor any existing declared preference without asking. If the user declines consent, work in place and skip to Step 2.

## Step 1: Create Isolated Workspace

**Try these mechanisms in order.**

### 1a. Native / Pre-Provisioned Workspace (preferred)

If the user has requested isolation and your runtime environment provides a native worktree creation tool or command, use that native mechanism and skip to Step 2.

Native tools handle directory placement, branch creation, and cleanup automatically. Calling raw `git worktree add` when a native manager owns worktrees can leave orphaned directories outside the environment's tracking.

Only proceed to Step 1b if no native worktree tool is available.

### 1b. Git Worktree Fallback

**Only use this if Step 1a does not apply.** Create a worktree manually using git.

#### Directory Selection

Follow this priority order. Explicit user preference always beats observed filesystem state.

1. **Check your instructions for a declared worktree directory preference.** If the user has already specified a path (for example a sibling directory like `../wt-<feature>` inside the container workspace root), use it without asking.

2. **Check for an existing project-local worktree directory:**
   ```bash
   ls -d .worktrees 2>/dev/null     # Preferred (hidden)
   ls -d worktrees 2>/dev/null      # Alternative
   ```
   If found, use it. If both exist, `.worktrees` wins.

3. **If there is no other guidance available:**
   - In standard local checkouts: default to `.worktrees/` at the project root (after verifying it is git-ignored).
   - In container/multi-repo workspaces where a writable parent workspace directory exists and main-tree pollution must be strictly avoided: a sibling directory (e.g., `../wt-<feature>`) is also clean and requires no `.gitignore` edits in the target repository.

#### Safety Verification (project-local directories only)

**MUST verify the directory is ignored before creating a worktree inside the repository:**

```bash
git check-ignore -q .worktrees 2>/dev/null || git check-ignore -q worktrees 2>/dev/null
```

**If NOT ignored:** Add `.worktrees/` to `.gitignore`, commit that change (or use a sibling directory outside the repository if you must not touch `.gitignore`), then proceed.

**Why critical:** Prevents accidentally staging or committing an entire nested worktree into the main repository.

#### Create the Worktree

```bash
# Determine path based on chosen location
path="$LOCATION/$BRANCH_NAME"

git worktree add "$path" -b "$BRANCH_NAME"
cd "$path"
```

**Sandbox / Container fallback:**
- If `git worktree add` fails with a permission error or read-only filesystem error in a restricted container sandbox, inform the user clearly that the sandbox blocked worktree creation, confirm working in place on a dedicated feature branch (e.g., `git checkout -b "$BRANCH_NAME"` if working tree is clean), and continue to Step 2.
- Never silently proceed on `main` / `master` without notifying the user.

## Step 2: Project Setup

Auto-detect and run appropriate setup (respecting existing dependencies, offline caches, and container authorization boundaries):

```bash
# Node.js (prefer existing lockfile & package manager; avoid unnecessary global reinstalls)
if [ -f package.json ] && [ ! -d node_modules ]; then npm install; fi

# Rust
if [ -f Cargo.toml ]; then cargo build; fi

# Python
if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
if [ -f pyproject.toml ]; then poetry install; fi

# Go
if [ -f go.mod ]; then go mod download; fi
```

> **防污染提醒**：如果环境中为节省磁盘采用软链接共享 `node_modules`，切勿使用 `git add -A` 或 `git add .` 无脑暂存，始终按精确文件/目录路径 `git add <path>` 并通过 `git status` 复核。

## Step 3: Verify Clean Baseline

Run tests to ensure the workspace starts clean before making any edits:

```bash
# Use project-appropriate command
npm test / cargo test / pytest / go test ./...
```

**If tests fail:** Report exact failures and exit codes, and ask whether to proceed or investigate first.

**If tests pass:** Report ready.

### Report

```text
Worktree ready at <full-path> (branch: <branch-name>)
Baseline tests passing (<N> tests, 0 failures)
Ready to implement <feature-name>
```

## Cleanup Reminder (After Merging / Finishing)

When the feature branch is merged or abandoned, clean up the worktree cleanly instead of deleting files manually:

```bash
git worktree list
git worktree remove <worktree-path>
git worktree prune
```

## Quick Reference

| Situation | Action |
|-----------|--------|
| Already in linked worktree | Skip creation (Step 0) |
| In a submodule | Treat as normal repo (Step 0 guard) |
| Native worktree tool available | Use it (Step 1a) |
| No native tool | Git worktree fallback (Step 1b) |
| `.worktrees/` exists | Use it (verify ignored) |
| `worktrees/` exists | Use it (verify ignored) |
| Both exist | Use `.worktrees/` |
| Neither exists | Check user preference, then `.worktrees/` or sibling `../wt-<feature>` |
| Project-local dir not ignored | Add to `.gitignore` + commit (or use sibling dir) |
| Permission error on create | Sandbox fallback, notify user and work safely on branch |
| Tests fail during baseline | Report failures + ask |
| No package.json/Cargo.toml | Skip dependency install |

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'm obviously not in a worktree — no need to check" | Run Step 0. Externally provisioned isolation and submodules both fool eyeballing; the detection commands settle it. |
| "`git worktree add` is quicker than checking native tools" | A native tool owns placement, branching, and cleanup. Bypassing it creates phantom state the environment can't manage. |
| "The worktree directory is surely ignored already" | Run `git check-ignore`. An unignored project-local worktree risks committing the whole tree into the repo. |
| "Any directory name works" | Explicit user instructions beat an existing project-local directory, which beats the `.worktrees/` default. |
| "The workspace is fresh — baseline tests can wait" | A dirty baseline makes every later failure ambiguous. Run the tests now; proceeding past failures is the user's call. |

---

## 上游开源来源与致谢

- 上游仓库：[obra/superpowers](https://github.com/obra/superpowers)（`skills/using-git-worktrees`）
- 开源协议：MIT License（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位、容器工作区隔离约定、依赖软链接防误提交提醒以及无权限沙箱回退说明。
