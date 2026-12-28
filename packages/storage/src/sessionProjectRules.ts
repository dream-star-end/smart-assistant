// Storage-neutral project, asset and version decisions. Backends own all reads,
// writes and conflict handling; no SQLite handles or workspace files here.
import { escapeLikePattern } from './sessions/types.js'
import {
  type ProjectAssetSource,
  SESSIONS_DB_PROJECTS_LIMIT_IDS as LIM,
  digestFromProjectAssetUrl,
  parseProjectAssetDigest,
  parseProjectAssetExcerpt,
  parseProjectAssetMime,
  parseProjectAssetName,
  parseProjectAssetOptionalContainerPath,
  parseProjectAssetProjectId,
  parseProjectAssetSessionId,
  parseProjectAssetSize,
  parseProjectAssetSource,
  parseProjectAssetUrl,
  sessionsDbProjectsLimits,
} from './sessionsDbProjectsLimits.js'

export const BOARD_PROJECT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseBoardProjectId(value: unknown):
  | { present: false }
  | { present: true; value: string | null }
  | { invalid: true } {
  if (value === undefined) return { present: false }
  if (value === null) return { present: true, value: null }
  if (typeof value !== 'string') return { invalid: true }
  const trimmed = value.trim()
  if (trimmed === '') return { present: true, value: null }
  if (!BOARD_PROJECT_ID_RE.test(trimmed)) return { invalid: true }
  return { present: true, value: trimmed.toLowerCase() }
}

export function assetsRevision(assets: Array<{ updatedAt?: number; createdAt?: number }>): number {
  let max = 0
  for (const a of assets) {
    const n = Number(a.updatedAt ?? a.createdAt ?? 0)
    if (Number.isFinite(n) && n > max) max = n
  }
  return max
}

export const CHAT_PROJECT_INSTRUCTIONS_MAX = sessionsDbProjectsLimits.resolve(
  LIM.chatProjectInstructionsMax,
)

export const CHAT_PROJECT_COLOR_MAX = sessionsDbProjectsLimits.resolve(LIM.chatProjectColorMax)

export const CHAT_PROJECT_PER_USER_LIMIT = sessionsDbProjectsLimits.resolve(
  LIM.chatProjectPerUserLimit,
)

export type ChatProject = {
  id: string
  name: string
  instructions: string | null
  color: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
  sessionCount: number
  boardProjectId: string | null
  archivedAt: number | null
  pinnedAt: number | null
  template: ChatProjectTemplate | null
}

/** Decides the default workspace of a new project; null for projects created before templates. */
export const CHAT_PROJECT_TEMPLATES = ['blank', 'repo', 'research', 'writing'] as const

export type ChatProjectTemplate = (typeof CHAT_PROJECT_TEMPLATES)[number]

export function parseChatProjectTemplate(value: unknown): ChatProjectTemplate | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null
  return typeof value === 'string' && (CHAT_PROJECT_TEMPLATES as readonly string[]).includes(value)
    ? (value as ChatProjectTemplate)
    : 'invalid'
}

export type ChatProjectCreateError =
  | 'limit_exceeded'
  | 'invalid_name'
  | 'invalid_instructions'
  | 'invalid_color'
  | 'invalid_template'

export type ChatProjectUpdateError =
  | 'not_found'
  | 'invalid_name'
  | 'invalid_instructions'
  | 'invalid_color'
  | 'invalid_sort_order'
  | 'invalid_board_project_id'
  | 'board_project_bound'
  | 'invalid_flag'

export type ChatProjectDeleteError = 'not_found'

export type ChatProjectRestoreError =
  | 'not_found'
  | 'expired'
  | 'limit_exceeded'
  | 'board_project_bound'

/** A deleted project can be restored this long after deletion. */
export const CHAT_PROJECT_RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

/**
 * What a delete unlinked, kept on the project row so a restore can put it
 * back. pausedCronJobIds are the jobs the client paused (fenced) before the
 * delete; a restore hands them back to be re-enabled.
 */
export type ChatProjectDeletedManifest = {
  sessionIds: string[]
  assetIds: string[]
  pausedCronJobIds: string[]
  at: number
}

export type ChatProjectRestoreResult =
  | {
      ok: true
      project: ChatProject
      pausedCronJobIds: string[]
      relinkedSessions: number
      relinkedSessionIds: string[]
      relinkedAssets: number
    }
  | { ok: false; error: ChatProjectRestoreError }

export type DeletedChatProject = {
  id: string
  name: string
  deletedAt: number
  sessionCount: number
}

export function parseDeletedManifest(raw: unknown): ChatProjectDeletedManifest {
  try {
    const m = (
      typeof raw === 'string' ? JSON.parse(raw) : raw
    ) as Partial<ChatProjectDeletedManifest> | null
    const ids = (x: unknown) =>
      Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []
    return {
      sessionIds: ids(m?.sessionIds),
      assetIds: ids(m?.assetIds),
      pausedCronJobIds: ids(m?.pausedCronJobIds),
      at: Number(m?.at) || 0,
    }
  } catch {
    return { sessionIds: [], assetIds: [], pausedCronJobIds: [], at: 0 }
  }
}

export type ChatProjectCreateResult =
  | { ok: true; project: ChatProject }
  | { ok: false; error: ChatProjectCreateError }

export type ChatProjectUpdateResult =
  | { ok: true; project: ChatProject }
  | { ok: false; error: ChatProjectUpdateError }

export type ChatProjectDeleteResult = { ok: true } | { ok: false; error: ChatProjectDeleteError }

export const PROJECT_ASSET_PER_PROJECT_LIMIT = sessionsDbProjectsLimits.resolve(
  LIM.assetPerProjectLimit,
)

export const PROJECT_ASSET_LIST_LIMIT_DEFAULT = 200

export const PROJECT_ASSET_LIST_LIMIT_MAX = sessionsDbProjectsLimits.resolve(LIM.assetListLimitMax)

export const PROJECT_ASSET_PINNED_INJECT_MAX = sessionsDbProjectsLimits.resolve(
  LIM.assetPinnedInjectMax,
)

export type ProjectAsset = {
  id: string
  projectId: string | null
  source: ProjectAssetSource
  sessionId: string | null
  name: string
  url: string | null
  containerPath: string | null
  mime: string | null
  sizeBytes: number | null
  digest: string | null
  excerpt: string | null
  pinned: boolean
  createdAt: number
  updatedAt: number
  /**
   * 产出物版本数:只出现在 list 结果里,且只在同一源路径(container_path)有 >1 个
   * 未删版本时给出。list 对每个源路径只回最新版本那一行。
   */
  versionCount?: number
}

export type ProjectAssetCreateError =
  | 'limit_exceeded'
  | 'invalid_name'
  | 'invalid_source'
  | 'invalid_url'
  | 'invalid_container_path'
  | 'invalid_locator'
  | 'invalid_digest'
  | 'invalid_mime'
  | 'invalid_size'
  | 'invalid_session'
  | 'invalid_captured_at'
  | 'project_not_found'

export type ProjectAssetUpdateError =
  | 'not_found'
  | 'invalid_name'
  | 'project_not_found'
  | 'limit_exceeded'

export type ProjectAssetDeleteError = 'not_found'

export type ProjectAssetCreateResult =
  | { ok: true; asset: ProjectAsset; created: boolean }
  | { ok: false; error: ProjectAssetCreateError }

export type ProjectAssetUpdateResult =
  | { ok: true; asset: ProjectAsset }
  | { ok: false; error: ProjectAssetUpdateError }

export type ProjectAssetDeleteResult = { ok: true } | { ok: false; error: ProjectAssetDeleteError }

export type ListProjectAssetsOpts = {
  /**
   * `string`: assets in that chat project;
   * `null`: only ungrouped assets (`project_id IS NULL`);
   * `undefined`: across all projects and ungrouped assets.
   */
  projectId?: string | null
  source?: ProjectAssetSource
  limit?: number
}

/** Cross-project search (Cmd+K): name/excerpt substring over the caller's non-deleted assets. */
export type SearchProjectAssetsOpts = {
  q: string
  source?: ProjectAssetSource
  limit?: number
}

export const PROJECT_ASSET_SEARCH_LIMIT_DEFAULT = 20

export const PROJECT_ASSET_SEARCH_LIMIT_MAX = sessionsDbProjectsLimits.resolve(
  LIM.assetSearchLimitMax,
)

export const PROJECT_ASSET_SEARCH_QUERY_MAX = sessionsDbProjectsLimits.resolve(
  LIM.assetSearchQueryMax,
)

export type ProjectAssetCreateInput = {
  projectId?: unknown
  source?: unknown
  sessionId?: unknown
  name?: unknown
  url?: unknown
  containerPath?: unknown
  mime?: unknown
  size?: unknown
  digest?: unknown
  excerpt?: unknown
  pinned?: unknown
  /**
   * 产出物:容器读到这份字节时源文件的 mtime(ms)。只用来认出重放的旧登记,
   * 不落库。缺省(旧容器 / 恢复 / 回填工具)= 只和最新版本比。
   */
  capturedAt?: unknown
}

export type ProjectAssetUpdateInput = {
  pinned?: unknown
  name?: unknown
  projectId?: unknown
}

export type ParsedProjectAssetCreate = {
  projectIdPresent: boolean
  projectId: string | null
  source: ProjectAssetSource
  sessionId: string | null
  name: string
  url: string | null
  containerPath: string | null
  mime: string | null
  sizeBytes: number | null
  digest: string | null
  excerpt: string | null
  pinned: boolean
  capturedAt: number | null
}

export type ClientSessionMetaPatch = {
  title?: string
  modelId?: string
  projectId?: string | null
  pinned?: boolean
  archived?: boolean
  /** 执行环境：null = 云端；字符串 = 桌面设备 id（格式由路由层校验）。 */
  executionDeviceId?: string | null
}

export type PatchClientSessionMetaResult =
  | { ok: true; updatedAt: number }
  | { ok: false; error: 'not_found' | 'project_not_found' }

function parseAssetLocator(
  input: ProjectAssetCreateInput,
):
  | ({ ok: true } & Pick<ParsedProjectAssetCreate, 'url' | 'containerPath' | 'digest' | 'mime' | 'sizeBytes'>)
  | { ok: false; error: ProjectAssetCreateError } {
  const url = parseProjectAssetUrl(input.url)
  if ('invalid' in url) return { ok: false, error: 'invalid_url' }
  const containerPath = parseProjectAssetOptionalContainerPath(input.containerPath)
  if ('invalid' in containerPath) return { ok: false, error: 'invalid_container_path' }
  const urlValue = url.present ? url.value : null
  const containerValue = containerPath.present ? containerPath.value : null
  if (!urlValue && !containerValue) return { ok: false, error: 'invalid_locator' }
  const digest = parseProjectAssetDigest(input.digest)
  if ('invalid' in digest) return { ok: false, error: 'invalid_digest' }
  const mime = parseProjectAssetMime(input.mime)
  if ('invalid' in mime) return { ok: false, error: 'invalid_mime' }
  const size = parseProjectAssetSize(input.size)
  if ('invalid' in size) return { ok: false, error: 'invalid_size' }
  let digestValue = digest.present ? digest.value : null
  if (!digestValue && urlValue) digestValue = digestFromProjectAssetUrl(urlValue)
  return {
    ok: true,
    url: urlValue,
    containerPath: containerValue,
    digest: digestValue,
    mime: mime.present ? mime.value : null,
    sizeBytes: size.present ? size.value : null,
  }
}

export function parseProjectAssetCreateInput(
  input: ProjectAssetCreateInput,
): { ok: true; value: ParsedProjectAssetCreate } | { ok: false; error: ProjectAssetCreateError } {
  const name = parseProjectAssetName(input.name)
  if (!name) return { ok: false, error: 'invalid_name' }
  const source = parseProjectAssetSource(input.source)
  if (!source) return { ok: false, error: 'invalid_source' }
  const projectId = parseProjectAssetProjectId(input.projectId)
  if ('invalid' in projectId) return { ok: false, error: 'project_not_found' }
  const locator = parseAssetLocator(input)
  if (!locator.ok) return locator
  const sessionId = parseProjectAssetSessionId(input.sessionId)
  if ('invalid' in sessionId) return { ok: false, error: 'invalid_session' }
  const capturedAt = parseProjectAssetCapturedAt(input.capturedAt)
  if ('invalid' in capturedAt) return { ok: false, error: 'invalid_captured_at' }
  return {
    ok: true,
    value: {
      projectIdPresent: projectId.present,
      projectId: projectId.present ? projectId.value : null,
      source,
      sessionId: sessionId.present ? sessionId.value : null,
      name,
      url: locator.url,
      containerPath: locator.containerPath,
      mime: locator.mime,
      sizeBytes: locator.sizeBytes,
      digest: locator.digest,
      excerpt: parseProjectAssetExcerpt(input.excerpt),
      pinned: input.pinned === true,
      capturedAt: capturedAt.present ? capturedAt.value : null,
    },
  }
}

export function parseProjectAssetCapturedAt(
  value: unknown,
): { present: false } | { present: true; value: number } | { invalid: true } {
  if (value === undefined || value === null) return { present: false }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return { invalid: true }
  return { present: true, value }
}

/** list 折叠版本用的分组键;SQLite / PG 同一表达式。 */
export const PROJECT_ASSET_VERSION_GROUP_SQL =
  "CASE WHEN source = 'output' AND container_path IS NOT NULL THEN 'p:' || container_path ELSE 'i:' || id END"

/** versionCount 只在有多个版本时出现,单版本的行形状与以前一致。 */
export function withVersionCount(asset: ProjectAsset, count: number): ProjectAsset {
  return Number.isFinite(count) && count > 1 ? { ...asset, versionCount: count } : asset
}

/**
 * project_search (agent tool): one chat project's non-deleted assets, matched by
 * name or excerpt substring. Outputs fold to their latest version first, so an
 * older version's text never surfaces. The caller resolves the chat project
 * from a verified identity; this only adds the user_id scope on top.
 */
export type SearchChatProjectAssetsOpts = {
  q: string
  source?: ProjectAssetSource
  limit?: number
}

export const PROJECT_ASSET_PROJECT_SEARCH_LIMIT_DEFAULT = 8

export const PROJECT_ASSET_PROJECT_SEARCH_LIMIT_MAX = sessionsDbProjectsLimits.resolve(
  LIM.assetProjectSearchLimitMax,
)

export const PROJECT_ASSET_PROJECT_SEARCH_QUERY_MAX = sessionsDbProjectsLimits.resolve(
  LIM.assetProjectSearchQueryMax,
)

/** Shared by both backends: null = nothing to search (empty query). */
export function normalizeChatProjectAssetSearch(
  opts: SearchChatProjectAssetsOpts,
): { like: string; limit: number; source: ProjectAssetSource | null } | null {
  const q =
    typeof opts.q === 'string' ? opts.q.trim().slice(0, PROJECT_ASSET_PROJECT_SEARCH_QUERY_MAX) : ''
  if (!q) return null
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(PROJECT_ASSET_PROJECT_SEARCH_LIMIT_MAX, Math.floor(opts.limit))
      : PROJECT_ASSET_PROJECT_SEARCH_LIMIT_DEFAULT
  const source = opts.source === 'upload' || opts.source === 'output' ? opts.source : null
  return { like: `%${escapeLikePattern(q)}%`, limit, source }
}
