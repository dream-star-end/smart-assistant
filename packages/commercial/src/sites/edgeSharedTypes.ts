import { extname } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  type EdgeMetaEnvelope,
  type SiteAnalyticsPoint,
  type SiteAnalyticsResponse,
  type SiteDbQueryResponse,
  SitesError,
  validateSiteSlug,
} from './types.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.sites_edge_shared', tier, unit, rationale, onHit, owner: 'commercial-sites', value }); return _lim.resolve(id) }

export const SANDBOX_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
export const SANDBOX_DEFAULT_API_TIMEOUT_MS = reg('commercial.sites_edge_shared.sandbox_default_api_timeout_ms', 15_000, 'ms', 'Default execution timeout for user-site /api/* worker invocations')
export const SANDBOX_MAX_API_TIMEOUT_MS = reg('commercial.sites_edge_shared.sandbox_max_api_timeout_ms', 60_000, 'ms', 'Maximum configurable timeout for user-site /api/* worker invocations', 'L2_budget')
export const SANDBOX_MIN_API_TIMEOUT_MS = reg('commercial.sites_edge_shared.sandbox_min_api_timeout_ms', 1_000, 'ms', 'Minimum allowed timeout floor for user-site /api/* worker invocations')
export const SANDBOX_DEFAULT_DB_TIMEOUT_MS = reg('commercial.sites_edge_shared.sandbox_default_db_timeout_ms', 5_000, 'ms', 'Default SQL execution timeout inside user-site SQLite sandbox')
/** Single-site SQLite capacity cap: 51,200 pages × 4 KiB default page_size = 200 MiB. */
export const SITE_DB_MAX_PAGE_COUNT = 51_200
/** Effective single-site SQLite byte cap regardless of non-default page_size (200 MiB). */
export const SITE_DB_MAX_DATA_BYTES = SITE_DB_MAX_PAGE_COUNT * 4096
/** Online `.backup()` download cap (headroom above 200 MiB DB for WAL/page overhead). */
export const SITE_DB_MAX_BACKUP_BYTES = 256 * 1024 * 1024
/** Max concurrent large SQLite restore uploads buffered per process (prevents memory exhaustion). */
export const SITE_DB_MAX_CONCURRENT_RESTORES = 2
export const SITE_DB_BACKUP_TIMEOUT_MS = reg('commercial.sites_edge_shared.site_db_backup_timeout_ms', 60_000, 'ms', 'Timeout for online SQLite .backup() export on edge node', 'L2_budget')
/** Standard 16-byte SQLite 3 file header magic (`SQLite format 3\0`). */
export const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
/** Minimum valid SQLite 3 database header length in bytes. */
export const SQLITE_MIN_VALID_BYTES = 100

export interface SiteDbRestoreResult {
  ok: true
  sizeBytes: number
  pageCount: number
  tableCount: number
}

export function resolvePublicSiteOrigin(ctx: {
  isHttps: boolean
  hostHeader: string
  slug: string
  baseDomain: string
}): string {
  const rawHost = ctx.hostHeader.trim().replace(/\.+$/, '')
  const host =
    rawHost && !/[\r\n\s/@\\]/.test(rawHost) ? rawHost : `${ctx.slug}.${ctx.baseDomain}`
  const hostNoPort = host.replace(/:\d+$/, '').toLowerCase()
  const isLoopback =
    hostNoPort === 'localhost' || hostNoPort === '127.0.0.1' || hostNoPort === '[::1]'
  const scheme = ctx.isHttps ? 'https' : isLoopback ? 'http' : 'https'
  try {
    return new URL(`${scheme}://${host}`).origin
  } catch {
    return `${scheme}://${ctx.slug}.${ctx.baseDomain}`
  }
}

export type SiteRuntimeLogStream = 'stdout' | 'stderr' | 'http'
export type SiteRuntimeLogLevel = 'info' | 'warn' | 'error'

export interface SiteRuntimeLogEntry {
  id: string
  ts: string
  stream: SiteRuntimeLogStream
  level: SiteRuntimeLogLevel
  method?: string
  path?: string
  status?: number
  durationMs?: number
  message: string
}

export interface SiteLogsResponse {
  logs: SiteRuntimeLogEntry[]
}

export interface SiteCronInvokeResult {
  status: number
  durationMs: number
  bodyPreview: string
}

export interface EdgeHealthzResponse {
  ok: boolean
  baseDomain?: string
  sandboxOk: boolean
  bwrapVersion: string | null
  sqliteOk: boolean
  probeCachedAt?: string
  error?: string
}

export interface EdgeAnalyticsTopPath {
  path: string
  count: number
}

export interface EdgeAnalyticsTopReferer {
  referer: string
  count: number
}

export interface EdgeAnalyticsEventStat {
  name: string
  slot?: string
  count: number
}

export interface EnhancedSiteAnalyticsPoint extends SiteAnalyticsPoint {
  botRequests?: number
  apiErrors?: number
}

export interface EnhancedSiteAnalyticsResponse extends SiteAnalyticsResponse {
  totals: SiteAnalyticsResponse['totals'] & {
    botRequests?: number
    apiErrors?: number
    eventCount?: number
  }
  series: EnhancedSiteAnalyticsPoint[]
  topPaths?: EdgeAnalyticsTopPath[]
  topReferers?: EdgeAnalyticsTopReferer[]
  events?: EdgeAnalyticsEventStat[]
}

export interface EnhancedSiteDbQueryResponse extends SiteDbQueryResponse {
  rowCount: number
  durationMs: number
}

export type EdgeMetaEnvelopeExt = EdgeMetaEnvelope & {
  allowIndexing?: boolean
}

export interface EdgeSseStartInfo {
  status: number
  headers: Record<string, string>
  setCookies: string[]
}

export interface EdgeSseStreamCallbacks {
  onStart(info: EdgeSseStartInfo): void
  onChunk(data: Buffer): void
  onEnd(): void
}

export type EdgeSandboxLogSink = (entry: {
  stream: 'stdout' | 'stderr'
  level: SiteRuntimeLogLevel
  message: string
}) => void

export function stripSqlCommentsAndLiterals(sql: string): string {
  let stripped = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      i += 2
      while (i < sql.length && sql[i] !== '\n') i += 1
      stripped += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < sql.length - 1 && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      i += 2
      stripped += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i += 1
      while (i < sql.length) {
        if (sql[i] === q) {
          if (sql[i + 1] === q) {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      stripped += ' '
      continue
    }
    stripped += ch
    i += 1
  }
  return stripped
}

export const ALLOWED_PRAGMAS: ReadonlySet<string> = new Set([
  'user_version',
  'index_list',
  'index_info',
  'foreign_key_list',
  'table_xinfo',
  'synchronous',
  'integrity_check',
  'table_info',
  'foreign_keys',
  'journal_mode',
  'busy_timeout',
  'page_count',
  'query_only',
])

// Match only inspection forms after stripping literals/comments, never setters.
export const READONLY_PRAGMA_RE =
  /^PRAGMA\s+(?:main\s*\.\s*)?(?:user_version|synchronous|integrity_check|(?:index_list|index_info|foreign_key_list|table_xinfo|table_info)\s*\(\s*(?:\w+\s*)?\))$/i

// Always match the keyword, even if the name was quoted/stripped or the schema
// was invalid. Missing capture means reject, not skip. Group 2 is the next delimiter.
export const PRAGMA_TOKEN_RE =
  /\bPRAGMA\b(?:\s+(?:main\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)(?=\s*([=(;]|$)))?/gi

export const READONLY_FORBIDDEN_KW_RE =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO|DROP|ALTER|CREATE|VACUUM|REINDEX|ANALYZE|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH|LOAD_EXTENSION)\b/i

export function assertSafeSiteSql(sql: string): void {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new SitesError('INVALID_INPUT', 'SQL 语句不能为空', 400)
  }
  if (sql.length > 64 * 1024) {
    throw new SitesError('INVALID_INPUT', '单次 SQL 长度超过 64 KiB 上限', 400)
  }
  const stripped = stripSqlCommentsAndLiterals(sql)
  if (
    /\b(?:ATTACH|DETACH|LOAD_EXTENSION)\b/i.test(stripped) ||
    /\bVACUUM\b[\s\S]*\bINTO\b/i.test(stripped)
  ) {
    throw new SitesError(
      'INVALID_INPUT',
      '站点 SQL 禁止使用 ATTACH / DETACH / LOAD_EXTENSION / VACUUM INTO',
      400,
    )
  }
  for (const [, rawName, delimiter] of stripped.matchAll(PRAGMA_TOKEN_RE)) {
    const name = rawName?.toLowerCase()
    if (!name || !ALLOWED_PRAGMAS.has(name)) {
      throw new SitesError('INVALID_INPUT', '站点 SQL 禁止执行未授权的 PRAGMA', 400)
    }
    if ((name === 'synchronous' || name === 'user_version') && (delimiter === '=' || delimiter === '(')) {
      throw new SitesError('INVALID_INPUT', '站点 SQL 仅允许读取 synchronous 和 user_version', 400)
    }
  }
}

export function assertReadOnlySiteSql(sql: string): void {
  assertSafeSiteSql(sql)
  const stripped = stripSqlCommentsAndLiterals(sql).trim()
  const withoutTrailingSemi = stripped.replace(/;\s*$/, '').trim()
  if (!withoutTrailingSemi) {
    throw new SitesError('INVALID_INPUT', 'SQL 语句不能为空', 400)
  }
  if (withoutTrailingSemi.includes(';')) {
    throw new SitesError('INVALID_INPUT', '只读查询仅允许执行单条 SQL 语句', 400)
  }
  if (READONLY_PRAGMA_RE.test(withoutTrailingSemi)) return
  if (!/^(?:SELECT|WITH|EXPLAIN)\b/i.test(withoutTrailingSemi)) {
    throw new SitesError(
      'INVALID_INPUT',
      '只读查询仅允许 SELECT / WITH / EXPLAIN 或只读 PRAGMA 查询',
      400,
    )
  }
  if (READONLY_FORBIDDEN_KW_RE.test(withoutTrailingSemi)) {
    throw new SitesError(
      'INVALID_INPUT',
      '只读查询禁止包含写入、DDL、事务或 PRAGMA 语句',
      400,
    )
  }
}

export function clampSiteApiTimeoutMs(rawMs: number): number {
  if (!Number.isFinite(rawMs)) return SANDBOX_DEFAULT_API_TIMEOUT_MS
  return Math.max(SANDBOX_MIN_API_TIMEOUT_MS, Math.min(SANDBOX_MAX_API_TIMEOUT_MS, Math.trunc(rawMs)))
}

export function resolveRouteDefaultTimeoutMs(pathname: string, requestedTimeoutMs?: number): number {
  if (typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)) {
    return clampSiteApiTimeoutMs(requestedTimeoutMs)
  }
  if (
    pathname === '/api/ai' ||
    pathname.startsWith('/api/ai/') ||
    pathname === '/api/__cron' ||
    pathname.startsWith('/api/__cron/')
  ) {
    return SANDBOX_MAX_API_TIMEOUT_MS
  }
  return SANDBOX_DEFAULT_API_TIMEOUT_MS
}

export function isInternalCronApiPath(rawPathname: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    // A malformed escape is client input, not a server error. Still check the literal path.
    decoded = rawPathname
  }
  const normalized = decoded.replace(/\/+/g, '/').toLowerCase()
  return normalized === '/api/__cron' || normalized.startsWith('/api/__cron/')
}

const RESERVED_COOKIE_PREFIXES = [
  'oc_site_auth',
  '__oc_site_preview',
  '__host-oc',
  'oc_session',
]

const VALID_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function isReservedPlatformCookieName(cookieName: string): boolean {
  const lower = cookieName.trim().toLowerCase()
  if (!lower) return true
  return RESERVED_COOKIE_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

export function stripPlatformCookies(rawCookieHeader: string): string {
  const kept: string[] = []
  for (const part of rawCookieHeader.split(';')) {
    const eq = part.indexOf('=')
    const name = (eq >= 0 ? part.slice(0, eq) : part).trim()
    if (!name || isReservedPlatformCookieName(name)) {
      continue
    }
    kept.push(part.trim())
  }
  return kept.join('; ')
}

interface CookieAttrState {
  keptAttrs: string[]
  hasPath: boolean
  hasSameSite: boolean
  sameSiteNone: boolean
  hasSecure: boolean
}

function normalizeSameSiteValue(attrVal: string): 'Lax' | 'Strict' | 'None' | null {
  const lowerVal = attrVal.toLowerCase()
  if (lowerVal === 'lax') return 'Lax'
  if (lowerVal === 'strict') return 'Strict'
  if (lowerVal === 'none') return 'None'
  return null
}

function appendSanitizedCookieAttr(seg: string, state: CookieAttrState): void {
  const attrEq = seg.indexOf('=')
  const attrName = (attrEq >= 0 ? seg.slice(0, attrEq) : seg).trim().toLowerCase()
  const attrVal = attrEq >= 0 ? seg.slice(attrEq + 1).trim() : ''
  if (!attrName || attrName === 'domain') return
  if (attrName === 'path') {
    state.hasPath = true
    state.keptAttrs.push(attrVal.startsWith('/') ? `Path=${attrVal}` : 'Path=/')
    return
  }
  if (attrName === 'samesite') {
    const normalized = normalizeSameSiteValue(attrVal)
    if (normalized) {
      state.hasSameSite = true
      state.sameSiteNone = normalized === 'None'
      state.keptAttrs.push(`SameSite=${normalized}`)
    }
    return
  }
  if (attrName === 'secure') {
    state.hasSecure = true
    state.keptAttrs.push('Secure')
    return
  }
  state.keptAttrs.push(seg)
}

export function sanitizeSiteSetCookie(raw: string, isHttps: boolean): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\r\n\0]/.test(raw)) {
    return null
  }
  const parts = raw
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
  const first = parts[0]
  if (!first) return null
  const eq = first.indexOf('=')
  if (eq <= 0) return null
  const name = first.slice(0, eq).trim()
  if (!VALID_COOKIE_NAME_RE.test(name) || isReservedPlatformCookieName(name)) {
    return null
  }
  const state: CookieAttrState = {
    keptAttrs: [first],
    hasPath: false,
    hasSameSite: false,
    sameSiteNone: false,
    hasSecure: false,
  }
  for (let i = 1; i < parts.length; i += 1) {
    appendSanitizedCookieAttr(parts[i]!, state)
  }
  if (!state.hasPath) state.keptAttrs.push('Path=/')
  if (!state.hasSameSite) state.keptAttrs.push('SameSite=Lax')
  if (state.sameSiteNone && isHttps && !state.hasSecure) state.keptAttrs.push('Secure')
  return state.keptAttrs.join('; ')
}

export function sanitizeSiteSetCookies(rawList: ReadonlyArray<string>, isHttps: boolean): string[] {
  const out: string[] = []
  for (const item of rawList) {
    const clean = sanitizeSiteSetCookie(item, isHttps)
    if (clean) out.push(clean)
    if (out.length >= 16) break
  }
  return out
}

export function isSiteIndexingAllowed(meta: {
  visibility: string
  allowIndexing?: boolean
}): boolean {
  return meta.visibility === 'public' && meta.allowIndexing !== false
}

export function buildRobotsTxtContent(allowIndexing: boolean): string {
  return allowIndexing ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n'
}

export function extractAllowIndexingFromHeader(
  rawMetaHeader: string | string[] | undefined,
): boolean | undefined {
  const raw = typeof rawMetaHeader === 'string' ? rawMetaHeader : Array.isArray(rawMetaHeader) ? rawMetaHeader[0] : ''
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>
    return typeof parsed.allowIndexing === 'boolean' ? parsed.allowIndexing : undefined
  } catch {
    return undefined
  }
}

export const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
}

export function mimeTypeOf(filePath: string): string | undefined {
  return MIME_TYPES[extname(filePath).toLowerCase()]
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderUnlockHtml(args: {
  title: string
  redirectPath: string
  errorMsg?: string
}): string {
  const safeTitle = escapeHtml(args.title)
  const safeRedirect = escapeHtml(args.redirectPath)
  const safeErr = args.errorMsg ? `<p class="err">${escapeHtml(args.errorMsg)}</p>` : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle} — 访问验证</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; min-height: 100vh; display: grid; place-items: center; background: #0d100e; color: #f1f5f2; }
  .card { width: min(92vw, 380px); padding: 28px; border-radius: 16px; background: #161b18; border: 1px solid #28312b; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p.hint { margin: 0 0 18px; font-size: 14px; color: #9aa79f; line-height: 1.5; }
  p.err { margin: 0 0 14px; padding: 10px 12px; border-radius: 10px; background: rgba(239,68,68,.15); color: #fca5a5; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 10px; border: 1px solid #334038; background: #0f1311; color: inherit; font-size: 15px; margin-bottom: 14px; outline: none; }
  input:focus { border-color: #34d399; }
  button { width: 100%; padding: 11px 16px; border: 0; border-radius: 10px; background: #10b981; color: #052e1e; font-weight: 600; font-size: 15px; cursor: pointer; }
  button:hover { background: #34d399; }
</style>
</head>
<body>
  <form class="card" method="post" action="/__oc_site_unlock">
    <h1>${safeTitle}</h1>
    <p class="hint">该站点受口令保护，请输入访问口令继续。</p>
    ${safeErr}
    <input type="hidden" name="redirect" value="${safeRedirect}">
    <input type="password" name="password" placeholder="输入访问口令" autocomplete="current-password" required autofocus>
    <button type="submit">解锁访问</button>
  </form>
</body>
</html>`
}

export function renderStatusHtml(title: string, desc: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#0d100e;color:#e5e7eb}main{padding:24px;max-width:440px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#9ca3af;font-size:14px;line-height:1.6}</style>
</head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(desc)}</p></main></body></html>`
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim()
    const v = part.slice(eq + 1).trim()
    if (k) out[k] = v
  }
  return out
}

export function sanitizeRedirectTarget(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/'
  return raw.slice(0, 512)
}

export function extractSubdomainSlug(hostOrDomain: string, baseDomain: string): string | null {
  const host = hostOrDomain.trim().toLowerCase().replace(/:\d+$/, '')
  const suffix = `.${baseDomain.toLowerCase()}`
  if (!host.endsWith(suffix)) return null
  const label = host.slice(0, -suffix.length)
  if (!label || label.includes('.')) return null
  try {
    return validateSiteSlug(label)
  } catch {
    return null
  }
}

export function hasImmutableAssetHint(relPath: string): boolean {
  if (relPath.startsWith('assets/') || relPath.startsWith('_next/static/')) return true
  return /(?:^|[._-])[a-f0-9]{8,}\.[a-z0-9]{1,8}$/i.test(relPath)
}

export function sitePreviewBridgeScript(parentOrigin: string): string {
  return `(()=>{'use strict';const P=${JSON.stringify(parentOrigin)},S='oc-site-preview-v1';let rev=0;
const post=(m)=>{try{parent.postMessage({source:S,...m},P)}catch{}};
const text=(e)=>String((e&&((e.getAttribute&&e.getAttribute('aria-label'))||e.innerText||e.textContent))||'').trim().replace(/\\s+/g,' ').slice(0,160);
const esc=(v)=>globalThis.CSS&&CSS.escape?CSS.escape(v):String(v).replace(/[^a-zA-Z0-9_-]/g,c=>'\\\\'+c);
const selector=(e)=>{if(e.id)return '#'+esc(e.id);const a=['data-testid','data-test','name','aria-label'];for(const k of a){const v=e.getAttribute&&e.getAttribute(k);if(v)return e.tagName.toLowerCase()+'['+k+'="'+String(v).replace(/["\\\\]/g,'\\\\$&')+'"]'}let n=e,p=[];for(let d=0;n&&n.nodeType===1&&d<6;d++,n=n.parentElement){let q=n.tagName.toLowerCase();const par=n.parentElement;if(par){const same=[...par.children].filter(x=>x.tagName===n.tagName);if(same.length>1)q+=':nth-of-type('+(same.indexOf(n)+1)+')'}p.unshift(q)}return p.join(' > ')};
const describe=(e)=>{if(!e||e===document.documentElement||e===document.body)return null;const r=e.getBoundingClientRect();return{selector:selector(e),tag:e.tagName.toLowerCase(),...(e.getAttribute('role')?{role:e.getAttribute('role')}:{}),...(e.getAttribute('aria-label')?{ariaLabel:e.getAttribute('aria-label')}:{}),...(text(e)?{text:text(e)}:{}),bounds:{x:r.x,y:r.y,width:r.width,height:r.height}}};
const navigation=()=>post({type:'preview.navigation',url:location.href,title:document.title,pageRevision:++rev});
for(const k of ['pushState','replaceState']){const f=history[k];history[k]=function(...a){const r=f.apply(this,a);queueMicrotask(navigation);return r}}
addEventListener('popstate',navigation);addEventListener('hashchange',navigation);
let rafScroll=0;const notifyScroll=()=>{if(rafScroll)return;rafScroll=requestAnimationFrame(()=>{rafScroll=0;post({type:'preview.scroll'})})};
addEventListener('scroll',notifyScroll,{passive:true,capture:true});addEventListener('resize',notifyScroll,{passive:true});
addEventListener('message',(e)=>{if(e.origin!==P||e.source!==parent)return;const w=e.data;if(!w||w.source!==S||!w.message||typeof w.message.type!=='string')return;const m=w.message;try{switch(m.type){case'preview.navigate':if(m.action==='back')history.back();else if(m.action==='forward')history.forward();else if(m.action==='reload')location.reload();break;case'preview.select':if(Number.isFinite(m.x)&&Number.isFinite(m.y))post({type:'preview.selection',target:describe(document.elementFromPoint(m.x,m.y))});break;case'preview.hover':if(Number.isFinite(m.x)&&Number.isFinite(m.y))post({type:'preview.hover',target:describe(document.elementFromPoint(m.x,m.y))});else post({type:'preview.hover',target:null});break;case'preview.resolve':if(typeof m.selector==='string'&&m.selector.length<=512){let el=null;try{el=document.querySelector(m.selector)}catch{}post({type:'preview.resolved',selector:m.selector,target:describe(el)})}break;case'preview.wheel':if(Number.isFinite(m.deltaX)&&Number.isFinite(m.deltaY))scrollBy({left:m.deltaX,top:m.deltaY,behavior:'auto'});break;case'preview.text':if(typeof m.text==='string'&&m.text.length<=2000){const el=document.activeElement;if(el&&('value'in el)){const v=String(el.value||''),s=Number.isInteger(el.selectionStart)?el.selectionStart:v.length,t=Number.isInteger(el.selectionEnd)?el.selectionEnd:s;el.value=v.slice(0,s)+m.text+v.slice(t);el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:m.text}))}else if(el&&el.isContentEditable){document.execCommand('insertText',false,m.text)}}break;}}catch{}});
const ready=()=>post({type:'preview.ready',protocolVersion:1,url:location.href,title:document.title,viewport:{width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,isMobile:innerWidth<600}});
if(document.readyState==='loading')addEventListener('DOMContentLoaded',ready,{once:true});else queueMicrotask(ready);
})();`
}

export function injectPreviewBridgeIntoHtml(html: string, bridgeSrc: string): string {
  const tag = `<script src="${escapeHtml(bridgeSrc)}" defer></script>`
  const bodyIdx = html.search(/<\/body\s*>/i)
  if (bodyIdx >= 0) {
    return html.slice(0, bodyIdx) + tag + html.slice(bodyIdx)
  }
  const headIdx = html.search(/<\/head\s*>/i)
  if (headIdx >= 0) {
    return html.slice(0, headIdx) + tag + html.slice(headIdx)
  }
  return `${html}\n${tag}`
}
