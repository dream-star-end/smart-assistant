/**
 * Multimodal media indexing and cross-modal vector search handlers (OCV5-1225).
 *
 * Shared by both the `openclaude-memory` MCP server (`media_index` / `media_search`)
 * and the `oc-memory` CLI (`media-index` / `media-search`).
 * Never writes to `stdout`; diagnostics go strictly to `stderr` (`writeErr`).
 */
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, posix, resolve as resolvePath } from 'node:path'
import {
  type EmbeddingProvider,
  type SearchMediaOptions,
  configFromEnv,
  createEmbeddingProvider,
  memoryGeminiProvider,
  isPersonalMemoryRuntime,
  getEmbeddingProvider,
  isEmbeddingAvailable,
  isManagedAgentRuntime,
  readMemoryTurnPolicy,
} from '@openclaude/storage'
import { explicitMediaScope } from './explicitMediaScope.js'
import { policySessionKey, skillIdentitySettings } from './memoryRuntimeSettings.js'
import {
  type ContainerHostPathOptions,
  resolveContainerHostRepoPath,
  resolveHostRepoRoot,
} from './containerPathGuard.js'

export interface MediaEmbeddingRecord {
  id: string
  sha256: string
  filePath: string
  mimeType: string
  pageStart: number | null
  pageEnd: number | null
  startSec?: number
  endSec?: number
  sizeBytes: number
  mtimeMs: number
  createdAt: number
}

export interface MediaIndexResult {
  status: 'indexed' | 'deduped' | 'skipped'
  reason?: string
  filePath: string
  mimeType?: string
  sha256?: string
  chunksIndexed: number
  chunksTotal: number
  records: MediaEmbeddingRecord[]
}

export interface MediaSearchHit {
  id: string
  filePath: string
  mimeType: string
  pageStart: number | null
  pageEnd: number | null
  startSec?: number
  endSec?: number
  sizeBytes: number
  mtimeMs: number
  sha256: string
  score: number
}

export interface MediaSearchResult {
  status: 'ok' | 'degraded'
  reason?: string
  hits: MediaSearchHit[]
}

export interface MediaToolTextResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export type MediaIndexFn = (
  filePath: string,
  opts?: { provider?: EmbeddingProvider | null; mimeType?: string },
) => Promise<MediaIndexResult>

export type MediaSearchFn = (
  query: string,
  opts?: SearchMediaOptions,
) => Promise<MediaSearchResult>

export interface MediaToolsDeps {
  cwd?: string
  env?: Readonly<NodeJS.ProcessEnv>
  provider?: EmbeddingProvider | null
  indexFn?: MediaIndexFn
  searchFn?: MediaSearchFn
  containerPathOpts?: ContainerHostPathOptions
  resolveRealpath?: (targetPath: string) => Promise<string>
  writeErr?: (line: string) => void
}

export const MEDIA_SEARCH_DEFAULT_TOP_K = 5
export const MEDIA_SEARCH_MAX_TOP_K = 50

const FORBIDDEN_SYSTEM_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/sbin',
  '/usr/sbin',
  '/var/run',
  '/var/log',
  '/run',
] as const

const SENSITIVE_CREDENTIAL_SEGMENTS = [
  '/.ssh',
  '/.gnupg',
  '/.aws',
  '/.openclaude/credentials',
  '/.openclaude/.secrets',
] as const

function defaultWriteErr(line: string): void {
  if (process.stderr.destroyed || !process.stderr.writable) return
  try {
    process.stderr.write(line.endsWith('\n') ? line : `${line}\n`)
  } catch {
    /* best-effort stderr logging; never fall back to stdout */
  }
}

function toolOk(text: string): MediaToolTextResult {
  return { content: [{ type: 'text', text }] }
}

function toolError(text: string): MediaToolTextResult {
  return { content: [{ type: 'text', text: `error: ${text}` }], isError: true }
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {}
}

function stripTrailingSlashes(p: string): string {
  const trimmed = p.replace(/\/+$/, '')
  return trimmed || '/'
}

function isForbiddenTargetPath(targetPath: string): boolean {
  const clean = stripTrailingSlashes(posix.normalize(targetPath))
  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (clean === prefix || clean.startsWith(`${prefix}/`)) return true
  }
  for (const seg of SENSITIVE_CREDENTIAL_SEGMENTS) {
    if (clean.includes(`${seg}/`) || clean.endsWith(seg)) return true
  }
  return false
}

async function resolveNearestRealpath(
  targetPath: string,
  realpathFn: (p: string) => Promise<string>,
): Promise<string | null> {
  let cursor = stripTrailingSlashes(targetPath)
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      return await realpathFn(cursor)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') return null
      const parent = dirname(cursor)
      if (!parent || parent === cursor) break
      cursor = parent
    }
  }
  return null
}

async function resolveSafeMediaPath(
  rawPath: string,
  deps?: MediaToolsDeps,
): Promise<
  | { readonly ok: true; readonly path: string; readonly hint?: string }
  | { readonly ok: false; readonly error: string }
> {
  const trimmed = rawPath.trim()
  if (!trimmed) return { ok: false, error: 'media_index: path 不能为空' }
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    return { ok: false, error: 'media_index: 非法路径字符' }
  }

  const hostRes = await resolveContainerHostRepoPath(trimmed, {
    hostRoot: resolveHostRepoRoot(deps?.env),
    ...deps?.containerPathOpts,
  })
  if (hostRes.kind === 'error') {
    return { ok: false, error: `media_index: ${hostRes.message}` }
  }

  const candidate = hostRes.path
  const hint = hostRes.kind === 'remapped' ? hostRes.hint : undefined
  const baseCwd = deps?.cwd?.trim() || process.cwd()
  const resolved = isAbsolute(candidate)
    ? posix.normalize(candidate)
    : resolvePath(baseCwd, candidate)

  if (isForbiddenTargetPath(resolved)) {
    return { ok: false, error: `media_index: 路径安全校验失败，禁止访问敏感系统路径 ${resolved}` }
  }

  const real = await resolveNearestRealpath(resolved, deps?.resolveRealpath ?? realpath)
  if (real && isForbiddenTargetPath(real)) {
    return { ok: false, error: `media_index: 路径安全校验失败，符号链接指向敏感系统路径 ${real}` }
  }

  return { ok: true, path: resolved, ...(hint ? { hint } : {}) }
}

function resolveOptionalEmbeddingProvider(deps?: MediaToolsDeps): EmbeddingProvider | null {
  if (deps && 'provider' in deps) return deps.provider ?? null
  const logErr = deps?.writeErr ?? defaultWriteErr
  try {
    if (isPersonalMemoryRuntime(deps?.env) || isPersonalMemoryRuntime()) {
      return memoryGeminiProvider(deps?.env)
    }
    if (deps?.env) {
      const cfg = configFromEnv(deps.env as NodeJS.ProcessEnv)
      const providerType = cfg.provider ?? 'openai'
      if (
        (providerType === 'openai' || providerType === 'gemini') &&
        (cfg.apiKey ?? '').length > 0
      ) {
        return createEmbeddingProvider(cfg)
      }
      return null
    }
    return isEmbeddingAvailable() ? getEmbeddingProvider() : null
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logErr(`[mcp-memory] media embedding provider init failed (degrading): ${msg}`)
    return null
  }
}

async function loadStorageMediaApi(): Promise<{
  indexMediaFile: MediaIndexFn
  searchMediaByQuery: MediaSearchFn
}> {
  const storage = (await import('@openclaude/storage')) as unknown as {
    indexMediaFile?: MediaIndexFn
    searchMediaByQuery?: MediaSearchFn
  }
  if (
    typeof storage.indexMediaFile !== 'function' ||
    typeof storage.searchMediaByQuery !== 'function'
  ) {
    throw new Error('@openclaude/storage missing indexMediaFile / searchMediaByQuery exports')
  }
  return {
    indexMediaFile: storage.indexMediaFile,
    searchMediaByQuery: storage.searchMediaByQuery,
  }
}

function formatPageRange(pageStart: number | null, pageEnd: number | null): string | null {
  if (pageStart == null && pageEnd == null) return null
  if (pageStart != null && pageEnd != null) return `p.${pageStart}-${pageEnd}`
  return `p.${pageStart ?? pageEnd}`
}

function formatRecordPageSummary(records: readonly MediaEmbeddingRecord[]): string | null {
  const ranges = records
    .map((r) => formatPageRange(r.pageStart, r.pageEnd))
    .filter((r): r is string => Boolean(r))
  if (ranges.length === 0) return null
  return ranges.join(', ')
}

export function formatMediaIndexResult(res: MediaIndexResult, pathHint?: string): string {
  const sha = (res.sha256 || res.records[0]?.sha256 || '').slice(0, 12)
  const pages = formatRecordPageSummary(res.records)
  const lines: string[] = []
  if (pathHint) lines.push(pathHint)
  lines.push(`status=${res.status}${res.reason ? ` reason=${res.reason}` : ''}`)
  lines.push(`file: ${res.filePath}`)
  if (res.mimeType) lines.push(`mime: ${res.mimeType}`)
  lines.push(`chunks: ${res.chunksIndexed}/${res.chunksTotal}`)
  if (pages) lines.push(`pages: ${pages}`)
  if (sha) lines.push(`sha256: ${sha}`)
  if (res.status === 'skipped') {
    lines.push(`提示: 已跳过索引（原因: ${res.reason ?? 'unknown'}），不影响正常对话。`)
  }
  return lines.join('\n')
}

export function formatMediaSearchResult(query: string, res: MediaSearchResult): string {
  if (res.status === 'degraded') {
    return [
      `status=degraded${res.reason ? ` reason=${res.reason}` : ''}`,
      `提示: 多模态向量检索当前处于降级状态（${res.reason ?? 'multimodal_provider_unavailable'}），请检查 Gemini Embedding 2 配置或稍后重试。`,
    ].join('\n')
  }
  const sorted = [...res.hits].sort((a, b) => b.score - a.score)
  if (sorted.length === 0) {
    return `status=ok hits=0\n未找到与「${query}」匹配的多模态媒体文件。`
  }
  const lines = [`status=ok hits=${sorted.length}`]
  sorted.forEach((hit, idx) => {
    const pages = formatPageRange(hit.pageStart, hit.pageEnd)
    const location = /^(audio|video)\//.test(hit.mimeType)
      ? hit.startSec != null && hit.endSec != null ? `${hit.startSec}s–${hit.endSec}s` : '00:00 起 · 整段'
      : pages
    const meta = [hit.mimeType, location].filter(Boolean).join(', ')
    const sha = hit.sha256 ? ` sha256=${hit.sha256.slice(0, 12)}` : ''
    lines.push(`${idx + 1}. ${hit.filePath} (${meta}) score=${hit.score.toFixed(3)}${sha}`)
  })
  return lines.join('\n')
}

export async function handleMediaIndex(
  args: unknown,
  deps?: MediaToolsDeps,
): Promise<MediaToolTextResult> {
  const input = asRecord(args)
  if (typeof input.path !== 'string') {
    return toolError('media_index: path 必填且必须为字符串')
  }
  if (
    input.mimeType !== undefined &&
    input.mimeType !== null &&
    typeof input.mimeType !== 'string'
  ) {
    return toolError('media_index: mimeType 必须是字符串')
  }
  const mimeType =
    typeof input.mimeType === 'string' && input.mimeType.trim() ? input.mimeType.trim() : undefined

  const pathRes = await resolveSafeMediaPath(input.path, deps)
  if (!pathRes.ok) return toolError(pathRes.error)

  const logErr = deps?.writeErr ?? defaultWriteErr
  try {
    const indexFn = deps?.indexFn ?? (await loadStorageMediaApi()).indexMediaFile
    const provider = resolveOptionalEmbeddingProvider(deps)
    const result = await indexFn(pathRes.path, {
      ...(provider !== undefined ? { provider } : {}),
      ...(mimeType ? { mimeType } : {}),
    })
    return toolOk(formatMediaIndexResult(result, pathRes.hint))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logErr(`[mcp-memory] media_index failed: ${msg}`)
    return toolError(`media_index 执行失败: ${msg}`)
  }
}

// A long-lived MCP process may serve different sessions; bind to the connection,
// not the daemon's process-wide session. Use the same deep-search turn policy.
function mediaSearchGuard(env?: Readonly<NodeJS.ProcessEnv>) {
  const managed = isManagedAgentRuntime(undefined, env)
  const key = policySessionKey(env)
  const identity = JSON.stringify(skillIdentitySettings(env))
  return async (): Promise<boolean> => {
    if (managed) {
      if (!key) return false
      const policy = await readMemoryTurnPolicy(key)
      if (!policy.allowed || policy.reason === 'on_demand_core' || policy.reason === 'inherited_parent_core') return false
    }
    return policySessionKey(env) === key && isManagedAgentRuntime(undefined, env) === managed &&
      JSON.stringify(skillIdentitySettings(env)) === identity
  }
}

function allowMediaPath(path: string): boolean {
  return isAbsolute(path) && !/[\r\n\0]/.test(path) && !isForbiddenTargetPath(path)
}

export async function handleMediaSearch(
  args: unknown,
  deps?: MediaToolsDeps,
): Promise<MediaToolTextResult> {
  const input = asRecord(args)
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (!query) {
    return toolError('media_search: query 不能为空')
  }

  let topK = MEDIA_SEARCH_DEFAULT_TOP_K
  if (input.topK != null) {
    if (
      typeof input.topK !== 'number' ||
      !Number.isFinite(input.topK) ||
      !Number.isInteger(input.topK) ||
      input.topK < 1
    ) {
      return toolError(`media_search: topK 必须是 1-${MEDIA_SEARCH_MAX_TOP_K} 的正整数`)
    }
    topK = Math.min(MEDIA_SEARCH_MAX_TOP_K, input.topK)
  }

  if (input.mimePrefix != null && typeof input.mimePrefix !== 'string') {
    return toolError('media_search: mimePrefix 必须是字符串')
  }
  const mimePrefix =
    typeof input.mimePrefix === 'string' && input.mimePrefix.trim()
      ? input.mimePrefix.trim()
      : undefined

  const logErr = deps?.writeErr ?? defaultWriteErr
  try {
    const stillAllowed = mediaSearchGuard(deps?.env)
    const denied = () => toolError('media_search: 当前会话不允许检索历史媒体')
    if (!(await stillAllowed())) return denied()
    const scope = await explicitMediaScope(deps?.env, stillAllowed)
    if (!scope || !(await stillAllowed())) return denied()
    const searchFn = deps?.searchFn ?? (await loadStorageMediaApi()).searchMediaByQuery
    const provider = resolveOptionalEmbeddingProvider(deps)
    const result = await searchFn(query, {
      topK,
      existingIndexOnly: true,
      candidates: scope.candidates,
      allowPath: path => allowMediaPath(path) && (scope.candidates?.has(path) ?? true),
      stillAllowed,
      mimePrefix,
      provider,
    })
    if (!(await stillAllowed())) return denied()
    const hits = await scope.verify(result.hits.filter(hit => allowMediaPath(hit.filePath)))
    if (!hits || !(await stillAllowed())) return denied()
    return toolOk(formatMediaSearchResult(query, { ...result, hits }))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logErr(`[mcp-memory] media_search failed: ${msg}`)
    return toolError(`media_search 执行失败: ${msg}`)
  }
}
