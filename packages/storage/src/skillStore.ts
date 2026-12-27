/**
 * SkillStore — overlayed skill library facade.
 *
 * Thin facade preserving public exports and resolving storage defaults at use time.
 */

import { resolveBaselineSkillsDirFromEnv, resolveDefaultAgentId } from './storageRuntimeSettings.js'
import {
  formatFrontmatter,
  normalizeSkillPriority,
  parseFrontmatter,
  searchSkillMetadata,
  validateSkillName,
} from './skillStore/frontmatterCodec.js'
import {
  normalizeSkillAgentScope,
  setDefaultAgentIdResolver,
  validateSkillAgentScope,
} from './skillStore/skillScope.js'
import {
  buildAgentSkillStoreWithEnv,
  buildRunSkillStoreWithEnv,
  buildUserSkillStoreWithEnv,
  isPlatformReservedSkillNameWithEnv,
  pruneSkillHistoryDir,
  SkillStore,
} from './skillStore/skillStoreFs.js'
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILE_READ_BYTES,
  MAX_SKILL_HISTORY_VERSIONS,
  MAX_SKILL_NAME_LENGTH,
  SKILL_AGENT_SCOPE_FILE,
  SKILL_BINARY_EXTENSIONS,
  SKILL_BINARY_SNIFF_BYTES,
  SKILL_PRIORITY_MAX,
  SKILL_PRIORITY_MIN,
  type SkillContent,
  type SkillFileReadResult,
  type SkillFrontmatter,
  type SkillLayer,
  type SkillMetadata,
  type SkillSaveOptions,
  type SkillScopeMode,
  type SkillSearchResult,
  type SkillSource,
  type SkillStoreCompatOptions,
  type SkillStoreOptions,
  type SkillViewOptions,
} from './skillStore/types.js'

export type {
  SkillContent,
  SkillFileReadResult,
  SkillFrontmatter,
  SkillLayer,
  SkillMetadata,
  SkillSaveOptions,
  SkillScopeMode,
  SkillSearchResult,
  SkillSource,
  SkillStoreCompatOptions,
  SkillStoreOptions,
  SkillViewOptions,
}

export {
  formatFrontmatter,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILE_READ_BYTES,
  MAX_SKILL_HISTORY_VERSIONS,
  MAX_SKILL_NAME_LENGTH,
  normalizeSkillAgentScope,
  normalizeSkillPriority,
  parseFrontmatter,
  pruneSkillHistoryDir,
  SKILL_AGENT_SCOPE_FILE,
  SKILL_BINARY_EXTENSIONS,
  SKILL_BINARY_SNIFF_BYTES,
  SKILL_PRIORITY_MAX,
  SKILL_PRIORITY_MIN,
  SkillStore,
  searchSkillMetadata,
  validateSkillAgentScope,
  validateSkillName,
}

export { resolveBaselineSkillsDirFromEnv, resolveDefaultAgentId }

setDefaultAgentIdResolver(resolveDefaultAgentId)

export function buildRunSkillStore(opts: {
  agentId: string
  projectId?: string | null
  projectSkillFiles?: ReadonlyMap<string, ReadonlyMap<string, string>>
  compat?: SkillStoreCompatOptions
}): SkillStore {
  return buildRunSkillStoreWithEnv(opts, {
    baselineDir: resolveBaselineSkillsDirFromEnv(),
    defaultAgentId: resolveDefaultAgentId(),
  })
}

export function buildAgentSkillStore(agentId: string, compat?: SkillStoreCompatOptions): SkillStore {
  return buildAgentSkillStoreWithEnv(
    agentId,
    {
      baselineDir: resolveBaselineSkillsDirFromEnv(),
      defaultAgentId: resolveDefaultAgentId(),
    },
    compat,
  )
}

export function buildUserSkillStore(agentId = 'main'): SkillStore {
  return buildUserSkillStoreWithEnv(agentId, resolveBaselineSkillsDirFromEnv())
}

export async function isPlatformReservedSkillName(name: string): Promise<boolean> {
  return isPlatformReservedSkillNameWithEnv(name, resolveBaselineSkillsDirFromEnv())
}
