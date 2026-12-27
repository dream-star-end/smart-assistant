import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanupContextReferences, contextReferenceSessionScope } from './contextReference.js'

export const SESSION_ARTIFACTS_DIR_NAME = '.openclaude-artifacts'
// Both stores must select the same scoped owner when a workspace is shared.
export const sessionArtifactScopeId = contextReferenceSessionScope

/**
 * Remove session-owned offloaded artifacts and context reference directories (B4).
 * When `sessionKey` is provided, ONLY removes `<workspaceDir>/.openclaude-artifacts/s-<hash>`
 * and `.openclaude-context-s-<hash>-*`, preserving sibling agents sharing the same peer/workspace.
 */
export async function cleanupSessionArtifacts(
  workspaceDir: string | undefined,
  sessionKey?: string,
): Promise<{ removedDirs: number }> {
  if (!workspaceDir) return { removedDirs: 0 }
  const removedDirs = await removeOffloadedArtifacts(workspaceDir, sessionKey)
  return { removedDirs: removedDirs + await cleanupContextReferences(workspaceDir, sessionKey) }
}

async function removeOffloadedArtifacts(workspaceDir: string, sessionKey?: string): Promise<number> {
  try {
    const artifactsRoot = join(workspaceDir, SESSION_ARTIFACTS_DIR_NAME)
    const target = sessionKey
      ? join(artifactsRoot, sessionArtifactScopeId(sessionKey))
      : artifactsRoot
    const st = await lstat(target).catch(() => null)
    if (st?.isDirectory() && !st.isSymbolicLink()) {
      await rm(target, { recursive: true, force: true })
      return 1
    }
    return 0
  } catch {
    // An inaccessible offload must not block independent reference cleanup.
    return 0
  }
}
