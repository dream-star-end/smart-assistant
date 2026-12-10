import type { IdentityCompatProfile } from '@openclaude/protocol'
import type { AuthorityPaths } from '../authorityPaths.js'

export const MAX_SKILL_NAME_LENGTH = 64
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024
export const MAX_SKILL_HISTORY_VERSIONS = 5
export const MAX_SKILL_FILE_READ_BYTES = 512 * 1024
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
export const SKILL_PRIORITY_MAX = 100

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

/** Precise overlay layer a skill was resolved from. ('hub' = marketplace-installed, reconciled by syncMarketplaceHub into the read-only hub overlay; lowest precedence.) */
export type SkillLayer = 'platform' | 'agent-seed' | 'project' | 'shared' | 'legacy' | 'hub'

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
  agentIds?: string[]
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
