/**
 * SkillStore — overlayed skill library facade.
 *
 * Thin facade preserving 100% of public value & type exports while keeping
 * `process.env` reads (`OPENCLAUDE_BASELINE_SKILLS_DIR`, `OPENCLAUDE_DEFAULT_AGENT_ID`)
 * in this top-level module.
 */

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

/**
 * Resolve the platform baseline skills dir from the environment.
 * Only the explicit `OPENCLAUDE_BASELINE_SKILLS_DIR` env is honored.
 */
export function resolveBaselineSkillsDirFromEnv(): string | undefined {
  const raw = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
  if (!raw || raw.trim() === '') return undefined
  return raw.trim()
}

/**
 * The default/generalist agent id — agents.yaml `default` (universally 'main' in
 * v5; users can't change it). Env override hook for a future non-'main' default.
 */
export function resolveDefaultAgentId(): string {
  return process.env.OPENCLAUDE_DEFAULT_AGENT_ID?.trim() || 'main'
}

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
