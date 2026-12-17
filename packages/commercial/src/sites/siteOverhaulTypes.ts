import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type { SitesEdgeClient } from './edgeClient.js'
import { SitesError, type SitesErrorCode, type SiteVisibility } from './types.js'
const _lim = createLimitRegistry(), reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'fail_loud') => (_lim.register({ id, domain: 'commercial.sites_overhaul', tier, unit, rationale, onHit, owner: 'commercial-sites', value }), _lim.resolve(id))

export type SiteOverhaulErrorCode = SitesErrorCode | 'CONSENT_REQUIRED' | 'VISITOR_AI_SCOPE_REQUIRED'

export function createSiteOverhaulError(
  code: SiteOverhaulErrorCode,
  message: string,
  status: number,
  retryable = false,
): SitesError {
  return new SitesError(code as SitesErrorCode, message, status, retryable)
}

export const SITE_MAX_CRON_JOBS_PER_SITE = 20
export const SITE_SSO_CODE_TTL_SEC = 60
export const SITE_VISITOR_TOKEN_TTL_SEC = 24 * 3600
export const SITE_VISITOR_TOKEN_PREFIX = 'ocsv1.'
export const SITE_DB_READONLY_MAX_LIMIT = reg('commercial.sites_overhaul.db_readonly_max_limit', 500, 'rows', 'Maximum row limit permitted on read-only site SQL query endpoint', 'L2_budget', 'paginate')
export const SITE_DB_READONLY_DEFAULT_LIMIT = reg('commercial.sites_overhaul.db_readonly_default_limit', 200, 'rows', 'Default row limit on read-only site SQL query endpoint', 'L2_budget', 'paginate')
export const SITE_LOGS_MAX_LIMIT = reg('commercial.sites_overhaul.logs_max_limit', 200, 'entries', 'Maximum log entries returned per site runtime log query', 'L2_budget', 'paginate')
export const SITE_LOGS_DEFAULT_LIMIT = reg('commercial.sites_overhaul.logs_default_limit', 100, 'entries', 'Default log entries returned per site runtime log query', 'L2_budget', 'paginate')

export type SiteLogsLevelFilter = 'all' | 'error'

export interface SiteRuntimeLogEntry {
  id: string
  ts: string
  stream: 'stdout' | 'stderr' | 'http'
  level: 'info' | 'warn' | 'error'
  method?: string
  path?: string
  status?: number
  durationMs?: number
  message: string
}

export interface SiteReadOnlyDbQueryResult {
  columns: string[]
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated?: boolean
  durationMs: number
}

export interface StoredSiteCronJobRow {
  id: string
  siteId: string
  userId: number
  name: string
  cronExpr: string
  path: string
  enabled: boolean
  lastRunAt: Date | null
  lastStatus: number | null
  lastDurationMs: number | null
  lastError: string | null
  nextRunAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface SiteCronJobDto {
  id: string
  slug: string
  name: string
  cronExpr: string
  path: string
  enabled: boolean
  lastRunAt: string | null
  lastStatus: number | null
  lastDurationMs: number | null
  lastError: string | null
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
}

export interface SiteCronUpsertInput {
  id?: string
  name: string
  cronExpr: string
  path: string
  enabled?: boolean
}

export interface SiteCronRunResult {
  status: number
  durationMs: number
  bodyPreview: string
}

export type SiteReferralEventType = 'click' | 'signup' | 'active'

export interface SiteAttributionSlotStats {
  slot: string
  clicks: number
  signups: number
  activeUsers?: number
}

export interface SiteAttributionSummary {
  clicks: number
  signups: number
  activeUsers: number
  bySlot: SiteAttributionSlotStats[]
}

export interface SiteReferralTrackInput {
  slug: string
  slot?: string
  eventType?: SiteReferralEventType
  visitorKey?: string | null
  referredUserId?: number | null
}

export interface SitePublicLookup {
  id: string
  slug: string
  userId: number
  title: string
  visibility: SiteVisibility
  customDomain: string | null
  customDomainVerified: boolean
  allowIndexing: boolean
}

export type SiteSsoScope = 'profile' | 'ai'

export interface SiteSsoUserInfo {
  sub: string
  displayName: string
}

export interface SiteSsoTokenResponse {
  token: string
  expiresAt: string
  user: SiteSsoUserInfo
  scopes: SiteSsoScope[]
}

export interface StoredSiteSsoCodeRow {
  siteId: string
  userId: number
  redirectOrigin: string
  codeChallenge: string | null
  scopes?: SiteSsoScope[]
}

export interface SiteOriginValidationOpts {
  allowLoopbackRedirect?: boolean
}

export interface SiteVisitorTokenClaims {
  siteId: string
  slug: string
  userId: number
  sub: string
  displayName: string
  scopes: SiteSsoScope[]
  expSec: number
}

export interface SiteVisitorAiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type SiteVisitorAiReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type SiteVisitorAiThinking =
  | { type: 'disabled' }
  | { type: 'adaptive' }
  | { type: 'enabled'; budget_tokens?: number }

export const SITE_VISITOR_MAX_TOKENS_CEILING = 1_048_576

export interface SiteVisitorAiRequest {
  slug: string
  siteId: string
  visitorUserId: number
  visitorSub: string
  model?: string
  messages: SiteVisitorAiMessage[]
  stream?: boolean
  maxTokens?: number
  temperature?: number
  thinking?: SiteVisitorAiThinking
  reasoningEffort?: SiteVisitorAiReasoningEffort
}

export type SiteVisitorAiResult =
  | { kind: 'json'; status?: number; body: Record<string, unknown> }
  | { kind: 'sse'; status?: number; stream: AsyncIterable<string | Uint8Array> }

export interface SiteVisitorAiPort {
  invokeChat(req: SiteVisitorAiRequest, signal?: AbortSignal): Promise<SiteVisitorAiResult>
}

export interface SiteProbeApiResult {
  ok: boolean
  sandboxOk: boolean
  apiStatus?: number
  message: string
}

export interface EdgeHealthzProbeResult {
  ok: boolean
  sandboxOk: boolean
  bwrapVersion?: string | null
  sqliteOk?: boolean
  probeCachedAt?: string
  error?: string
}

export interface SitesEdgeClientExtended extends SitesEdgeClient {
  probeHealthz?(opts?: { probe?: boolean }): Promise<EdgeHealthzProbeResult>
}

const READONLY_ALLOWED_LEAD_RE = /^(?:SELECT|WITH|EXPLAIN)\b/i
const READONLY_FORBIDDEN_KW_RE =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|LOAD_EXTENSION)\b/i
const MAX_READONLY_SQL_BYTES = reg('commercial.sites_overhaul.max_readonly_sql_bytes', 8 * 1024, 'bytes', 'Cap read-only SQL query string length before validation', 'L0_physical')

function skipQuotedSqlLiteral(sql: string, start: number, quote: string): number {
  let i = start + 1
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2
        continue
      }
      return i + 1
    }
    i += 1
  }
  return i
}

function stripSqlCommentsAndStrings(sql: string): { stripped: string; hasExtraStatement: boolean } {
  let out = ''
  let i = 0
  let seenSemi = false
  let hasExtraStatement = false
  const len = sql.length

  while (i < len) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl + 1
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      if (end === -1) throw new SitesError('INVALID_INPUT', 'SQL 存在未闭合的块注释', 400)
      i = end + 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedSqlLiteral(sql, i, ch)
      if (seenSemi) hasExtraStatement = true
      out += ' _ '
      continue
    }
    if (ch === ';') {
      if (seenSemi) hasExtraStatement = true
      seenSemi = true
      i += 1
      continue
    }
    if (seenSemi && !/\s/.test(ch)) hasExtraStatement = true
    out += ch
    i += 1
  }
  return { stripped: out.trim(), hasExtraStatement }
}

export function assertReadOnlySiteSql(rawSql: unknown): string {
  if (typeof rawSql !== 'string') {
    throw new SitesError('INVALID_INPUT', 'sql 必须是字符串', 400)
  }
  const trimmed = rawSql.trim()
  if (!trimmed) {
    throw new SitesError('INVALID_INPUT', 'SQL 语句不能为空', 400)
  }
  if (trimmed.includes('\u0000') || Buffer.byteLength(trimmed, 'utf8') > MAX_READONLY_SQL_BYTES) {
    throw new SitesError('INVALID_INPUT', 'SQL 语句包含非法字符或超过 8 KiB 上限', 400)
  }
  const { stripped, hasExtraStatement } = stripSqlCommentsAndStrings(trimmed)
  if (!stripped) {
    throw new SitesError('INVALID_INPUT', 'SQL 语句不能为空', 400)
  }
  if (hasExtraStatement) {
    throw new SitesError('INVALID_INPUT', '只读查询仅允许单条 SQL 语句，禁止分号拼接多语句', 400)
  }
  if (!READONLY_ALLOWED_LEAD_RE.test(stripped)) {
    throw new SitesError(
      'INVALID_INPUT',
      '浏览器数据库控制台仅支持只读 SELECT / WITH / EXPLAIN 查询',
      400,
    )
  }
  if (READONLY_FORBIDDEN_KW_RE.test(stripped)) {
    throw new SitesError(
      'INVALID_INPUT',
      '只读查询禁止包含写入、DDL、PRAGMA 或事务控制语句',
      400,
    )
  }
  return trimmed.replace(/;\s*$/, '')
}

function hasNewlineOrNul(s: string): boolean {
  return s.includes('\r') || s.includes('\n') || s.includes('\0')
}

export function normalizeSiteSourceDir(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') {
    throw new SitesError('INVALID_INPUT', 'sourceDir 必须是字符串或 null', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > 512 || hasNewlineOrNul(trimmed)) {
    throw new SitesError('INVALID_INPUT', 'sourceDir 路径不合法或超过长度上限', 400)
  }
  return trimmed
}

export function normalizeCronJobName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SitesError('INVALID_INPUT', '定时任务名称必须是字符串', 400)
  }
  const trimmed = raw.trim().slice(0, 80)
  if (!trimmed || hasNewlineOrNul(trimmed)) {
    throw new SitesError('INVALID_INPUT', '定时任务名称不能为空', 400)
  }
  return trimmed
}

const CRON_PATH_RE = /^\/api\/[A-Za-z0-9._~:/?@!$&'()*+,;=-]{1,240}$/

export function validateCronPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SitesError('INVALID_INPUT', '定时任务触发路径必须是字符串', 400)
  }
  const trimmed = raw.trim()
  if (!CRON_PATH_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('#')) {
    throw new SitesError(
      'INVALID_INPUT',
      '定时任务触发路径必须以 /api/ 开头，例如 /api/__cron/refresh',
      400,
    )
  }
  return trimmed
}

interface ParsedCronField {
  values: ReadonlySet<number>
  wildcard: boolean
}

function parseCronRangeBounds(
  rangePart: string,
  hasStep: boolean,
  min: number,
  max: number,
  part: string,
): { start: number; end: number } {
  if (rangePart === '*') return { start: min, end: max }
  const dash = rangePart.indexOf('-')
  if (dash === -1) {
    if (!/^\d+$/.test(rangePart)) throw new SitesError('INVALID_INPUT', `无效的 Cron 数值: ${part}`, 400)
    const start = Number(rangePart)
    return { start, end: hasStep ? max : start }
  }
  const lo = rangePart.slice(0, dash)
  const hi = rangePart.slice(dash + 1)
  if (!/^\d+$/.test(lo) || !/^\d+$/.test(hi)) {
    throw new SitesError('INVALID_INPUT', `无效的 Cron 范围: ${part}`, 400)
  }
  return { start: Number(lo), end: Number(hi) }
}

function parseCronFieldAtom(
  part: string,
  min: number,
  max: number,
  isDow: boolean,
  out: Set<number>,
): void {
  const pieces = part.split('/')
  const [rangePart, stepStr] = pieces
  if (!rangePart || pieces.length > 2) {
    throw new SitesError('INVALID_INPUT', `无效的 Cron 片段: ${part}`, 400)
  }
  let step = 1
  if (stepStr !== undefined) {
    if (!/^[1-9]\d*$/.test(stepStr)) throw new SitesError('INVALID_INPUT', `无效的 Cron 步长: ${part}`, 400)
    step = Number(stepStr)
  }
  const { start, end } = parseCronRangeBounds(rangePart, stepStr !== undefined, min, max, part)
  const upperBound = isDow ? 7 : max
  if (start < min || end > upperBound || start > end) {
    throw new SitesError('INVALID_INPUT', `Cron 数值超出允许范围: ${part}`, 400)
  }
  for (let v = start; v <= end; v += step) {
    out.add(isDow && v === 7 ? 0 : v)
  }
}

function parseCronField(raw: string, min: number, max: number, isDow = false): ParsedCronField {
  const values = new Set<number>()
  for (const part of raw.split(',')) {
    parseCronFieldAtom(part.trim(), min, max, isDow, values)
  }
  if (values.size === 0) {
    throw new SitesError('INVALID_INPUT', `Cron 字段未匹配任何时间值: ${raw}`, 400)
  }
  return { values, wildcard: raw === '*' }
}

export interface ParsedCronSchedule {
  normalized: string
  minute: ParsedCronField
  hour: ParsedCronField
  dayOfMonth: ParsedCronField
  month: ParsedCronField
  dayOfWeek: ParsedCronField
}

export function parseCronExpression(raw: unknown): ParsedCronSchedule {
  if (typeof raw !== 'string') {
    throw new SitesError('INVALID_INPUT', 'cronExpr 必须是字符串', 400)
  }
  const parts = raw.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new SitesError(
      'INVALID_INPUT',
      'cronExpr 必须是标准 5 段表达式（分 时 日 月 周），例如 "*/15 * * * *"',
      400,
    )
  }
  return {
    normalized: parts.join(' '),
    minute: parseCronField(parts[0]!, 0, 59),
    hour: parseCronField(parts[1]!, 0, 23),
    dayOfMonth: parseCronField(parts[2]!, 1, 31),
    month: parseCronField(parts[3]!, 1, 12),
    dayOfWeek: parseCronField(parts[4]!, 0, 6, true),
  }
}

function matchesCronDay(sched: ParsedCronSchedule, dom: number, dow: number): boolean {
  const domMatch = sched.dayOfMonth.values.has(dom)
  const dowMatch = sched.dayOfWeek.values.has(dow)
  if (!sched.dayOfMonth.wildcard && !sched.dayOfWeek.wildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

export function computeNextCronRunAt(expr: string, fromDate = new Date()): Date {
  const sched = parseCronExpression(expr)
  const cursor = new Date(fromDate.getTime())
  cursor.setUTCSeconds(0, 0)
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)

  const maxDateMs = cursor.getTime() + 366 * 86_400_000
  while (cursor.getTime() <= maxDateMs) {
    const month = cursor.getUTCMonth() + 1
    if (!sched.month.values.has(month)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1)
      cursor.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!matchesCronDay(sched, cursor.getUTCDate(), cursor.getUTCDay())) {
      cursor.setUTCDate(cursor.getUTCDate() + 1)
      cursor.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!sched.hour.values.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0)
      continue
    }
    if (!sched.minute.values.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0)
      continue
    }
    return cursor
  }
  throw new SitesError('INVALID_INPUT', 'cronExpr 在未来一年内没有可执行时间点', 400)
}

export function toSiteCronJobDto(row: StoredSiteCronJobRow, slug: string): SiteCronJobDto {
  return {
    id: row.id,
    slug,
    name: row.name,
    cronExpr: row.cronExpr,
    path: row.path,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    lastStatus: row.lastStatus,
    lastDurationMs: row.lastDurationMs,
    lastError: row.lastError,
    nextRunAt: row.nextRunAt ? row.nextRunAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

const LOCAL_DEV_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/
const SSO_STATE_RE = /^[A-Za-z0-9._~-]{8,256}$/
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/

export function validateSiteSsoState(raw: unknown): string {
  if (typeof raw !== 'string' || !SSO_STATE_RE.test(raw)) {
    throw new SitesError('INVALID_INPUT', '缺少或非法 state 参数（需 8–256 位安全字符）', 400)
  }
  return raw
}

export function parseSiteSsoScopes(raw: unknown): SiteSsoScope[] {
  if (raw === undefined || raw === null) return ['profile']
  const tokens: string[] = []
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return ['profile']
    tokens.push(...trimmed.split(/[\s,]+/).filter(Boolean))
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw new SitesError('INVALID_INPUT', 'scope 参数仅支持 profile / ai', 400)
      }
      tokens.push(...item.trim().split(/[\s,]+/).filter(Boolean))
    }
    if (tokens.length === 0) return ['profile']
  } else {
    throw new SitesError('INVALID_INPUT', 'scope 参数格式不合法', 400)
  }
  let hasAi = false
  for (const tok of tokens) {
    if (tok !== 'profile' && tok !== 'ai') {
      throw new SitesError('INVALID_INPUT', `不支持的授权 scope: ${tok}（仅支持 profile / ai）`, 400)
    }
    if (tok === 'ai') hasAi = true
  }
  return hasAi ? ['profile', 'ai'] : ['profile']
}

export function normalizeStoredSsoScopes(raw: unknown): SiteSsoScope[] {
  if (!Array.isArray(raw)) return ['profile']
  let hasAi = false
  for (const item of raw) {
    if (item === 'ai') hasAi = true
    else if (item !== 'profile') return ['profile']
  }
  return hasAi ? ['profile', 'ai'] : ['profile']
}

export function validateSiteSsoPkceChallenge(rawChallenge: unknown, rawMethod?: unknown): string {
  if (typeof rawChallenge !== 'string' || !PKCE_CHALLENGE_RE.test(rawChallenge.trim())) {
    throw new SitesError('INVALID_INPUT', '缺少或非法 code_challenge（必须为 43–128 位 S256 Base64URL 字符串）', 400)
  }
  if (rawMethod !== 'S256') {
    throw new SitesError('INVALID_INPUT', 'code_challenge_method 必须为 S256', 400)
  }
  return rawChallenge.trim()
}

export function validateSiteSsoPkceVerifier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return PKCE_VERIFIER_RE.test(trimmed) ? trimmed : null
}

export function isLocalDevOrigin(origin: string): boolean {
  const m = LOCAL_DEV_ORIGIN_RE.exec(origin)
  if (!m) return false
  const port = Number(m[1])
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535
}

export function isAllowedSiteOrigin(
  rawOrigin: string,
  site: { slug: string; customDomain: string | null; customDomainVerified: boolean },
  baseDomain: string,
  opts?: SiteOriginValidationOpts,
): boolean {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(rawOrigin.trim())
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  const origin = parsed.origin.toLowerCase()
  const base = baseDomain.trim().toLowerCase()
  if (origin === `https://${site.slug.toLowerCase()}.${base}`) return true
  if (site.customDomainVerified && site.customDomain) {
    if (origin === `https://${site.customDomain.toLowerCase()}`) return true
  }
  return opts?.allowLoopbackRedirect === true ? isLocalDevOrigin(origin) : false
}

export function validateSiteSsoRedirectUri(
  rawUri: unknown,
  site: { slug: string; customDomain: string | null; customDomainVerified: boolean },
  baseDomain: string,
  opts?: SiteOriginValidationOpts,
): URL {
  if (typeof rawUri !== 'string' || !rawUri.trim() || rawUri.length > 2048) {
    throw new SitesError('INVALID_INPUT', 'redirect_uri 缺失或长度超限', 400)
  }
  let parsed: URL
  try {
    parsed = new URL(rawUri.trim())
  } catch {
    throw new SitesError('INVALID_INPUT', 'redirect_uri 不是合法 URL', 400)
  }
  if (parsed.username || parsed.password) {
    throw new SitesError('INVALID_INPUT', 'redirect_uri 不允许包含认证凭据', 400)
  }
  if (!isAllowedSiteOrigin(parsed.origin, site, baseDomain, opts)) {
    throw new SitesError(
      'FORBIDDEN',
      'redirect_uri 必须属于该站点合法域名或已验证自定义域名',
      403,
    )
  }
  return parsed
}

export function isPlatformSiteOriginFormat(
  rawOrigin: string,
  baseDomain: string,
  opts?: SiteOriginValidationOpts,
): boolean {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(rawOrigin.trim())
  } catch {
    return false
  }
  const origin = parsed.origin.toLowerCase()
  if (opts?.allowLoopbackRedirect === true && isLocalDevOrigin(origin)) return true
  if (parsed.protocol !== 'https:' || parsed.port !== '') return false
  const suffix = `.${baseDomain.trim().toLowerCase()}`
  if (!parsed.hostname.endsWith(suffix)) return false
  const sub = parsed.hostname.slice(0, -suffix.length)
  return /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/.test(sub)
}

export function normalizeReferralSlot(raw: unknown): string {
  if (typeof raw !== 'string') return 'default'
  const cleaned = raw.trim().slice(0, 64).replace(/[^A-Za-z0-9._:-]/g, '_')
  return cleaned || 'default'
}

export function parseReferralEventType(raw: unknown): SiteReferralEventType {
  if (raw === undefined || raw === null || raw === '') return 'click'
  if (raw === 'click' || raw === 'signup' || raw === 'active') return raw
  throw new SitesError('INVALID_INPUT', 'eventType 仅支持 click / signup / active', 400)
}

const MAX_AI_MESSAGES = reg('commercial.sites_overhaul.max_ai_messages', 32, 'messages', 'Cap conversation turns accepted by visitor AI proxy input', 'L2_budget')
const MAX_AI_TOTAL_CHARS = reg('commercial.sites_overhaul.max_ai_total_chars', 32_768, 'chars', 'Cap aggregate prompt character count across visitor AI messages', 'L2_budget')
const MODEL_NAME_RE = /^[A-Za-z0-9._:/-]{1,80}$/

export function parseVisitorAiMessages(raw: unknown): SiteVisitorAiMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AI_MESSAGES) {
    throw new SitesError('INVALID_INPUT', `messages 必须包含 1–${MAX_AI_MESSAGES} 条对话消息`, 400)
  }
  let totalChars = 0
  const out: SiteVisitorAiMessage[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SitesError('INVALID_INPUT', 'messages 条目必须是对象', 400)
    }
    const obj = item as Record<string, unknown>
    if (obj.role !== 'system' && obj.role !== 'user' && obj.role !== 'assistant') {
      throw new SitesError('INVALID_INPUT', 'message.role 仅支持 system / user / assistant', 400)
    }
    if (typeof obj.content !== 'string' || obj.content.length === 0) {
      throw new SitesError('INVALID_INPUT', 'message.content 必须是非空字符串', 400)
    }
    totalChars += obj.content.length
    if (totalChars > MAX_AI_TOTAL_CHARS) {
      throw new SitesError('INVALID_INPUT', '访客 AI 请求消息总长度超过上限', 400)
    }
    out.push({ role: obj.role, content: obj.content })
  }
  return out
}

const VALID_REASONING_EFFORTS = new Set<SiteVisitorAiReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max'])

function parseVisitorAiThinking(raw: unknown): SiteVisitorAiThinking | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SitesError('INVALID_INPUT', 'thinking 必须是对象', 400)
  }
  const obj = raw as Record<string, unknown>
  if (obj.type === 'disabled') return { type: 'disabled' }
  if (obj.type === 'adaptive') return { type: 'adaptive' }
  if (obj.type === 'enabled') {
    if (obj.budget_tokens === undefined || obj.budget_tokens === null) {
      return { type: 'enabled' }
    }
    if (typeof obj.budget_tokens !== 'number' || !Number.isFinite(obj.budget_tokens) || obj.budget_tokens < 1) {
      throw new SitesError('INVALID_INPUT', 'thinking.budget_tokens 必须是正数', 400)
    }
    return {
      type: 'enabled',
      budget_tokens: Math.max(1, Math.min(SITE_VISITOR_MAX_TOKENS_CEILING, Math.trunc(obj.budget_tokens))),
    }
  }
  throw new SitesError('INVALID_INPUT', 'thinking.type 仅支持 disabled / adaptive / enabled', 400)
}

function parseVisitorAiModel(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !MODEL_NAME_RE.test(raw.trim())) {
    throw new SitesError('INVALID_INPUT', 'model 格式不合法', 400)
  }
  return raw.trim()
}

function parseVisitorAiMaxTokens(body: Record<string, unknown>): number | undefined {
  const rawMax = body.maxTokens ?? body.max_tokens ?? body.max_completion_tokens
  if (rawMax === undefined || rawMax === null) return undefined
  if (typeof rawMax !== 'number' || !Number.isFinite(rawMax)) {
    throw new SitesError('INVALID_INPUT', 'max_tokens 必须是数字', 400)
  }
  return Math.max(1, Math.min(SITE_VISITOR_MAX_TOKENS_CEILING, Math.trunc(rawMax)))
}

function parseVisitorAiTemperature(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new SitesError('INVALID_INPUT', 'temperature 必须是数字', 400)
  }
  return Math.max(0, Math.min(2, raw))
}

function parseVisitorAiReasoningEffort(body: Record<string, unknown>): SiteVisitorAiReasoningEffort | undefined {
  const rawEffort = body.reasoningEffort ?? body.reasoning_effort
  if (rawEffort === undefined || rawEffort === null || rawEffort === '') return undefined
  if (typeof rawEffort !== 'string' || !VALID_REASONING_EFFORTS.has(rawEffort.trim() as SiteVisitorAiReasoningEffort)) {
    throw new SitesError('INVALID_INPUT', 'reasoning_effort 仅支持 low / medium / high / xhigh / max', 400)
  }
  return rawEffort.trim() as SiteVisitorAiReasoningEffort
}

export function parseVisitorAiParams(body: Record<string, unknown>): {
  messages: SiteVisitorAiMessage[]
  model?: string
  maxTokens?: number
  temperature?: number
  thinking?: SiteVisitorAiThinking
  reasoningEffort?: SiteVisitorAiReasoningEffort
  stream: boolean
} {
  return {
    messages: parseVisitorAiMessages(body.messages),
    model: parseVisitorAiModel(body.model),
    maxTokens: parseVisitorAiMaxTokens(body),
    temperature: parseVisitorAiTemperature(body.temperature),
    thinking: parseVisitorAiThinking(body.thinking),
    reasoningEffort: parseVisitorAiReasoningEffort(body),
    stream: body.stream === true,
  }
}
