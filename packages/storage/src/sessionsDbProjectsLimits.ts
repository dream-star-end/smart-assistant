/**
 * OCP-01 LimitRegistry declarations for SQLite/PG chat projects and project assets
 * (`sessionsDbProjects.ts`). Replaces module-level hardcoded numeric constants with
 * audited limits carrying explicit tier, unit, rationale, and onHit action.
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import { PROJECT_INSTRUCTIONS_MAX_CHARS } from '@openclaude/protocol/taskboardTypes'

export const SESSIONS_DB_PROJECTS_LIMIT_IDS = {
  chatProjectNameMax: 'sessions_db_projects.chat_project.name_max_chars',
  chatProjectInstructionsMax: 'sessions_db_projects.chat_project.instructions_max_chars',
  chatProjectColorMax: 'sessions_db_projects.chat_project.color_max_chars',
  chatProjectPerUserLimit: 'sessions_db_projects.chat_project.per_user_limit',
  chatProjectInstructionsInjectMax:
    'sessions_db_projects.chat_project.instructions_inject_max_chars',
  assetNameMax: 'sessions_db_projects.asset.name_max_chars',
  assetExcerptMax: 'sessions_db_projects.asset.excerpt_max_chars',
  assetMimeMax: 'sessions_db_projects.asset.mime_max_chars',
  assetSessionIdMax: 'sessions_db_projects.asset.session_id_max_chars',
  assetPerProjectLimit: 'sessions_db_projects.asset.per_project_limit',
  assetListLimitMax: 'sessions_db_projects.asset.list_limit_max',
  assetPinnedInjectMax: 'sessions_db_projects.asset.pinned_inject_max',
  assetSearchLimitMax: 'sessions_db_projects.asset.search_limit_max',
  assetSearchQueryMax: 'sessions_db_projects.asset.search_query_max_chars',
  assetProjectSearchLimitMax: 'sessions_db_projects.asset.project_search_limit_max',
  assetProjectSearchQueryMax: 'sessions_db_projects.asset.project_search_query_max_chars',
} as const

export const SESSIONS_DB_PROJECTS_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectNameMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap chat project display name length for sidebar layout and SQLite/PG API validation parity',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 60,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectInstructionsMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Bound stored per-project custom instructions length so prompt assembly token budget remains predictable',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: PROJECT_INSTRUCTIONS_MAX_CHARS,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectColorMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Bound project accent color token/hex string length to reject malformed or oversized metadata payloads',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 24,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectPerUserLimit,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'projects',
    rationale:
      'Cap active chat projects per user to bound sidebar full-list queries and per-tenant storage growth',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: 100,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectInstructionsInjectMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Cap sanitized project instructions injected into model context to preserve turn prompt token budget',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: PROJECT_INSTRUCTIONS_MAX_CHARS,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetNameMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap project asset display filename length to keep DB indexes, UI cards, and prompt indexes compact',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetExcerptMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Truncate stored project asset text excerpt so FTS/LIKE search rows and metadata responses stay bounded',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: 2_000,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetMimeMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Enforce RFC-aligned MIME type string length ceiling when validating uploaded or generated asset metadata',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSessionIdMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap originating session identifier length on asset records to match session primary key schema bounds',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetPerProjectLimit,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'assets',
    rationale:
      'Cap logical asset count per chat project to bound per-project SQLite/PG queries and version scans',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: 500,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetListLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap single-call project asset list page size to keep HTTP responses and client rendering bounded',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 500,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetPinnedInjectMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'assets',
    rationale:
      'Bound number of pinned project asset index entries injected into each turn system prompt',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: 20,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSearchLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap cross-project asset search result rows per query to keep Cmd+K search latency predictable',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSearchQueryMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Truncate cross-project asset search query strings to bound LIKE pattern compilation and scan cost',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetProjectSearchLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap single-project asset search hits returned per tool or API call to keep result payloads concise',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 20,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetProjectSearchQueryMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Truncate in-project asset search query strings to bound SQL LIKE pattern matching overhead',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
])

export function createSessionsDbProjectsLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  return createLimitRegistry({
    initial: SESSIONS_DB_PROJECTS_LIMITS,
    onLimitHit,
  })
}

export const sessionsDbProjectsLimits: LimitRegistry = createSessionsDbProjectsLimitRegistry()

const LIM = SESSIONS_DB_PROJECTS_LIMIT_IDS

export const CHAT_PROJECT_NAME_MAX = sessionsDbProjectsLimits.resolve(LIM.chatProjectNameMax)
export const PROJECT_INSTRUCTIONS_INJECT_MAX = sessionsDbProjectsLimits.resolve(
  LIM.chatProjectInstructionsInjectMax,
)
export const PROJECT_ASSET_NAME_MAX = sessionsDbProjectsLimits.resolve(LIM.assetNameMax)
export const PROJECT_ASSET_EXCERPT_MAX = sessionsDbProjectsLimits.resolve(LIM.assetExcerptMax)
export const PROJECT_ASSET_MIME_MAX = sessionsDbProjectsLimits.resolve(LIM.assetMimeMax)
export const PROJECT_ASSET_SESSION_ID_MAX = sessionsDbProjectsLimits.resolve(LIM.assetSessionIdMax)

export const PROJECT_ASSET_URL_RE = /^\/api\/media\/[0-9a-f]{64}\.[A-Za-z0-9]{1,32}$/
export const PROJECT_ASSET_CONTAINER_PREFIXES = [
  '/home/agent/.openclaude/uploads/',
  '/home/agent/.openclaude/generated/',
] as const
// biome-ignore lint/suspicious/noControlCharactersInRegex: moved verbatim from sessionsDb.ts (OCV5-485)
export const PROJECT_ASSET_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

export type ProjectAssetSource = 'upload' | 'output'

/** 去掉破坏提示结构的控制字符,截断到注入上限。 */
export function sanitizeProjectInstructions(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: moved verbatim from sessionsDb.ts (OCV5-485)
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  return cleaned.length > PROJECT_INSTRUCTIONS_INJECT_MAX
    ? cleaned.slice(0, PROJECT_INSTRUCTIONS_INJECT_MAX)
    : cleaned
}

export function parseChatProjectName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name.length >= 1 && name.length <= CHAT_PROJECT_NAME_MAX ? name : null
}

/** undefined = 未提供;null = 合法清空;invalid 由调用方映射 400。 */
export function parseChatProjectOptionalText(
  value: unknown,
  maxLen: number,
): { present: false } | { present: true; value: string | null } | { invalid: true } {
  if (value === undefined) return { present: false }
  if (value === null) return { present: true, value: null }
  if (typeof value !== 'string') return { invalid: true }
  const trimmed = value.trim()
  if (trimmed.length > maxLen) return { invalid: true }
  return { present: true, value: trimmed.length === 0 ? null : trimmed }
}

export function parseChatProjectSortOrder(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value))
    return null
  return value
}

export function stripProjectAssetControlChars(raw: string): string {
  return raw.replace(PROJECT_ASSET_CONTROL_CHARS, '')
}

export function parseProjectAssetName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = stripProjectAssetControlChars(value).trim()
  return name.length >= 1 && name.length <= PROJECT_ASSET_NAME_MAX ? name : null
}

export function parseProjectAssetSource(value: unknown): ProjectAssetSource | null {
  return value === 'upload' || value === 'output' ? value : null
}

export function parseProjectAssetUrl(
  value: unknown,
): { present: false } | { present: true; value: string } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'string') return { invalid: true }
  const url = value.trim()
  if (url.length === 0) return { present: false }
  return PROJECT_ASSET_URL_RE.test(url) ? { present: true, value: url } : { invalid: true }
}

export function parseProjectAssetContainerPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim()
  if (
    !path ||
    path.includes('..') ||
    stripProjectAssetControlChars(path) !== path ||
    /\s/.test(path)
  ) {
    return null
  }
  const matched = PROJECT_ASSET_CONTAINER_PREFIXES.some((prefix) => {
    if (!path.startsWith(prefix)) return false
    const rest = path.slice(prefix.length)
    return rest.length > 0 && !rest.includes('..')
  })
  return matched ? path : null
}

export function parseProjectAssetOptionalContainerPath(
  value: unknown,
): { present: false } | { present: true; value: string } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'string') return { invalid: true }
  if (value.trim().length === 0) return { present: false }
  const parsed = parseProjectAssetContainerPath(value)
  return parsed ? { present: true, value: parsed } : { invalid: true }
}

export function parseProjectAssetDigest(
  value: unknown,
): { present: false } | { present: true; value: string } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'string') return { invalid: true }
  const digest = value.trim().toLowerCase()
  if (digest.length === 0) return { present: false }
  return /^[0-9a-f]{64}$/.test(digest) ? { present: true, value: digest } : { invalid: true }
}

export function parseProjectAssetMime(
  value: unknown,
): { present: false } | { present: true; value: string } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'string') return { invalid: true }
  const mime = stripProjectAssetControlChars(value).trim()
  if (mime.length === 0) return { present: false }
  if (mime.length > PROJECT_ASSET_MIME_MAX || mime.includes('\n') || mime.includes('\r'))
    return { invalid: true }
  return { present: true, value: mime }
}

export function parseProjectAssetSize(
  value: unknown,
): { present: false } | { present: true; value: number } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    return { invalid: true }
  }
  return { present: true, value }
}

export function parseProjectAssetSessionId(
  value: unknown,
): { present: false } | { present: true; value: string } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'string') return { invalid: true }
  const id = stripProjectAssetControlChars(value).trim()
  if (id.length === 0) return { present: false }
  if (id.length > PROJECT_ASSET_SESSION_ID_MAX || id.includes('..') || /\s/.test(id))
    return { invalid: true }
  return { present: true, value: id }
}

export function parseProjectAssetProjectId(
  value: unknown,
): { present: false } | { present: true; value: string | null } | { invalid: true } {
  if (value === undefined) return { present: false }
  if (value === null) return { present: true, value: null }
  if (typeof value !== 'string') return { invalid: true }
  const id = value.trim()
  if (id.length === 0 || id === 'none') return { present: true, value: null }
  if (id.length < 8 || id.length > 64) return { invalid: true }
  return { present: true, value: id }
}

export function parseProjectAssetExcerpt(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const excerpt = stripProjectAssetControlChars(value).trim()
  if (!excerpt) return null
  return excerpt.length > PROJECT_ASSET_EXCERPT_MAX
    ? excerpt.slice(0, PROJECT_ASSET_EXCERPT_MAX)
    : excerpt
}

export function digestFromProjectAssetUrl(url: string): string | null {
  const m = url.match(/^\/api\/media\/([0-9a-f]{64})\./)
  return m ? m[1] : null
}
