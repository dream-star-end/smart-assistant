import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type { IdentityCompatProfile } from '@openclaude/protocol'
import type { AuthorityPaths } from '../authorityPaths.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'storage.skill_store_types', tier, unit, rationale, onHit, owner: 'storage', value }); return _lim.resolve(id) }
export const MAX_SKILL_NAME_LENGTH = reg('storage.skill_store_types.max_skill_name_length', 64, 'chars', 'Maximum skill slug name length accepted by SkillStore')
export const MAX_SKILL_DESCRIPTION_LENGTH = reg('storage.skill_store_types.max_skill_description_length', 1024, 'chars', 'Maximum skill description length stored in SkillStore metadata')
export const MAX_SKILL_HISTORY_VERSIONS = reg('storage.skill_store_types.max_skill_history_versions', 5, 'versions', 'Maximum historical skill revisions retained per skill on disk', 'L0_physical', 'truncate_with_ref')
export const MAX_SKILL_FILE_READ_BYTES = reg('storage.skill_store_types.max_skill_file_read_bytes', 512 * 1024, 'bytes', 'Maximum file size read when loading skill files into memory', 'L0_physical', 'truncate_with_ref')
export const SKILL_BINARY_SNIFF_BYTES = 8 * 1024
export const SKILL_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.pdf',
  '.zip',
  '.woff2',
  '.ttf',
  '.ico',
  '.bin',
  '.mp3',
  '.mp4',
])

export const SKILL_PRIORITY_MIN = -100
export const SKILL_PRIORITY_MAX = reg('storage.skill_store_types.skill_priority_max', 100, 'priority', 'Upper bound of normalized SkillStore prompt-injection priority')

export const VALID_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
export const VALID_VERSION_RE = /^\d+\.\d+\.\d+$/
export const VALID_AGENT_ID_RE = /^[a-zA-Z0-9_-]+$/
export const SKILL_AGENT_SCOPE_FILE = '.openclaude-agent-scope.json'

export interface SkillFileReadResult {
  content: string
  size: number
  isBinary: boolean
  truncated: boolean
}

export interface SkillFrontmatter {
  name: string
  description: string
  version?: string
  tags?: string[]
  related_skills?: string[]
  created_at?: string
  updated_at?: string
  /**
   * 注入菜单排序提示(越大越靠前),仅影响系统提示 SKILLS slot 的展示顺序,
   * 不影响 skill_search/管理面板。范围钳制 [-100,100],缺省视为 0。
   */
  priority?: number
}

export type SkillSource = 'user' | 'platform'

/** Precise overlay layer a skill was resolved from. ('hub' = marketplace-installed; 'codex-plugin' = read-only ~/.codex/plugins skills; lowest precedence.) */
export type SkillLayer = 'platform' | 'agent-seed' | 'project' | 'shared' | 'legacy' | 'hub' | 'codex-plugin'

export interface SkillMetadata extends SkillFrontmatter {
  path: string
  source: SkillSource
  layer: SkillLayer
  writable: boolean
  agentIds: string[]
}

export interface SkillContent extends SkillMetadata {
  body: string
  rawContent: string
  files?: string[]
}

/**
 * Visibility scope for the read APIs (`list`/`view`).
 */
export interface SkillViewOptions {
  includePlatform?: boolean
}

export type SkillScopeMode = 'runtime' | 'management'

export interface SkillSaveOptions {
  /** Compare the already authorized row again under the per-skill write lock.
   * null pins creation, undefined preserves existing management behavior. */
  expectedBase?: SkillContent | null
  agentIds?: string[]
  /** Private, managed workflows only. The trusted owner checks consent and
   * calls publish exactly once inside its synchronous ledger transaction.
   * A veto must return false; never keep publish for a later attempt. */
  commitManaged?: (rawContent: string, publish: () => void) => boolean
}

export interface SkillSearchResult extends SkillMetadata {
  score: number
  matched: string[]
}

/**
 * A4 identity-compat asset wiring for a specialized agent's store.
 */
export interface SkillStoreCompatOptions {
  profile: IdentityCompatProfile
}

export interface SkillStoreOptions {
  /** Trusted explicit formal root; absent preserves the legacy storage layout. */
  authorityPaths?: AuthorityPaths
  /** Optional read-only platform baseline skills directory. */
  baselineDir?: string
  /** Optional read-only per-agent platform seed directory. */
  agentSeedDir?: string
  /** Optional user-level shared skills root (~/.openclaude/skills). */
  sharedDir?: string
  /** Marketplace-installed skills dir (read-only `hub` layer). */
  hubDir?: string
  /** Optional read-only Codex native plugins root (~/.codex/plugins). */
  codexPluginsDir?: string
  /** Optional per-project skill overlay (`~/.openclaude/projects/<id>/skills`). */
  projectDir?: string
  /** Gateway-owned per-file hashes for the project overlay (ledger). */
  projectSkillFiles?: ReadonlyMap<string, ReadonlyMap<string, string>>
  /** Whether the shared root is writable through this store. */
  sharedWritable?: boolean
  /** Runtime mode filters shared/hub skills by `.openclaude-agent-scope.json`. */
  scopeMode?: SkillScopeMode
  /** User-level aggregation mode (for the agentId-less `/api/skills` surface). */
  aggregateLegacy?: boolean
  /** A4 identity-compat assets (see SkillStoreCompatOptions). */
  compat?: SkillStoreCompatOptions
}
