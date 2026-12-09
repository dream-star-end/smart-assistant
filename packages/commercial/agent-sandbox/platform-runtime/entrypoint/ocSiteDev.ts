#!/usr/bin/env node
/**
 * ocSiteDev — zero-config single-port local fullstack simulator for *.congjianai.com.
 * Simulates static/SPA serving, /api/* 404 isolation, robots.txt, Set-Cookie filtering,
 * hot-reloaded server/api.{mjs,ts,js}, SQLite (.oc-site-dev/site.db), SSE,
 * /__oc_event, /__oc_realtime/:room, /__oc_site_auth/login, /__oc_site_ai, and /__oc_site_pay.
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { builtinModules, createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const DEFAULT_PORT = 8787
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_TIMEOUT_MS = 8_000
const MAX_TIMEOUT_MS = 60_000
const MIN_TIMEOUT_MS = 1_000
const MAX_API_BODY = 2 * 1024 * 1024
const MAX_EVENT_BODY = 4 * 1024
const MAX_RT_BODY = 16 * 1024
const MAX_RT_CLIENTS = 32
const RT_HEARTBEAT_MS = 20_000
const SAFE_PAY_ORDER_NO_RE = /^[A-Za-z0-9_-]{1,64}$/

const RESERVED_COOKIE_PREFIXES = ['oc_site_auth', '__oc_site_preview', '__host-oc', 'oc_session']
const BUILD_OUTPUT_DIR_NAMES = ['dist', 'build', 'out', 'public', '.next']
const API_CANDIDATES = ['server/api.mjs', 'api/index.mjs', 'server/api.ts', 'api/index.ts', 'server/api.js', 'api/index.js']
const MAX_RT_WRITE_BUFFER = 256 * 1024
const BUILTIN_SET = new Set(builtinModules.map((m) => m.replace(/^node:/, '')))
const IMPORT_SPEC_RE = /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/gm

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.cjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.pdf': 'application/pdf',
}

export interface SiteDevOptions {
  target?: string; port?: number; host?: string; api?: string | null; spaMode?: boolean; allowIndexing?: boolean; quiet?: boolean
}
interface SiteDevDb {
  driver: string
  exec(sql: string): void
  query(sql: string, ...params: unknown[]): unknown[]
  all(sql: string, ...params: unknown[]): unknown[]
  get(sql: string, ...params: unknown[]): unknown
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number | string }
  close(): void
}
interface SseController {
  __ocSse: true; status: number; headers: Record<string, string>
  send(data: unknown, event?: unknown, id?: unknown): void; event(name: string, data: unknown): void; write(raw: unknown): void; comment(text: string): void; close(): void; end(): void
  [Symbol.asyncIterator](): AsyncIterator<string>
}
interface RealtimeClient { res: ServerResponse; hb: ReturnType<typeof setInterval> }
export interface RecordedEvent { name: string; slot?: string; target?: string; ts: string }
interface MockSitePayOrder {
  orderNo: string
  slug: string
  sku: string
  title: string
  amountCents: string
  provider: 'dev_mock'
  status: 'pending' | 'paid' | 'expired' | 'refunded' | 'canceled'
  earningStatus: 'none' | 'frozen'
  buyerSub: string | null
  returnUrl: string | null
  metadata: Record<string, unknown>
  createdAt: string
  paidAt: string | null
  expiresAt: string
}

function parseArgs(argv: readonly string[]): Required<SiteDevOptions> {
  const opts: Required<SiteDevOptions> = { target: '.', port: DEFAULT_PORT, host: DEFAULT_HOST, api: null, spaMode: true, allowIndexing: true, quiet: false }
  const pos: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    if (a === '--help' || a === '-h') {
      console.log('Usage: oc-site dev [dir] [--port 8787] [--host 127.0.0.1] [--api <file>] [--no-spa] [--no-indexing] [--quiet]')
      process.exit(0)
    }
    if (a === '--port' || a === '-p') {
      const p = Number.parseInt(argv[++i] ?? '', 10)
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`Invalid port: ${argv[i]}`)
      opts.port = p
    } else if (a === '--host') opts.host = argv[++i] || (() => { throw new Error('--host requires value') })()
    else if (a === '--api') opts.api = argv[++i] || (() => { throw new Error('--api requires value') })()
    else if (a === '--spa') opts.spaMode = true
    else if (a === '--no-spa') opts.spaMode = false
    else if (a === '--allow-indexing') opts.allowIndexing = true
    else if (a === '--no-indexing') opts.allowIndexing = false
    else if (a === '--quiet') opts.quiet = true
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`)
    else pos.push(a)
  }
  if (pos.length > 0) opts.target = pos[0]!
  return opts
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const buf = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': String(buf.length) }).end(buf)
}

function sendBuffered(res: ServerResponse, status: number, contentType: string, body: Buffer | string, method = 'GET'): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-cache', 'Content-Length': String(buf.length) })
  res.end(method === 'HEAD' ? undefined : buf)
}

async function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      req.destroy()
      throw Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { status: 413 })
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse, maxBytes: number): Promise<Record<string, unknown> | null> {
  const body = await readBodyLimited(req, maxBytes)
  if (!body.length) return {}
  try { return JSON.parse(body.toString('utf8')) as Record<string, unknown> } catch {
    sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON' } })
    return null
  }
}

function parseDotEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(filePath)) return out
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return out
    for (const raw of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const line = raw.trim().replace(/^export\s+/, '')
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
      let val = line.slice(eq + 1).trim()
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1)
      out[key] = val
    }
  } catch { /* ignore malformed env */ }
  return out
}

function loadProjectEnv(targetReal: string, isSingleFile: boolean): Record<string, string> {
  const base = isSingleFile ? dirname(targetReal) : targetReal
  const merged: Record<string, string> = {}
  for (const dir of [dirname(base), base]) {
    if (dir && dir !== '/' && existsSync(dir)) Object.assign(merged, parseDotEnv(join(dir, '.env')), parseDotEnv(join(dir, '.env.local')))
  }
  return merged
}

function findEsbuildBin(): string | null {
  const paths = [
    '/opt/openclaude/node_modules/.bin/esbuild', '/opt/openclaude/openclaude/node_modules/.bin/esbuild',
    '/opt/openclaude/openclaude-v5/node_modules/.bin/esbuild', '/usr/local/bin/esbuild', '/usr/bin/esbuild',
    ...(process.env.PATH ?? '').split(':').filter(Boolean).map((d) => join(d, 'esbuild')),
  ]
  return paths.find((p) => existsSync(p)) ?? null
}

function apiNeedsBundling(entryPath: string, rawCode: string): boolean {
  if (['.ts', '.mts', '.tsx', '.cts'].includes(extname(entryPath).toLowerCase())) return true
  IMPORT_SPEC_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = IMPORT_SPEC_RE.exec(rawCode)) !== null) {
    const spec = (match[1] ?? match[2] ?? '').trim()
    if (!spec || spec.startsWith('node:')) continue
    if (!spec.startsWith('.') && BUILTIN_SET.has(spec.split('/')[0]!)) continue
    return true
  }
  return false
}

function findRegularApiEntries(rootDir: string): string[] {
  let rootReal: string
  try {
    const rootSt = lstatSync(rootDir)
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return []
    rootReal = realpathSync(rootDir)
  } catch { return [] }
  const out: string[] = []
  for (const rel of API_CANDIDATES) {
    const segs = rel.split('/')
    let cur = rootDir
    let ok = true
    for (let i = 0; i < segs.length; i += 1) {
      cur = join(cur, segs[i]!)
      try {
        const st = lstatSync(cur)
        if (st.isSymbolicLink() || (i < segs.length - 1 ? !st.isDirectory() : !st.isFile())) { ok = false; break }
      } catch { ok = false; break }
    }
    if (!ok) continue
    try {
      const entryReal = realpathSync(cur)
      if (entryReal.startsWith(rootReal + sep)) out.push(entryReal)
    } catch { /* ignore */ }
  }
  return out
}

function resolveApiEntry(targetReal: string, isSingleFile: boolean, explicitApi: string | null, allowParent = true): string | null {
  if (explicitApi) {
    const abs = resolve(explicitApi)
    if (!existsSync(abs)) throw new Error(`API entry not found: ${explicitApi}`)
    const st = lstatSync(abs)
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`API entry must be a regular file: ${explicitApi}`)
    return abs
  }
  if (isSingleFile) return null
  const hits = findRegularApiEntries(targetReal)
  if (hits.length > 1) throw new Error(`Conflicting API entries found: ${hits.join(', ')}`)
  if (hits.length === 1) return hits[0]!
  if (allowParent && BUILD_OUTPUT_DIR_NAMES.includes(basename(targetReal))) {
    const parentHits = findRegularApiEntries(dirname(targetReal))
    if (parentHits.length > 1) throw new Error(`Conflicting parent API entries found: ${parentHits.join(', ')}`)
    if (parentHits.length === 1) return parentHits[0]!
  }
  return null
}

interface RawSqliteLike {
  exec(sql: string): void
  prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown; run(...a: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint } }
  close(): void
}

function wrapSqliteDriver(driver: string, rawDb: RawSqliteLike, plainRows: boolean): SiteDevDb {
  const unwrap = (p: unknown[]) => (p.length === 1 && Array.isArray(p[0]) ? p[0] : p) as unknown[]
  const mapRow = (row: unknown) => (plainRows && row && typeof row === 'object' ? { ...(row as Record<string, unknown>) } : row)
  const allFn = (sql: string, ...params: unknown[]) => rawDb.prepare(sql).all(...unwrap(params)).map(mapRow)
  return {
    driver,
    exec: (sql) => rawDb.exec(sql),
    query: allFn,
    all: allFn,
    get: (sql, ...params) => mapRow(rawDb.prepare(sql).get(...unwrap(params))),
    run: (sql, ...params) => {
      const info = rawDb.prepare(sql).run(...unwrap(params))
      return {
        changes: Number(info.changes ?? 0),
        lastInsertRowid: typeof info.lastInsertRowid === 'bigint' ? info.lastInsertRowid.toString() : (info.lastInsertRowid as number),
      }
    },
    close: () => rawDb.close(),
  }
}

async function openSiteDevDb(dbFilePath: string): Promise<SiteDevDb> {
  mkdirSync(dirname(dbFilePath), { recursive: true })
  const req = createRequire(import.meta.url)
  for (const cand of ['better-sqlite3', '/opt/openclaude/node_modules/better-sqlite3', '/opt/openclaude/openclaude/node_modules/better-sqlite3']) {
    try {
      const mod = req(cand) as { default?: new (p: string, o?: object) => RawSqliteLike & { pragma(s: string): void } } | (new (p: string, o?: object) => RawSqliteLike & { pragma(s: string): void })
      const Ctor = (typeof mod === 'function' ? mod : mod.default)!
      const rawDb = new Ctor(dbFilePath, { timeout: 3000 })
      rawDb.pragma('journal_mode = WAL'); rawDb.pragma('foreign_keys = ON'); rawDb.pragma('busy_timeout = 3000')
      return wrapSqliteDriver('better-sqlite3', rawDb, false)
    } catch { /* try next driver */ }
  }
  const nodeSqlite = await import('node:sqlite')
  const rawDb = new nodeSqlite.DatabaseSync(dbFilePath)
  rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;')
  return wrapSqliteDriver('node:sqlite', rawDb as unknown as RawSqliteLike, true)
}

function sanitizeSetCookieValues(rawVal: unknown): string[] {
  const safe: string[] = []
  for (const item of Array.isArray(rawVal) ? rawVal : [rawVal]) {
    if (typeof item !== 'string' || !item.trim()) continue
    const parts = item.split(';').map((s) => s.trim()).filter(Boolean)
    const eq = parts[0]?.indexOf('=') ?? -1
    if (eq <= 0) continue
    const nameLower = parts[0]!.slice(0, eq).trim().toLowerCase()
    if (RESERVED_COOKIE_PREFIXES.some((p) => nameLower.startsWith(p))) continue
    const attrs = parts.slice(1).filter((a) => !a.toLowerCase().startsWith('domain='))
    if (!attrs.some((a) => a.toLowerCase().startsWith('path='))) attrs.push('Path=/')
    if (!attrs.some((a) => a.toLowerCase().startsWith('samesite='))) attrs.push('SameSite=Lax')
    safe.push([parts[0]!, ...attrs].join('; '))
  }
  return safe
}

function sendApiHeaders(res: ServerResponse, headers: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase()
    if (low === 'set-cookie') {
      const safe = sanitizeSetCookieValues(v)
      if (safe.length) res.setHeader('set-cookie', safe)
    } else if (low !== 'content-length' && v !== undefined) res.setHeader(low, String(v))
  }
}

export function formatSseFrame(data: unknown, event?: unknown, id?: unknown): string {
  let ev = event
  let evId = id
  let evRetry: unknown
  let payloadData = data
  if (
    event === undefined && id === undefined && data !== null && typeof data === 'object' &&
    !Array.isArray(data) && !Buffer.isBuffer(data) && !(data instanceof Uint8Array) &&
    typeof (data as Record<string, unknown>).event === 'string' && 'data' in data
  ) {
    const obj = data as { event: string; data: unknown; id?: unknown; retry?: unknown }
    ev = obj.event; evId = obj.id; evRetry = obj.retry; payloadData = obj.data
  } else if (id === undefined && event !== undefined && typeof data === 'string' && typeof event !== 'string') {
    ev = data; payloadData = event
  }
  let frame = ''
  if (evId !== undefined && evId !== null) frame += `id: ${String(evId).replace(/[\r\n]/g, '')}\n`
  if (ev) frame += `event: ${String(ev).replace(/[\r\n]/g, '')}\n`
  if (evRetry !== undefined && evRetry !== null) frame += `retry: ${String(evRetry).replace(/[\r\n]/g, '')}\n`
  const payload = payloadData === undefined ? '' : typeof payloadData === 'string' ? payloadData : JSON.stringify(payloadData)
  for (const line of String(payload).split(/\r?\n/)) frame += `data: ${line}\n`
  return `${frame}\n`
}

export function createSseHandle(
  producerOrHeaders?: ((send: (data: unknown, event?: unknown, id?: unknown) => void, close: () => void) => unknown) | Record<string, string>,
  maybeHeaders?: Record<string, string>,
): SseController {
  const producer = typeof producerOrHeaders === 'function' ? producerOrHeaders : null
  const customHeaders = typeof producerOrHeaders === 'function' ? (maybeHeaders ?? {}) : (producerOrHeaders ?? {})
  const queue: string[] = []
  let closed = false
  let started = false
  let waiter: (() => void) | null = null
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w() } }
  const push = (frame: string) => { if (!closed) { queue.push(frame); wake() } }
  const send = (data: unknown, event?: unknown, id?: unknown) => push(formatSseFrame(data, event, id))
  const close = () => { if (!closed) { closed = true; wake() } }
  return {
    __ocSse: true, status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', ...customHeaders },
    send,
    event: (n, d) => push(formatSseFrame(d, n)),
    write: (raw) => push(typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : `data: ${JSON.stringify(raw)}\n\n`),
    comment: (t) => push(`: ${String(t ?? '').replace(/[\r\n]/g, ' ')}\n\n`),
    close,
    end: close,
    async *[Symbol.asyncIterator]() {
      if (producer && !started) {
        started = true
        void Promise.resolve().then(() => producer(send, close))
          .catch((err) => send({ error: (err as Error)?.message || String(err) }, 'error')).finally(close)
      }
      while (true) {
        if (queue.length > 0) { yield queue.shift()!; continue }
        if (closed) break
        await new Promise<void>((r) => { waiter = r })
      }
    },
  }
}

async function writeStreamingResult(
  res: ServerResponse, status: number, headers: Record<string, unknown>, iterable: AsyncIterable<unknown> | ReadableStream<unknown>,
): Promise<void> {
  res.statusCode = status
  sendApiHeaders(res, headers)
  res.flushHeaders?.()
  const src: AsyncIterable<unknown> = typeof (iterable as ReadableStream<unknown>).getReader === 'function'
    ? (Readable.fromWeb(iterable as never) as AsyncIterable<unknown>)
    : (iterable as AsyncIterable<unknown>)
  for await (const chunk of src) {
    if (res.writableEnded || res.destroyed) break
    res.write(Buffer.isBuffer(chunk) || typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array))
  }
  if (!res.writableEnded) res.end()
}

async function sendWebResponse(res: ServerResponse, webResp: Response, method = 'GET'): Promise<void> {
  const hdrs: Record<string, string> = {}
  webResp.headers?.forEach?.((v, k) => { hdrs[String(k).toLowerCase()] = String(v) })
  if (webResp.body && String(hdrs['content-type'] ?? '').includes('text/event-stream')) {
    await writeStreamingResult(res, webResp.status, hdrs, webResp.body)
    return
  }
  const buf = Buffer.from(await webResp.arrayBuffer())
  res.statusCode = webResp.status
  sendApiHeaders(res, hdrs)
  res.setHeader('content-length', String(buf.length))
  res.end(method === 'HEAD' ? undefined : buf)
}

function createAiHelper(getEnv: () => Record<string, string>) {
  return {
    async chat(opts: { messages?: Array<{ role?: string; content?: string }>; model?: string; stream?: boolean } = {}) {
      const env = getEnv()
      const messages = Array.isArray(opts.messages) ? opts.messages : []
      const lastUser = [...messages].reverse().find((m) => m?.role === 'user')
      const model = typeof opts.model === 'string' && opts.model ? opts.model : 'oc-dev-mock'
      const stream = Boolean(opts.stream)
      const upstreamBase = (env.OC_SITE_DEV_AI_UPSTREAM || env.OPENAI_BASE_URL || '').trim().replace(/\/+$/, '')
      const upstreamKey = (env.OPENAI_API_KEY || '').trim()
      if (upstreamBase && upstreamKey) {
        const url = upstreamBase.endsWith('/chat/completions') ? upstreamBase : `${upstreamBase}/v1/chat/completions`
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${upstreamKey}` },
          body: JSON.stringify({ model, messages, stream }),
        })
        return stream ? resp : await resp.json()
      }
      const reply = `[oc-site dev mock AI] Echo: ${String(lastUser?.content ?? 'Hello from local dev!')}`
      if (stream) {
        return createSseHandle(async (send) => {
          for (const tok of reply.split(/(\s+)/)) {
            if (!tok) continue
            send({ id: 'chatcmpl-dev', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: tok }, finish_reason: null }] })
            await new Promise((r) => setTimeout(r, 10))
          }
          send({ id: 'chatcmpl-dev', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
          send('[DONE]')
        })
      }
      return { id: 'chatcmpl-dev', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }
    },
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatCentsYuan(centsStr: string): string {
  const n = BigInt(centsStr)
  const yuan = n / 100n
  const rem = n % 100n
  return `¥${yuan.toString()}.${rem.toString().padStart(2, '0')}`
}

function sanitizePayReturnUrl(raw: unknown, expectedOrigin: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return null
  let baseOrigin = ''
  try {
    baseOrigin = new URL(expectedOrigin).origin
  } catch {
    return null
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    try {
      const resolved = new URL(trimmed, baseOrigin)
      return resolved.origin === baseOrigin ? resolved.toString() : null
    } catch {
      return null
    }
  }
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === baseOrigin) {
      return parsed.toString()
    }
  } catch { /* ignore invalid URL */ }
  return null
}

function toVisitorOrderStatus(order: MockSitePayOrder) {
  return {
    orderNo: order.orderNo,
    status: order.status,
    title: order.title,
    amountCents: order.amountCents,
    paidAt: order.paidAt,
    expiresAt: order.expiresAt,
  }
}

function parsePositiveCents(raw: unknown): string | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return /^[1-9]\d{0,11}$/.test(trimmed) ? trimmed : null
  }
  return null
}

function renderMockCheckoutHtml(order: MockSitePayOrder): string {
  const isPaid = order.status === 'paid'
  const amountText = formatCentsYuan(order.amountCents)
  const returnUrlJson = JSON.stringify(order.returnUrl).replace(/</g, '\\u003c')
  const orderNoJson = JSON.stringify(order.orderNo).replace(/</g, '\\u003c')
  const safeReturnHref = order.returnUrl ? escapeHtml(order.returnUrl) : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>本地模拟收银台 · ${escapeHtml(order.title)}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #f8fafc; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
  .card { width: 100%; max-width: 420px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  .badge { display: inline-block; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: rgba(56,189,248,0.15); color: #7dd3fc; margin-bottom: 14px; }
  h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.35; }
  .meta { font-size: 13px; color: #94a3b8; margin-bottom: 18px; word-break: break-all; }
  .amount { font-size: 36px; font-weight: 700; margin: 16px 0 22px; color: #38bdf8; }
  .status { font-size: 13px; padding: 10px 12px; border-radius: 10px; background: #0f172a; color: #cbd5e1; margin-bottom: 18px; }
  .status.paid { background: rgba(16,185,129,0.16); color: #6ee7b7; }
  button, a.btn { display: block; width: 100%; box-sizing: border-box; text-align: center; text-decoration: none; border: 0; border-radius: 10px; padding: 12px 16px; font-size: 15px; font-weight: 600; cursor: pointer; }
  button.primary { background: #10b981; color: #052e16; }
  button.primary:disabled { opacity: 0.55; cursor: not-allowed; }
  a.secondary { margin-top: 10px; background: #334155; color: #f8fafc; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">oc-site dev · 本地 Mock 收银台</div>
    <h1>${escapeHtml(order.title)}</h1>
    <div class="meta">站点：${escapeHtml(order.slug)} · 订单号：${escapeHtml(order.orderNo)}</div>
    <div class="amount">${escapeHtml(amountText)}</div>
    <div id="status-box" class="status${isPaid ? ' paid' : ''}">${isPaid ? '支付成功（本地模拟）' : '等待支付（点击下方按钮一键模拟支付成功）'}</div>
    <button id="mock-pay-btn" class="primary" type="button"${isPaid ? ' disabled' : ''}>${isPaid ? '已完成模拟支付' : '模拟支付成功'}</button>
    ${safeReturnHref ? `<a id="return-link" class="btn secondary" href="${safeReturnHref}" style="${isPaid ? '' : 'display:none'}">返回站点</a>` : ''}
  </div>
  <script>
    const orderNo = ${orderNoJson};
    const returnUrl = ${returnUrlJson};
    const btn = document.getElementById('mock-pay-btn');
    const statusBox = document.getElementById('status-box');
    const returnLink = document.getElementById('return-link');
    btn?.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '模拟支付处理中...';
      try {
        const res = await fetch('/__oc_site_pay/checkout/' + encodeURIComponent(orderNo) + '/mock-pay', { method: 'POST' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        statusBox.className = 'status paid';
        statusBox.textContent = returnUrl ? '支付成功！正在返回站点...' : '支付成功（本地模拟）';
        btn.textContent = '已完成模拟支付';
        if (returnLink) returnLink.style.display = 'block';
        if (returnUrl) setTimeout(() => { location.href = returnUrl; }, 600);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '模拟支付成功';
        statusBox.textContent = '模拟支付失败：' + (err && err.message ? err.message : String(err));
      }
    });
  </script>
</body>
</html>`
}

function createMockPayStore(slug: string) {
  const orders = new Map<string, MockSitePayOrder>()
  return {
    createOrder(input: Record<string, unknown>, origin: string, authHeader?: string) {
      const title = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : ''
      if (!title) throw Object.assign(new Error('INVALID_INPUT: 商品标题 title 不能为空'), { code: 'INVALID_INPUT', status: 400 })
      const amountCents = parsePositiveCents(input.amountCents)
      if (!amountCents) throw Object.assign(new Error('INVALID_INPUT: 金额 amountCents 必须为正整数（分）'), { code: 'INVALID_INPUT', status: 400 })
      const sku = typeof input.sku === 'string' && input.sku.trim() ? input.sku.trim().slice(0, 64) : 'default'
      const metadata =
        input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
          ? (input.metadata as Record<string, unknown>)
          : {}
      const now = new Date()
      const ymd = now.toISOString().slice(0, 10).replace(/-/g, '')
      const orderNo = `DEV-${ymd}-${randomBytes(4).toString('hex')}`
      const trimmedAuth = typeof authHeader === 'string' ? authHeader.trim() : ''
      let buyerSub: string | null = null
      if (trimmedAuth) {
        if (!/^Bearer\s+\S{6,}$/i.test(trimmedAuth)) {
          throw Object.assign(new Error('INVALID_VISITOR_TOKEN: 无效的访客身份令牌'), { code: 'INVALID_VISITOR_TOKEN', status: 401 })
        }
        buyerSub = 'clv_dev_visitor'
      }
      const order: MockSitePayOrder = {
        orderNo,
        slug,
        sku,
        title,
        amountCents,
        provider: 'dev_mock',
        status: 'pending',
        earningStatus: 'none',
        buyerSub,
        returnUrl: sanitizePayReturnUrl(input.returnUrl, origin),
        metadata,
        createdAt: now.toISOString(),
        paidAt: null,
        expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
      }
      if (orders.size >= 500) {
        const oldest = orders.keys().next().value
        if (oldest) orders.delete(oldest)
      }
      orders.set(orderNo, order)
      return { order: { ...order }, checkoutUrl: `${origin}/__oc_site_pay/checkout/${orderNo}` }
    },
    getOrder(orderNo: string) {
      const found = orders.get(orderNo)
      return found ? { order: { ...found } } : null
    },
    getVisitorOrder(orderNo: string) {
      const found = orders.get(orderNo)
      return found ? { order: toVisitorOrderStatus(found) } : null
    },
    listOrders(opts: { buyerSub?: string; sku?: string; status?: string; limit?: number } = {}) {
      const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.max(1, Math.min(100, Math.trunc(opts.limit))) : 50
      const items = [...orders.values()]
        .reverse()
        .filter((o) => {
          if (opts.buyerSub && o.buyerSub !== opts.buyerSub) return false
          if (opts.sku && o.sku !== opts.sku) return false
          if (opts.status && o.status !== opts.status) return false
          return true
        })
        .slice(0, limit)
        .map((o) => ({ ...o }))
      return { items }
    },
    markPaid(orderNo: string) {
      const found = orders.get(orderNo)
      if (!found) return null
      if (found.status === 'pending') {
        found.status = 'paid'
        found.earningStatus = 'frozen'
        found.paidAt = new Date().toISOString()
      }
      return { order: { ...found } }
    },
  }
}

function resolveStaticFile(rootDir: string, isSingleFile: boolean, rel: string): string | null {
  if (isSingleFile) return rel === '' || rel === 'index.html' ? rootDir : null
  const cands = rel === '' ? ['index.html'] : [rel, `${rel}/index.html`, ...(extname(rel) ? [] : [`${rel}.html`])]
  for (const cand of cands) {
    const abs = join(rootDir, cand)
    if (!existsSync(abs)) continue
    try {
      const st = lstatSync(abs)
      if (!st.isFile() || st.isSymbolicLink()) continue
      const real = realpathSync(abs)
      if (real === rootDir || real.startsWith(rootDir + sep)) return real
    } catch (err) { void err }
  }
  return null
}

export function isLoopbackHostOrIp(v: string | undefined): boolean {
  const norm = (v ?? '').trim().toLowerCase()
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1' || norm === 'localhost'
}

function isInternalCronPath(rawPathname: string): boolean {
  let decoded = rawPathname
  try { decoded = decodeURIComponent(rawPathname) } catch {}
  const normalized = decoded.replace(/\/+/g, '/').toLowerCase()
  return normalized === '/api/__cron' || normalized.startsWith('/api/__cron/')
}

function isProtectedPath(rel: string): boolean {
  const low = rel.toLowerCase()
  const segs = low ? low.split('/') : []
  if (low === '__oc_server' || low.startsWith('__oc_server/') || segs.includes('.oc-site-dev')) return true
  if (API_CANDIDATES.includes(low)) return true
  const base = basename(low)
  return base === '.env' || base.startsWith('.env.') || base === '.oc-site-state.json'
}

function parseCookiesHeader(rawCookie: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!rawCookie) return cookies
  for (const part of rawCookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    try { cookies[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim()) } catch { cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim() }
  }
  return cookies
}

export async function createSiteDevServer(rawOpts: SiteDevOptions = {}): Promise<{
  server: Server; db: SiteDevDb; getEvents(): RecordedEvent[]
  listen(): Promise<{ port: number; address: string; apiEntryPath: string | null; dbDriver: string }>; close(): Promise<void>
}> {
  const targetArg = resolve(rawOpts.target ?? '.')
  if (!existsSync(targetArg)) throw new Error(`Target path does not exist: ${targetArg}`)
  const targetReal = realpathSync(targetArg)
  const isSingleFile = statSync(targetReal).isFile()
  if (isSingleFile && !['.html', '.htm'].includes(extname(targetReal).toLowerCase())) throw new Error(`Single-file target must be .html/.htm: ${targetReal}`)

  const stateBaseDir = isSingleFile ? dirname(targetReal) : targetReal
  const devStateDir = join(stateBaseDir, '.oc-site-dev')
  let allowParentApi = true
  try { allowParentApi = !lstatSync(dirname(targetArg)).isSymbolicLink() } catch {}
  const apiEntryPath = resolveApiEntry(targetReal, isSingleFile, rawOpts.api ?? null, allowParentApi)
  const spaMode = rawOpts.spaMode !== false
  const allowIndexing = rawOpts.allowIndexing !== false
  const host = rawOpts.host ?? DEFAULT_HOST
  const port = rawOpts.port ?? DEFAULT_PORT
  const isLoopbackBind = isLoopbackHostOrIp(host)
  const canTrustDevCron = (req: IncomingMessage): boolean =>
    isLoopbackBind && isLoopbackHostOrIp(req.socket?.remoteAddress) && req.headers['x-oc-dev-cron'] === '1'
  const slug = basename(stateBaseDir).replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase() || 'dev-site'

  const db = await openSiteDevDb(join(devStateDir, 'site.db'))
  const ai = createAiHelper(() => loadProjectEnv(targetReal, isSingleFile))
  const payStore = createMockPayStore(slug)
  let boundPort = port
  const originOf = (req: IncomingMessage) => `http://${req.headers.host ?? `${host}:${boundPort}`}`
  const esbuildBin = findEsbuildBin()
  const cachedApi: { mtimeMs: number; seq: number; mod: Record<string, unknown> | null; bundlePath: string | null } = {
    mtimeMs: -1, seq: 0, mod: null, bundlePath: null,
  }
  const realtimeRooms = new Map<string, Set<RealtimeClient>>()
  const recordedEvents: RecordedEvent[] = []
  const logInfo = (...args: unknown[]) => { if (!rawOpts.quiet) console.error('[oc-site dev]', ...args) }

  async function loadApiModule(): Promise<Record<string, unknown> | null> {
    if (!apiEntryPath) return null
    const st = statSync(apiEntryPath)
    if (cachedApi.mod && cachedApi.mtimeMs === st.mtimeMs) return cachedApi.mod
    const rawCode = readFileSync(apiEntryPath, 'utf8')
    cachedApi.seq += 1
    let importTarget = apiEntryPath
    if (apiNeedsBundling(apiEntryPath, rawCode)) {
      if (!esbuildBin) throw new Error(`esbuild is required to bundle ${basename(apiEntryPath)} in oc-site dev`)
      mkdirSync(devStateDir, { recursive: true })
      const outPath = join(devStateDir, `api-hot-${Math.trunc(st.mtimeMs)}-${cachedApi.seq}.mjs`)
      const res = spawnSync(esbuildBin, [apiEntryPath, '--bundle', '--format=esm', '--platform=node', '--external:better-sqlite3', '--external:node:*', `--outfile=${outPath}`], { encoding: 'utf8' })
      if (res.status !== 0) throw new Error(`esbuild failed: ${(res.stderr || res.stdout || '').trim()}`)
      if (cachedApi.bundlePath && existsSync(cachedApi.bundlePath)) { try { unlinkSync(cachedApi.bundlePath) } catch {} }
      cachedApi.bundlePath = outPath
      importTarget = outPath
    }
    const mod = (await import(`${pathToFileURL(importTarget).href}?v=${Math.trunc(st.mtimeMs)}-${cachedApi.seq}`)) as Record<string, unknown>
    cachedApi.mtimeMs = st.mtimeMs
    cachedApi.mod = mod
    logInfo(`loaded API handler (${basename(apiEntryPath)} rev=${cachedApi.seq})`)
    return mod
  }

  async function handleApiInvocation(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const isDevCron = canTrustDevCron(req)
    if (isInternalCronPath(url.pathname) && !isDevCron) {
      sendJson(res, 403, { error: { code: 'CRON_INTERNAL_ONLY', message: '定时任务专用路由仅允许平台调度器调用（仅回环监听且本机调试可附带 x-oc-dev-cron: 1）' } })
      return
    }
    let mod: Record<string, unknown> | null
    try { mod = await loadApiModule() } catch (err) {
      sendJson(res, 500, { error: { code: 'API_LOAD_ERROR', message: (err as Error)?.message || String(err) } })
      return
    }
    const fn = typeof mod?.default === 'function' ? mod.default : typeof mod?.handler === 'function' ? mod.handler : null
    if (!fn) { sendJson(res, 500, { error: { code: 'INVALID_API_ENTRY', message: 'API entrypoint must export default function(ctx)' } }); return }
    const rawBody = await readBodyLimited(req, MAX_API_BODY)
    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const low = k.toLowerCase()
      if (low === 'x-oc-site-cron' || low.startsWith('x-oc-site-cron-') || low === 'x-oc-dev-cron' || low === 'x-oc-dev-cron-job-id') continue
      if (typeof v === 'string') reqHeaders[low] = v
      else if (Array.isArray(v)) reqHeaders[low] = v.join('; ')
    }
    if (isDevCron) {
      reqHeaders['x-oc-site-cron'] = '1'
      if (typeof req.headers['x-oc-dev-cron-job-id'] === 'string' && req.headers['x-oc-dev-cron-job-id'].trim()) {
        reqHeaders['x-oc-site-cron-job-id'] = req.headers['x-oc-dev-cron-job-id'].trim()
      }
    }
    const respHelper = (ct: string, raw: boolean) => (data: unknown, status = 200, headers: Record<string, string> = {}) => ({
      status, headers: { 'content-type': ct, ...headers }, body: raw ? String(data ?? '') : JSON.stringify(data),
    })
    const origin = originOf(req)
    const rawAuthVal = req.headers.authorization
    const boundRawAuthorization = Array.isArray(rawAuthVal)
      ? rawAuthVal.join(', ').trim()
      : typeof rawAuthVal === 'string'
        ? rawAuthVal.trim()
        : undefined
    const pay = {
      async createOrder(opts: Record<string, unknown> = {}) {
        return payStore.createOrder(opts, origin, boundRawAuthorization)
      },
      async getOrder(orderNo: string) {
        const clean = String(orderNo ?? '').trim()
        if (!SAFE_PAY_ORDER_NO_RE.test(clean)) {
          throw Object.assign(new Error('INVALID_ORDER_NO: 订单号格式无效'), { code: 'INVALID_ORDER_NO', status: 400 })
        }
        const found = payStore.getOrder(clean)
        if (!found) {
          throw Object.assign(new Error('ORDER_NOT_FOUND: 订单不存在'), { code: 'ORDER_NOT_FOUND', status: 404 })
        }
        return found
      },
      async listOrders(opts: { buyerSub?: string; sku?: string; status?: string; limit?: number } = {}) {
        return payStore.listOrders(opts)
      },
    }
    const ctx = {
      req: {
        method: req.method ?? 'GET', url: req.url ?? url.pathname, pathname: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()), headers: reqHeaders, cookies: parseCookiesHeader(reqHeaders.cookie),
        body: rawBody, text: () => rawBody.toString('utf8'), json: () => (rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null),
      },
      site: Object.freeze({ slug, revision: cachedApi.seq || 1 }),
      env: Object.freeze({ ...loadProjectEnv(targetReal, isSingleFile) }),
      db, ai, pay,
      json: respHelper('application/json; charset=utf-8', false),
      text: respHelper('text/plain; charset=utf-8', true),
      html: respHelper('text/html; charset=utf-8', true),
      sse: (p?: Parameters<typeof createSseHandle>[0], h?: Record<string, string>) => createSseHandle(p, h),
    }

    const cfgTimeout = (mod?.config as { timeoutMs?: unknown } | undefined)?.timeoutMs
    const timeoutMs = url.pathname.startsWith('/api/ai/') || url.pathname.startsWith('/api/__cron/')
      ? MAX_TIMEOUT_MS
      : typeof cfgTimeout === 'number' && Number.isFinite(cfgTimeout) ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.trunc(cfgTimeout))) : DEFAULT_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const handlerFn = fn as (...a: unknown[]) => unknown
      const result = (await Promise.race([
        Promise.resolve(handlerFn.length >= 2 ? handlerFn(ctx.req, ctx) : handlerFn(ctx)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('API_TIMEOUT')), timeoutMs); timer.unref?.() }),
      ])) as Record<string, unknown> | undefined
      clearTimeout(timer)

      if (result && typeof result === 'object' && result.__ocSse) {
        const sseObj = result as unknown as SseController
        await writeStreamingResult(res, sseObj.status, sseObj.headers, sseObj)
      } else if (result && typeof result === 'object' && typeof result.arrayBuffer === 'function' && typeof result.status === 'number') {
        await sendWebResponse(res, result as unknown as Response, req.method ?? 'GET')
      } else if (result && typeof result === 'object' && ('status' in result || 'body' in result || 'headers' in result)) {
        const outStatus = typeof result.status === 'number' ? result.status : 200
        const outHeaders = { 'content-type': 'application/json; charset=utf-8', ...((result.headers as Record<string, unknown>) || {}) }
        const bodyVal = result.body as Record<string, unknown> | Buffer | string | undefined
        if (bodyVal && typeof bodyVal === 'object' && !Buffer.isBuffer(bodyVal) && (typeof bodyVal.getReader === 'function' || typeof (bodyVal as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === 'function')) {
          await writeStreamingResult(res, outStatus, outHeaders, bodyVal as unknown as AsyncIterable<unknown>)
          return
        }
        const outBuf = Buffer.isBuffer(bodyVal) ? bodyVal : typeof bodyVal === 'string' ? Buffer.from(bodyVal, 'utf8') : bodyVal !== undefined ? Buffer.from(JSON.stringify(bodyVal), 'utf8') : Buffer.alloc(0)
        res.statusCode = outStatus
        sendApiHeaders(res, outHeaders)
        res.setHeader('content-length', String(outBuf.length))
        res.end(req.method === 'HEAD' ? undefined : outBuf)
      } else {
        sendJson(res, 200, result !== undefined ? result : { ok: true })
      }
    } catch (err) {
      clearTimeout(timer)
      if (res.headersSent || res.writableEnded) { res.destroy(); return }
      sendJson(res, (err as Error)?.message === 'API_TIMEOUT' ? 504 : 500, {
        error: { code: (err as Error)?.message === 'API_TIMEOUT' ? 'API_TIMEOUT' : 'API_ERROR', message: (err as Error)?.message || String(err) },
      })
    }
  }

  async function handleRealtime(req: IncomingMessage, res: ServerResponse, rawRoom: string): Promise<void> {
    let room = ''
    try { room = decodeURIComponent(rawRoom) } catch { sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'Invalid room name' } }); return }
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(room)) { sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'Invalid room identifier' } }); return }
    const method = req.method ?? 'GET'
    if (method === 'GET') {
      let total = 0
      for (const s of realtimeRooms.values()) total += s.size
      if (total >= MAX_RT_CLIENTS) { sendJson(res, 429, { error: { code: 'TOO_MANY_CLIENTS', message: 'Realtime client limit reached' } }); return }
      let clients = realtimeRooms.get(room)
      if (!clients) { clients = new Set(); realtimeRooms.set(room, clients) }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' })
      res.write(': connected\n\n')
      const hb = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n') }, RT_HEARTBEAT_MS)
      hb.unref()
      const entry: RealtimeClient = { res, hb }
      clients.add(entry)
      req.on('close', () => { clearInterval(hb); clients!.delete(entry); if (clients!.size === 0) realtimeRooms.delete(room) })
      return
    }
    if (method === 'POST') {
      const parsed = await readJsonBody(req, res, MAX_RT_BODY)
      if (!parsed) return
      const evName = typeof parsed.event === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(parsed.event) ? parsed.event : 'message'
      const frame = `event: ${evName}\ndata: ${JSON.stringify({ event: evName, data: parsed.data ?? null, ...(typeof parsed.sender === 'string' ? { sender: parsed.sender.slice(0, 64) } : {}), ts: new Date().toISOString() })}\n\n`
      let delivered = 0
      for (const c of [...(realtimeRooms.get(room) ?? [])]) {
        if (c.res.writableEnded || c.res.destroyed || c.res.writableLength > MAX_RT_WRITE_BUFFER) {
          clearInterval(c.hb); realtimeRooms.get(room)?.delete(c); try { c.res.destroy() } catch {}
          continue
        }
        c.res.write(frame); delivered += 1
      }
      sendJson(res, 200, { ok: true, delivered })
      return
    }
    sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } })
  }

  async function handleBuiltinEndpoints(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = req.method ?? 'GET'
    if (method === 'POST' && url.pathname === '/__oc_event') {
      const parsed = await readJsonBody(req, res, MAX_EVENT_BODY)
      if (!parsed) return true
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) { sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'Event name is required' } }); return true }
      const ev: RecordedEvent = {
        name: parsed.name.trim().slice(0, 64),
        ...(typeof parsed.slot === 'string' ? { slot: parsed.slot.slice(0, 64) } : {}),
        ...(typeof parsed.target === 'string' ? { target: parsed.target.slice(0, 200) } : {}),
        ts: new Date().toISOString(),
      }
      recordedEvents.push(ev)
      if (recordedEvents.length > 500) recordedEvents.shift()
      logInfo('event:', JSON.stringify(ev))
      sendJson(res, 200, { ok: true })
      return true
    }
    const rtMatch = /^\/__oc_realtime\/([^/]+)$/.exec(url.pathname)
    if (rtMatch) { await handleRealtime(req, res, rtMatch[1]!); return true }
    if (method === 'GET' && url.pathname === '/__oc_site_auth/login') {
      const rawRedirect = url.searchParams.get('redirect') ?? '/'
      const safeRedirect = rawRedirect.startsWith('/') && !rawRedirect.startsWith('//') && !/[\r\n]/.test(rawRedirect) ? rawRedirect : '/'
      const stParam = url.searchParams.get('state')?.trim().slice(0, 256)
      // Accept PKCE (code_challenge/code_challenge_method) and scope params safely in local dev mock
      void url.searchParams.get('code_challenge'); void url.searchParams.get('scope')
      const loc = `${safeRedirect}${safeRedirect.includes('?') ? '&' : '?'}code=oc_dev_mock_code${stParam ? `&state=${encodeURIComponent(stParam)}` : ''}`
      res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' }).end()
      return true
    }
    if (method === 'POST' && url.pathname === '/__oc_site_ai/v1/chat/completions') {
      const parsed = await readJsonBody(req, res, MAX_API_BODY)
      if (!parsed) return true
      const out = (await ai.chat(parsed as { messages?: Array<{ role?: string; content?: string }>; model?: string; stream?: boolean })) as SseController | Response | Record<string, unknown>
      if ('__ocSse' in out && out.__ocSse) await writeStreamingResult(res, 200, (out as SseController).headers, out as SseController)
      else if ('arrayBuffer' in out && typeof out.arrayBuffer === 'function') await sendWebResponse(res, out as Response, method)
      else sendJson(res, 200, out)
      return true
    }
    const rawReqPath = (req.url ?? '').split('?')[0] ?? ''
    if (url.pathname === '/__oc_site_pay' || url.pathname.startsWith('/__oc_site_pay/') || rawReqPath.startsWith('/__oc_site_pay/')) {
      await handleMockSitePayEndpoint(req, res, url, rawReqPath)
      return true
    }
    return false
  }

  async function handleMockSitePayEndpoint(req: IncomingMessage, res: ServerResponse, url: URL, rawReqPath: string): Promise<void> {
    const method = req.method ?? 'GET'
    if (
      (rawReqPath.startsWith('/__oc_site_pay/orders/') || rawReqPath.startsWith('/__oc_site_pay/checkout/')) &&
      (rawReqPath.includes('..') || rawReqPath.includes('\\') || url.pathname !== rawReqPath)
    ) {
      sendJson(res, 400, { error: { code: 'INVALID_ORDER_NO', message: '订单号格式无效' } })
      return
    }
    if (url.pathname === '/__oc_site_pay/orders') {
      if (method === 'OPTIONS') { res.writeHead(204, { Allow: 'OPTIONS' }).end(); return }
      if (method === 'POST') {
        sendJson(res, 403, {
          error: {
            code: 'SITE_PAY_SERVER_API_REQUIRED',
            message: '浏览器直连下单已禁用，请在站点服务端 API (server/api.mjs) 通过 ctx.pay.createOrder 按权威服务端定价创建订单',
          },
        })
        return
      }
      res.setHeader('Allow', 'OPTIONS')
      sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '不允许的请求方法' } })
      return
    }
    if (url.pathname.startsWith('/__oc_site_pay/orders/')) {
      const orderNo = url.pathname.slice('/__oc_site_pay/orders/'.length)
      if (!SAFE_PAY_ORDER_NO_RE.test(orderNo)) { sendJson(res, 400, { error: { code: 'INVALID_ORDER_NO', message: '订单号格式无效' } }); return }
      if (method === 'OPTIONS') { res.writeHead(204, { Allow: 'GET, OPTIONS' }).end(); return }
      if (method !== 'GET') { res.setHeader('Allow', 'GET, OPTIONS'); sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } }); return }
      const found = payStore.getVisitorOrder(orderNo)
      if (!found) { sendJson(res, 404, { error: { code: 'ORDER_NOT_FOUND', message: '订单不存在' } }); return }
      sendJson(res, 200, found)
      return
    }
    const mockPayMatch = /^\/__oc_site_pay\/checkout\/([^/]+)\/mock-pay$/.exec(url.pathname)
    if (mockPayMatch) {
      const orderNo = mockPayMatch[1]!
      if (!SAFE_PAY_ORDER_NO_RE.test(orderNo)) { sendJson(res, 400, { error: { code: 'INVALID_ORDER_NO', message: '订单号格式无效' } }); return }
      if (method !== 'POST') { res.setHeader('Allow', 'POST'); sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }); return }
      const updated = payStore.markPaid(orderNo)
      if (!updated) { sendJson(res, 404, { error: { code: 'ORDER_NOT_FOUND', message: '订单不存在' } }); return }
      sendJson(res, 200, { order: toVisitorOrderStatus(updated.order) })
      return
    }
    const checkoutMatch = /^\/__oc_site_pay\/checkout\/([^/]+)$/.exec(url.pathname)
    if (checkoutMatch) {
      const orderNo = checkoutMatch[1]!
      if (!SAFE_PAY_ORDER_NO_RE.test(orderNo)) { sendBuffered(res, 400, 'text/plain; charset=utf-8', 'Invalid order number', method); return }
      if (method !== 'GET' && method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method Not Allowed'); return }
      const found = payStore.getOrder(orderNo)
      if (!found) { sendBuffered(res, 404, 'text/html; charset=utf-8', '<!doctype html><html><body><h1>404 模拟订单不存在</h1></body></html>', method); return }
      sendBuffered(res, 200, 'text/html; charset=utf-8', renderMockCheckoutHtml(found.order), method)
      return
    }
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '不支持的站点支付路由' } })
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const method = req.method ?? 'GET'
      if (await handleBuiltinEndpoints(req, res, url)) return
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        if (isInternalCronPath(url.pathname) && !canTrustDevCron(req)) {
          sendJson(res, 403, { error: { code: 'CRON_INTERNAL_ONLY', message: '定时任务专用路由仅允许平台调度器调用（仅回环监听且本机调试可附带 x-oc-dev-cron: 1）' } })
          return
        }
        if (!apiEntryPath) { sendJson(res, 404, { error: { code: 'API_NOT_CONFIGURED', message: '该站点未部署服务端 API' } }); return }
        await handleApiInvocation(req, res, url)
        return
      }
      if (method !== 'GET' && method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method Not Allowed'); return }
      let decoded: string
      try { decoded = decodeURIComponent(url.pathname) } catch { res.statusCode = 400; res.end('Bad Request'); return }
      if (decoded.includes('\0') || decoded.includes('\\')) { res.statusCode = 400; res.end('Bad Request'); return }
      const cleanRel = decoded.replace(/^\/+/, '').replace(/\/+$/, '')
      const segs = cleanRel ? cleanRel.split('/') : []
      if (segs.some((s) => !s || s === '.' || s === '..') || isProtectedPath(cleanRel)) { res.statusCode = 404; res.end('Not Found'); return }
      if (!allowIndexing) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      const hit = resolveStaticFile(targetReal, isSingleFile, cleanRel)
      if (hit) { sendBuffered(res, 200, MIME_TYPES[extname(hit).toLowerCase()] ?? 'application/octet-stream', readFileSync(hit), method); return }
      if (cleanRel === 'robots.txt') {
        sendBuffered(res, 200, 'text/plain; charset=utf-8', allowIndexing ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n', method)
        return
      }
      if (spaMode && !(segs[segs.length - 1] ?? '').includes('.')) {
        const spaIndex = resolveStaticFile(targetReal, isSingleFile, '')
        if (spaIndex) { sendBuffered(res, 200, 'text/html; charset=utf-8', readFileSync(spaIndex), method); return }
      }
      const custom404 = resolveStaticFile(targetReal, isSingleFile, '404.html')
      sendBuffered(res, 404, custom404 ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', custom404 ? readFileSync(custom404) : 'Not Found', method)
    })().catch((err: Error & { status?: number }) => {
      if (res.headersSent || res.writableEnded) { res.destroy(); return }
      sendJson(res, err?.status ?? 500, { error: { code: 'DEV_INTERNAL', message: err?.message || String(err) } })
    })
  })

  return {
    server, db, getEvents: () => [...recordedEvents],
    listen: () => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, host, () => {
        server.removeListener('error', rejectListen)
        const addr = server.address()
        const resolvedPort = typeof addr === 'object' && addr ? addr.port : port
        boundPort = resolvedPort
        resolveListen({ port: resolvedPort, address: typeof addr === 'object' && addr ? addr.address : host, apiEntryPath, dbDriver: db.driver })
      })
    }),
    close: async () => {
      for (const clients of realtimeRooms.values()) for (const c of clients) { clearInterval(c.hb); try { c.res.end(); c.res.destroy?.() } catch {} }
      realtimeRooms.clear()
      if (cachedApi.bundlePath && existsSync(cachedApi.bundlePath)) { try { rmSync(cachedApi.bundlePath, { force: true }) } catch {} }
      try { db.close() } catch {}
      if (!server.listening) return
      server.closeIdleConnections?.(); server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

async function runCli(): Promise<void> {
  const devSrv = await createSiteDevServer(parseArgs(process.argv.slice(2)))
  const info = await devSrv.listen()
  console.log(JSON.stringify({ ok: true, url: `http://${info.address}:${info.port}`, api: info.apiEntryPath, dbDriver: info.dbDriver }))
  const shutdown = () => { void devSrv.close().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown)
}

let isEntrypoint = false
if (typeof process.argv[1] === 'string') {
  try { isEntrypoint = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href }
  catch { isEntrypoint = import.meta.url === pathToFileURL(process.argv[1]).href }
}
if (isEntrypoint) {
  void runCli().catch((err) => { console.error('[oc-site dev] fatal:', (err as Error)?.message || err); process.exit(1) })
}
