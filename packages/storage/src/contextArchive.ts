/**
 * First-class reversible archive for Core memories (`memory-archive/`) and
 * user skills (`skills-archive/`), plus reversible semantic memory merge and
 * safety-scanned archived fallback search.
 *
 * Thin facade preserving public exports; the compatibility profile is read per call.
 */

import { identityCompatProfileSetting } from './storageRuntimeSettings.js'
import {
  archiveMemoryFiles,
  listArchivedMemories,
  restoreArchivedMemories,
  searchArchivedMemories,
} from './contextArchive/memoryArchive.js'
import {
  type ApplySemanticMemoryMergeInput,
  type ApplySemanticMemoryMergeResult,
  applySemanticMemoryMerge,
  type SemanticArchiveSuperseded,
  type SemanticMemoryMergeGroup,
} from './contextArchive/semanticMerge.js'
import type {
  ArchivedMemoryEntry,
  ArchivedSearchHit,
  ArchivedSkillEntry,
  ArchiveUserSkillGuard,
  MergedBatchArtifact,
} from './contextArchive/shared.js'
import {
  archiveUserSkill,
  checkSkillScopeVisibleToAgent,
  isSkillScopeSuperset,
  listArchivedSkills,
  parseCompatLocalSkillStorageId,
  resolveEffectiveSkillAgentScope,
  restoreArchivedSkills,
  searchArchivedSkillsWithCompat,
} from './contextArchive/skillArchive.js'

export type {
  ApplySemanticMemoryMergeInput,
  ApplySemanticMemoryMergeResult,
  ArchivedMemoryEntry,
  ArchivedSearchHit,
  ArchivedSkillEntry,
  ArchiveUserSkillGuard,
  MergedBatchArtifact,
  SemanticArchiveSuperseded,
  SemanticMemoryMergeGroup,
}

export {
  applySemanticMemoryMerge,
  archiveMemoryFiles,
  archiveUserSkill,
  isSkillScopeSuperset,
  listArchivedMemories,
  listArchivedSkills,
  resolveEffectiveSkillAgentScope,
  restoreArchivedMemories,
  restoreArchivedSkills,
  searchArchivedMemories,
}

export function resolveCompatLocalSkillStorageIdFromEnv(agentId?: string): string | undefined {
  return parseCompatLocalSkillStorageId(identityCompatProfileSetting(), agentId)
}

/**
 * Shared visibility check aligned 1-to-1 with active `SkillStore.scopeAllows('shared', agentIds)`,
 * including registered compat local skill storage identity aliases.
 */
export function isSkillScopeVisibleToAgent(
  agentIds: readonly string[] | undefined,
  agentId?: string,
  compatLocalSkillStorageId?: string,
): boolean {
  const cleanAgent = agentId?.trim()
  if (!cleanAgent) return true
  const resolvedCompat =
    compatLocalSkillStorageId?.trim() || resolveCompatLocalSkillStorageIdFromEnv(cleanAgent)
  return checkSkillScopeVisibleToAgent(agentIds, cleanAgent, resolvedCompat)
}

/**
 * Fallback lexical search over archived user skills (manifest + unregistered
 * orphan batch carriers + legacy date buckets).
 */
export async function searchArchivedSkills(
  skillsDir: string,
  query: string,
  limit = 3,
  opts?: { agentId?: string; compatLocalSkillStorageId?: string },
): Promise<ArchivedSearchHit[]> {
  const cleanAgent = opts?.agentId?.trim()
  const resolvedCompat =
    opts?.compatLocalSkillStorageId?.trim() ||
    (cleanAgent ? resolveCompatLocalSkillStorageIdFromEnv(cleanAgent) : undefined)
  return searchArchivedSkillsWithCompat(skillsDir, query, limit, {
    agentId: opts?.agentId,
    resolvedCompatLocalSkillStorageId: resolvedCompat,
  })
}
