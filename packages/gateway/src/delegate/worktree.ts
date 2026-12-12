/**
 * Isolated git worktree resolution for hybrid swarm delegate workers (OCV5-1209).
 *
 * Reuses `resolveWorkerWorkspaceForCwd` from `remoteSwarmReconcile.ts`:
 *   - `share` gracefully degrades to `inherit` in confirmed non-git directories
 *   - `git_error` fails closed by throwing (never silently sharing a broken repo)
 *   - named workers reuse their existing on-disk worktree seamlessly across resumes
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolveWorkerWorkspaceForCwd } from '../remoteSwarmReconcile.js'
import type { DelegateNamedBinding, DelegateWorkspaceMode } from './swarmProjection.js'

export interface ResolveDelegateWorktreeOptions {
  requestedWorkspace?: DelegateWorkspaceMode
  baseCwd: string
  parentSessionKey?: string
  memberName?: string
  targetAgentId: string
  existingBinding?: DelegateNamedBinding | null
  log?: { warn?: (msg: string, fields?: Record<string, unknown>) => void }
}

export interface ResolveDelegateWorktreeResult {
  workspaceMode: DelegateWorkspaceMode
  workspaceCwd: string
  workspaceBranch?: string
  reused?: boolean
  fellBackFromShare?: boolean
}

function isExistingDirectory(dirPath: string | undefined): dirPath is string {
  if (!dirPath) return false
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function hasReusableIsolatedWorktree(
  binding: DelegateNamedBinding | null | undefined,
): binding is DelegateNamedBinding & { readonly workspacePath: string } {
  if (!binding?.workspacePath) return false
  if (binding.workspaceMode === 'inherit') return false
  return isExistingDirectory(binding.workspacePath)
}

function sanitizeWorkerSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 32)
  return cleaned || `worker-${randomBytes(3).toString('hex')}`
}

export function resolveDelegateWorktree(
  opts: ResolveDelegateWorktreeOptions,
): ResolveDelegateWorktreeResult {
  const { requestedWorkspace, baseCwd, parentSessionKey, memberName, targetAgentId, existingBinding, log } = opts

  // Implicit workspace on named resume: seamlessly stay in the member's prior worktree.
  if (!requestedWorkspace && hasReusableIsolatedWorktree(existingBinding)) {
    return {
      workspaceMode: existingBinding.workspaceMode ?? 'share',
      workspaceCwd: existingBinding.workspacePath,
      ...(existingBinding.workspaceBranch ? { workspaceBranch: existingBinding.workspaceBranch } : {}),
      reused: true,
    }
  }

  if (!requestedWorkspace || requestedWorkspace === 'inherit') {
    return { workspaceMode: 'inherit', workspaceCwd: baseCwd }
  }

  // Explicit `share` / `branch`: reuse existing on-disk isolated worktree if already created.
  if (hasReusableIsolatedWorktree(existingBinding)) {
    return {
      workspaceMode: existingBinding.workspaceMode ?? requestedWorkspace,
      workspaceCwd: existingBinding.workspacePath,
      ...(existingBinding.workspaceBranch ? { workspaceBranch: existingBinding.workspaceBranch } : {}),
      reused: true,
    }
  }

  const scopeId = createHash('sha256')
    .update(parentSessionKey || baseCwd)
    .digest('hex')
    .slice(0, 8)
  const workerSlug = memberName
    ? sanitizeWorkerSlug(memberName)
    : sanitizeWorkerSlug(`${targetAgentId}-${randomBytes(3).toString('hex')}`)

  const resolved = resolveWorkerWorkspaceForCwd(baseCwd, scopeId, workerSlug, requestedWorkspace, log)
  return {
    workspaceMode: resolved.mode,
    workspaceCwd: resolved.path,
    ...(resolved.branch ? { workspaceBranch: resolved.branch } : {}),
    ...(resolved.fellBackFromShare ? { fellBackFromShare: true } : {}),
  }
}
