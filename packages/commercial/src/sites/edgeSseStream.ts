import type { ServerResponse } from 'node:http'
import {
  ALLOWED_PRAGMAS,
  PRAGMA_TOKEN_RE,
  READONLY_FORBIDDEN_KW_RE,
  READONLY_PRAGMA_RE,
  type EdgeSseStartInfo,
  SITE_DB_MAX_BACKUP_BYTES,
  SITE_DB_MAX_DATA_BYTES,
  SITE_DB_MAX_PAGE_COUNT,
  sanitizeSiteSetCookies,
} from './edgeSharedTypes.js'

const SANDBOX_MAX_RESPONSE_HEADERS = 64
const SANDBOX_MAX_RESPONSE_HEADER_BYTES = 8 * 1024
const VALID_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export const BLOCKED_SITE_API_OUT_HEADERS: ReadonlySet<string> = new Set([
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'strict-transport-security',
  'cache-control',
  'x-content-type-options',
  'cross-origin-opener-policy',
])

export function validateApiResponseMeta(raw: Record<string, unknown>): EdgeSseStartInfo {
  const status = raw.status
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error('INVALID_IPC_STATUS')
  }
  const rawHeaders = raw.headers
  if (
    rawHeaders !== undefined &&
    (typeof rawHeaders !== 'object' || rawHeaders === null || Array.isArray(rawHeaders))
  ) {
    throw new Error('INVALID_IPC_HEADERS')
  }
  const headers: Record<string, string> = {}
  const setCookies: string[] = []
  let headerBytes = 0
  const checkHeaderVal = (nameLen: number, val: unknown): string => {
    if (typeof val !== 'string' || /[\r\n\0]/.test(val)) throw new Error('INVALID_IPC_HEADER_ENTRY')
    headerBytes += nameLen + Buffer.byteLength(val, 'utf8')
    if (headerBytes > SANDBOX_MAX_RESPONSE_HEADER_BYTES) throw new Error('IPC_HEADERS_TOO_LARGE')
    return val
  }
  if (rawHeaders) {
    const entries = Object.entries(rawHeaders as Record<string, unknown>)
    if (entries.length > SANDBOX_MAX_RESPONSE_HEADERS) throw new Error('TOO_MANY_IPC_HEADERS')
    for (const [k, v] of entries) {
      if (!VALID_HEADER_NAME_RE.test(k)) throw new Error('INVALID_IPC_HEADER_ENTRY')
      const lower = k.toLowerCase()
      if (lower === 'set-cookie' && Array.isArray(v)) {
        for (const item of v) setCookies.push(checkHeaderVal(lower.length, item))
      } else if (lower === 'set-cookie') {
        setCookies.push(checkHeaderVal(lower.length, v))
      } else {
        headers[lower] = checkHeaderVal(lower.length, v)
      }
    }
  }
  if (Array.isArray(raw.setCookies)) {
    for (const item of raw.setCookies) setCookies.push(checkHeaderVal(10, item))
  }
  return { status, headers, setCookies }
}

export function validateApiResultFrame(
  raw: Record<string, unknown>,
  maxResponseBytes: number,
): { status: number; headers: Record<string, string>; setCookies: string[]; body: Buffer } {
  const { status, headers, setCookies } = validateApiResponseMeta(raw)
  const bodyBase64 = typeof raw.bodyBase64 === 'string' ? raw.bodyBase64 : ''
  if (Math.floor((bodyBase64.length * 3) / 4) > maxResponseBytes + 16) {
    throw new Error('IPC_BODY_TOO_LARGE')
  }
  const body = Buffer.from(bodyBase64, 'base64')
  if (body.length > maxResponseBytes) throw new Error('IPC_BODY_TOO_LARGE')
  return { status, headers, setCookies, body }
}

export function applySiteApiResponseHeaders(
  res: ServerResponse,
  info: EdgeSseStartInfo,
  opts: { isProtected: boolean; isHttps: boolean; noIndex: boolean; isSse?: boolean },
): void {
  for (const [k, v] of Object.entries(info.headers)) {
    const lower = k.toLowerCase()
    if (!BLOCKED_SITE_API_OUT_HEADERS.has(lower) && typeof v === 'string') {
      res.setHeader(lower, v)
    }
  }
  const cleanCookies = sanitizeSiteSetCookies(info.setCookies, opts.isHttps)
  if (cleanCookies.length > 0) {
    res.setHeader('Set-Cookie', cleanCookies.length === 1 ? cleanCookies[0]! : cleanCookies)
  }
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
  if (opts.noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (opts.isProtected) res.setHeader('Vary', 'Cookie')
  if (opts.isSse) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader(
      'Cache-Control',
      opts.isProtected ? 'private, no-cache, no-transform' : 'no-cache, no-transform',
    )
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
  } else {
    res.setHeader('Cache-Control', opts.isProtected ? 'private, no-store' : 'no-store')
    if (!res.hasHeader('content-type'))
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
  }
}

interface SseFrameParts {
  ev: unknown
  evId: unknown
  evRetry: unknown
  payloadData: unknown
}

function isSseEnvelopeObject(
  data: unknown,
): data is { event: string; data: unknown; id?: unknown; retry?: unknown } {
  if (data === null || typeof data !== 'object') return false
  if (Array.isArray(data) || Buffer.isBuffer(data) || data instanceof Uint8Array) return false
  return typeof (data as Record<string, unknown>).event === 'string' && 'data' in data
}

function resolveSseFrameParts(data: unknown, event?: unknown, id?: unknown): SseFrameParts {
  if (event === undefined && id === undefined && isSseEnvelopeObject(data)) {
    return { ev: data.event, evId: data.id, evRetry: data.retry, payloadData: data.data }
  }
  if (
    id === undefined &&
    event !== undefined &&
    typeof data === 'string' &&
    typeof event !== 'string'
  ) {
    return { ev: data, evId: id, evRetry: undefined, payloadData: event }
  }
  return { ev: event, evId: id, evRetry: undefined, payloadData: data }
}

export function formatSseFrame(data: unknown, event?: unknown, id?: unknown): string {
  const { ev, evId, evRetry, payloadData } = resolveSseFrameParts(data, event, id)
  let frame = ''
  if (evId !== undefined && evId !== null) frame += `id: ${String(evId).replace(/[\r\n]/g, '')}\n`
  if (ev) frame += `event: ${String(ev).replace(/[\r\n]/g, '')}\n`
  if (evRetry !== undefined && evRetry !== null)
    frame += `retry: ${String(evRetry).replace(/[\r\n]/g, '')}\n`
  const payload =
    payloadData === undefined
      ? ''
      : typeof payloadData === 'string'
        ? payloadData
        : JSON.stringify(payloadData)
  for (const line of String(payload).split(/\r?\n/)) frame += `data: ${line}\n`
  return `${frame}\n`
}

export const SANDBOX_CHILD_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function writeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(body.length, 0);
  const frame = Buffer.concat([hdr, body]);
  let offset = 0;
  while (offset < frame.length) {
    try {
      const n = fs.writeSync(3, frame, offset, frame.length - offset);
      if (n <= 0) throw new Error('short write on IPC fd 3');
      offset += n;
    } catch (err) {
      if (err && (err.code === 'EAGAIN' || err.code === 'EINTR')) continue;
      throw err;
    }
  }
}

const MAX_DB_CELL_BYTES = 4096;
const MAX_DB_RESULT_BYTES = 256 * 1024;
const MAX_INSPECT_LIMIT = 200;
const MAX_SQL_ROWS = 500;
const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

function stripSqlChild(sql) {
  let stripped = '', i = 0;
  while (i < sql.length) {
    const ch = sql[i], next = sql[i + 1];
    if (ch === '-' && next === '-') { i += 2; while (i < sql.length && sql[i] !== '\\n') i++; stripped += ' '; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < sql.length - 1 && !(sql[i] === '*' && sql[i + 1] === '/')) i++; i += 2; stripped += ' '; continue; }
    if (ch === "'" || ch === '"' || ch === '\`') {
      const q = ch; i++;
      while (i < sql.length) {
        if (sql[i] === q) { if (sql[i + 1] === q) { i += 2; continue; } i++; break; }
        i++;
      }
      stripped += ' '; continue;
    }
    stripped += ch; i++;
  }
  return stripped;
}

const allowedPragmas = new Set(${JSON.stringify([...ALLOWED_PRAGMAS])});
function assertSafeSqlChild(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('SQL cannot be empty');
  if (sql.length > 64 * 1024) throw new Error('SQL exceeds 64 KiB');
  const stripped = stripSqlChild(sql);
  if (/\\b(?:ATTACH|DETACH|LOAD_EXTENSION)\\b/i.test(stripped) || /\\bVACUUM\\b[\\s\\S]*\\bINTO\\b/i.test(stripped)) {
    throw new Error('SQL_FORBIDDEN: ATTACH/DETACH/LOAD_EXTENSION/VACUUM INTO is not allowed');
  }
  for (const [, rawName, delimiter] of stripped.matchAll(${PRAGMA_TOKEN_RE})) {
    const name = rawName?.toLowerCase();
    if (!name || !allowedPragmas.has(name)) throw new Error('SQL_FORBIDDEN: invalid PRAGMA');
    if ((name === 'synchronous' || name === 'user_version') && (delimiter === '=' || delimiter === '(')) {
      throw new Error('SQL_FORBIDDEN: read-only PRAGMA');
    }
  }
}

function assertReadOnlySqlChild(sql) {
  assertSafeSqlChild(sql);
  const cleaned = stripSqlChild(sql).trim().replace(/;\\s*$/, '').trim();
  if (!cleaned) throw new Error('SQL cannot be empty');
  if (cleaned.includes(';')) throw new Error('SQL_READONLY_VIOLATION: multi-statement SQL is not allowed');
  if (${READONLY_PRAGMA_RE}.test(cleaned)) return;
  if (!/^(?:SELECT|WITH|EXPLAIN)\\b/i.test(cleaned)) throw new Error('SQL_READONLY_VIOLATION: only SELECT / WITH / EXPLAIN queries are allowed');
  if (${READONLY_FORBIDDEN_KW_RE}.test(cleaned)) {
    throw new Error('SQL_READONLY_VIOLATION: write or PRAGMA statements are forbidden');
  }
}

function normalizeCell(val) {
  if (val === null || val === undefined) return { val: null, clipped: false };
  if (typeof val === 'bigint') return { val: val.toString(), clipped: false };
  if (Buffer.isBuffer(val)) return { val: '<binary ' + val.length + 'B>', clipped: false };
  if (val instanceof Uint8Array) return { val: '<binary ' + val.byteLength + 'B>', clipped: false };
  if (typeof val === 'string' && Buffer.byteLength(val, 'utf8') > MAX_DB_CELL_BYTES) {
    let cut = Buffer.from(val, 'utf8').subarray(0, MAX_DB_CELL_BYTES - 24).toString('utf8');
    if (cut.endsWith('\\ufffd')) cut = cut.slice(0, -1);
    return { val: cut + '...(truncated)', clipped: true };
  }
  return { val, clipped: false };
}

function iterateBoundedRows(stmt, params, maxRows) {
  const rows = [];
  let byteBudget = 0, truncated = false;
  for (const rawRow of stmt.iterate(...params)) {
    if (rows.length >= maxRows) { truncated = true; break; }
    const outRow = {};
    for (const [k, v] of Object.entries(rawRow)) {
      const norm = normalizeCell(v);
      if (norm.clipped) truncated = true;
      outRow[k] = norm.val;
    }
    const rowJsonLen = Buffer.byteLength(JSON.stringify(outRow), 'utf8') + 2;
    if (rows.length > 0 && byteBudget + rowJsonLen > MAX_DB_RESULT_BYTES) { truncated = true; break; }
    if (rows.length === 0 && rowJsonLen > MAX_DB_RESULT_BYTES) {
      truncated = true; rows.push({ _notice: 'single row exceeds 256 KiB preview budget' }); break;
    }
    byteBudget += rowJsonLen;
    rows.push(outRow);
  }
  return { rows, truncated };
}

let fetchSeq = 0, inBuf = Buffer.alloc(0), initHandled = false;
const pendingFetches = new Map();
const pendingAiCalls = new Map();
const pendingPayCalls = new Map();
const pendingPgCalls = new Map();

function createAsyncChunkQueue() {
  const items = [];
  let waiter = null, ended = false, errVal = null;
  return {
    push(val) { if (ended) return; if (waiter) { const w = waiter; waiter = null; w.resolve({ value: val, done: false }); } else items.push(val); },
    end() { if (ended) return; ended = true; if (waiter) { const w = waiter; waiter = null; w.resolve({ value: undefined, done: true }); } },
    fail(err) { if (ended) return; ended = true; errVal = err; if (waiter) { const w = waiter; waiter = null; w.reject(err); } },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (items.length > 0) return Promise.resolve({ value: items.shift(), done: false });
          if (errVal) return Promise.reject(errVal);
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
        },
      };
    },
  };
}

process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32BE(0);
    if (inBuf.length < 4 + len) break;
    const msg = JSON.parse(inBuf.subarray(4, 4 + len).toString('utf8'));
    inBuf = inBuf.subarray(4 + len);
    if (!initHandled) { initHandled = true; void runTask(msg); continue; }
    if (!msg) continue;
    if (msg.type === 'fetch_res') {
      const w = pendingFetches.get(msg.id);
      if (w) { pendingFetches.delete(msg.id); msg.error ? w.reject(new Error(msg.error)) : w.resolve(msg); }
    } else if (msg.type === 'ai_chat_res') {
      const e = pendingAiCalls.get(msg.id);
      if (e) { pendingAiCalls.delete(msg.id); msg.error ? e.reject(new Error(msg.error)) : e.resolve(msg); }
    } else if (msg.type === 'ai_chat_start') {
      const e = pendingAiCalls.get(msg.id);
      if (e && e.queue) e.resolve(e.queue);
    } else if (msg.type === 'ai_chat_chunk') {
      const e = pendingAiCalls.get(msg.id);
      if (e && e.queue) e.queue.push(Buffer.from(msg.dataBase64 || '', 'base64').toString('utf8'));
    } else if (msg.type === 'ai_chat_end') {
      const e = pendingAiCalls.get(msg.id);
      if (e) { pendingAiCalls.delete(msg.id); if (e.queue) e.queue.end(); }
    } else if (msg.type === 'ai_chat_error') {
      const e = pendingAiCalls.get(msg.id);
      if (e) { pendingAiCalls.delete(msg.id); const err = new Error(msg.error || 'AI chat failed'); if (e.queue) e.queue.fail(err); e.reject(err); }
    } else if (msg.type === 'pay_res') {
      const p = pendingPayCalls.get(msg.id);
      if (p) { pendingPayCalls.delete(msg.id); msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg); }
    } else if (msg.type === 'pg_res') {
      const g = pendingPgCalls.get(msg.id);
      if (g) { pendingPgCalls.delete(msg.id); msg.error ? g.reject(new Error(msg.error)) : g.resolve(msg); }
    }
  }
});
process.stdin.resume();

function sandboxFetch(input, init) {
  return new Promise((resolve, reject) => {
    const id = ++fetchSeq;
    const urlStr = typeof input === 'string' ? input : (input && input.url ? String(input.url) : String(input));
    const method = (init && init.method ? String(init.method) : (input && input.method ? String(input.method) : 'GET')).toUpperCase();
    const outHeaders = {};
    const rawH = (init && init.headers) || (input && input.headers);
    if (rawH) {
      if (typeof rawH.forEach === 'function') rawH.forEach((v, k) => { outHeaders[String(k)] = String(v); });
      else for (const [k, v] of Object.entries(rawH)) if (v !== undefined) outHeaders[String(k)] = String(v);
    }
    let bodyBase64 = '';
    const rawBody = (init && init.body !== undefined) ? init.body : (input && input.body !== undefined ? input.body : null);
    if (rawBody !== null && rawBody !== undefined) {
      if (Buffer.isBuffer(rawBody)) bodyBase64 = rawBody.toString('base64');
      else if (ArrayBuffer.isView(rawBody)) bodyBase64 = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).toString('base64');
      else if (rawBody instanceof ArrayBuffer) bodyBase64 = Buffer.from(rawBody).toString('base64');
      else bodyBase64 = Buffer.from(String(rawBody), 'utf8').toString('base64');
    }
    const redirect = (init && (init.redirect === 'manual' || init.redirect === 'error')) ? init.redirect : 'follow';
    pendingFetches.set(id, {
      resolve(res) {
        const hdrMap = new Map(Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
        const buf = Buffer.from(res.bodyBase64 || '', 'base64');
        resolve({
          ok: Boolean(res.ok), status: Number(res.status || 500), statusText: String(res.statusText || ''),
          url: String(res.url || urlStr), redirected: Boolean(res.redirected),
          headers: { get: (n) => hdrMap.get(String(n).toLowerCase()) ?? null, has: (n) => hdrMap.has(String(n).toLowerCase()), forEach: (cb) => hdrMap.forEach((v, k) => cb(v, k)), entries: () => hdrMap.entries() },
          async text() { return buf.toString('utf8'); },
          async json() { return JSON.parse(buf.toString('utf8')); },
          async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
          async bytes() { return new Uint8Array(buf); },
        });
      },
      reject,
    });
    writeFrame({ type: 'fetch_req', id, url: urlStr, method, headers: outHeaders, bodyBase64, redirect });
  });
}

function extractHeadersAndCookies(rawHeadersObj) {
  const outHeaders = {}, setCookies = [];
  if (!rawHeadersObj) return { outHeaders, setCookies };
  if (typeof rawHeadersObj.getSetCookie === 'function') {
    for (const c of rawHeadersObj.getSetCookie()) setCookies.push(String(c));
  }
  if (typeof rawHeadersObj.forEach === 'function') {
    rawHeadersObj.forEach((v, k) => {
      const lk = String(k).toLowerCase();
      if (lk === 'set-cookie') { if (setCookies.length === 0) setCookies.push(String(v)); }
      else outHeaders[lk] = String(v);
    });
  } else if (typeof rawHeadersObj === 'object') {
    for (const [k, v] of Object.entries(rawHeadersObj)) {
      const lk = String(k).toLowerCase();
      if (lk === 'set-cookie') {
        if (Array.isArray(v)) { for (const item of v) if (item !== undefined) setCookies.push(String(item)); }
        else if (v !== undefined) setCookies.push(String(v));
      } else if (v !== undefined) outHeaders[lk] = String(v);
    }
  }
  return { outHeaders, setCookies };
}

const isStreamLikeBody = (body) => Boolean(body && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array) && (typeof body.getReader === 'function' || typeof body[Symbol.asyncIterator] === 'function'));
const toSseChunkBuffer = (chunk) => Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from('data: ' + JSON.stringify(chunk) + '\\n\\n', 'utf8');

async function pipeStreamToSse(streamBody, emitChunk) {
  if (typeof streamBody.getReader === 'function') {
    const reader = streamBody.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      emitChunk(toSseChunkBuffer(value));
    }
  } else {
    for await (const chunk of streamBody) emitChunk(toSseChunkBuffer(chunk));
  }
}

async function runTask(initMsg) {
  let dbInstance = null, sseStarted = false, sseEnded = false, sseBytes = 0;
  function loadSqliteCtor() {
    const loaded = require('/sandbox/node_modules/better-sqlite3/lib/index.js');
    return typeof loaded === 'function' ? loaded : loaded.default;
  }
  function initializeRwDb(dbInstance) {
    dbInstance.unsafeMode(false);
    // Concurrent first opens (also after restore) can return SQLITE_BUSY
    // immediately on the journal lock upgrade, ignoring busy_timeout.
    // Wait only in this isolated child, before executing ANY handler SQL.
    const deadline = performance.now() + 3000;
    let waitCell;
    for (;;) {
      try {
        dbInstance.pragma('journal_mode = WAL');
        break;
      } catch (err) {
        const left = deadline - performance.now();
        if (err?.code !== 'SQLITE_BUSY' || left <= 0) throw err;
        waitCell ??= new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(waitCell, 0, 0, Math.min(20, left));
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw err;
        dbInstance.pragma('busy_timeout = ' + remaining);
      }
    }
    dbInstance.pragma('foreign_keys = ON');
    dbInstance.pragma('busy_timeout = 3000');
    const ps = Number(dbInstance.pragma('page_size', { simple: true }));
    const effectiveMaxPages =
      Number.isFinite(ps) && ps > 0
        ? Math.max(1, Math.min(${SITE_DB_MAX_PAGE_COUNT}, Math.floor(${SITE_DB_MAX_DATA_BYTES} / ps)))
        : ${SITE_DB_MAX_PAGE_COUNT};
    dbInstance.pragma('max_page_count = ' + effectiveMaxPages);
  }
  function getRwDb() {
    if (dbInstance) return dbInstance;
    const Ctor = loadSqliteCtor();
    const db = new Ctor('/site/data/site.db', { timeout: 3000 });
    try {
      initializeRwDb(db);
      dbInstance = db;
    } catch (err) {
      db.close();
      throw err;
    }
    return dbInstance;
  }
  const startSse = (status, headers, setCookies) => {
    if (sseStarted) return;
    sseStarted = true;
    writeFrame({ type: 'sse_start', status: status || 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', ...(headers || {}) }, setCookies: setCookies || [] });
  };
  const emitSseChunk = (buf) => {
    if (sseEnded || !buf || buf.length === 0) return;
    sseBytes += buf.length;
    if (sseBytes > initMsg.maxResponseBytes) throw new Error('SSE response exceeded size limit');
    writeFrame({ type: 'sse_chunk', dataBase64: buf.toString('base64') });
  };
  const endSse = () => { if (!sseStarted || sseEnded) return; sseEnded = true; writeFrame({ type: 'sse_end' }); };

  try {
    if (initMsg.mode === 'probe') {
      let sqliteOk = false;
      const probePath = '/tmp/oc-health-probe.db';
      try {
        const Ctor = loadSqliteCtor();
        const pdb = new Ctor(probePath, { timeout: 2000 });
        pdb.pragma('journal_mode = WAL');
        const row = pdb.prepare('SELECT 1 AS ok').get();
        sqliteOk = Boolean(row && row.ok === 1);
        pdb.close();
      } finally {
        for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(probePath + suf); } catch {} }
      }
      writeFrame({ type: 'result', payload: { sandboxOk: true, sqliteOk } });
      process.exit(0);
    }

    if (initMsg.mode === 'db-inspect') {
      const Ctor = loadSqliteCtor();
      dbInstance = new Ctor('/site/data/site.db', { readonly: true, fileMustExist: true, timeout: 3000 });
      dbInstance.pragma('query_only = ON');
      const limit = Math.max(1, Math.min(MAX_INSPECT_LIMIT, Math.trunc(initMsg.limit || 100)));
      const rawTables = dbInstance.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC").all();
      const tables = rawTables.map((t) => ({ name: t.name, rowCount: Number(((dbInstance.prepare('SELECT COUNT(*) AS cnt FROM ' + quoteIdent(t.name)).get()) || {}).cnt || 0) }));
      const selectedTable = initMsg.table && tables.some((t) => t.name === initMsg.table) ? initMsg.table : (tables[0] ? tables[0].name : null);
      if (!selectedTable) {
        writeFrame({ type: 'result', payload: { connected: true, hasDatabaseFile: true, sizeBytes: initMsg.sizeBytes, tables, selectedTable: null, columns: [], rows: [], truncated: false } });
        process.exit(0);
      }
      const columns = dbInstance.prepare('PRAGMA table_info(' + quoteIdent(selectedTable) + ')').all().map((c) => ({ name: c.name, type: c.type || 'TEXT', pk: Number(c.pk || 0) > 0, notnull: Number(c.notnull || 0) > 0 }));
      let stmt;
      try { stmt = dbInstance.prepare('SELECT * FROM ' + quoteIdent(selectedTable) + ' ORDER BY rowid DESC LIMIT ?'); }
      catch { stmt = dbInstance.prepare('SELECT * FROM ' + quoteIdent(selectedTable) + ' LIMIT ?'); }
      const { rows, truncated } = iterateBoundedRows(stmt, [limit], limit);
      writeFrame({ type: 'result', payload: { connected: true, hasDatabaseFile: true, sizeBytes: initMsg.sizeBytes, tables, selectedTable, columns, rows, truncated } });
      process.exit(0);
    }

    if (initMsg.mode === 'db-sql') {
      const trimmed = String(initMsg.sql || '').trim();
      const params = Array.isArray(initMsg.params) ? initMsg.params : [];
      const maxRows = Math.max(1, Math.min(MAX_SQL_ROWS, Math.trunc(initMsg.limit || MAX_SQL_ROWS)));
      if (initMsg.readOnly) {
        assertReadOnlySqlChild(trimmed);
        const Ctor = loadSqliteCtor();
        dbInstance = new Ctor('/site/data/site.db', { readonly: true, fileMustExist: true, timeout: 3000 });
        dbInstance.pragma('query_only = ON');
        const stmt = dbInstance.prepare(trimmed);
        if (!stmt.reader) throw new Error('SQL_READONLY_VIOLATION: statement is not a read-only query');
        const { rows, truncated } = iterateBoundedRows(stmt, params, maxRows);
        writeFrame({ type: 'result', payload: { columns: stmt.columns().map((c) => c.name), rows, rowCount: rows.length, changes: 0, lastInsertRowid: null, truncated } });
        process.exit(0);
      }
      assertSafeSqlChild(trimmed);
      const db = getRwDb();
      if (params.length > 0 || /^\\s*(?:SELECT|WITH|PRAGMA|EXPLAIN)\\b/i.test(trimmed)) {
        const stmt = db.prepare(trimmed);
        if (stmt.reader) {
          const { rows, truncated } = iterateBoundedRows(stmt, params, maxRows);
          writeFrame({ type: 'result', payload: { columns: stmt.columns().map((c) => c.name), rows, rowCount: rows.length, changes: 0, lastInsertRowid: null, truncated } });
          process.exit(0);
        }
        const info = stmt.run(...params);
        writeFrame({ type: 'result', payload: { columns: [], rows: [], rowCount: 0, changes: info.changes, lastInsertRowid: typeof info.lastInsertRowid === 'bigint' ? info.lastInsertRowid.toString() : info.lastInsertRowid, truncated: false } });
        process.exit(0);
      }
      db.exec(trimmed);
      writeFrame({ type: 'result', payload: { columns: [], rows: [], rowCount: 0, changes: 0, lastInsertRowid: null, truncated: false } });
      process.exit(0);
    }

    if (initMsg.mode === 'db-backup') {
      const maxBackupBytes = Number(initMsg.maxBackupBytes) || ${SITE_DB_MAX_BACKUP_BYTES};
      const maxBackupMiB = Math.max(1, Math.round(maxBackupBytes / (1024 * 1024)));
      let st;
      try { st = fs.lstatSync('/site/data/site.db'); } catch (err) {
        if (err && err.code === 'ENOENT') { writeFrame({ type: 'db_backup_missing' }); process.exit(0); }
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) { writeFrame({ type: 'db_backup_missing' }); process.exit(0); }
      const tmpBackupPath = '/tmp/oc-site-backup.sqlite';
      let fd = -1;
      try {
        const Ctor = loadSqliteCtor();
        try {
          dbInstance = new Ctor('/site/data/site.db', { readonly: true, fileMustExist: true, timeout: 5000 });
        } catch (err) {
          const msg = String((err && err.message) || '');
          if (err && (err.code === 'SQLITE_CANTOPEN' || msg.includes('SQLITE_CANTOPEN'))) {
            writeFrame({ type: 'db_backup_missing' });
            process.exit(0);
          }
          throw err;
        }
        await dbInstance.backup(tmpBackupPath);
        dbInstance.close();
        dbInstance = null;
        const bakStat = fs.statSync(tmpBackupPath);
        if (bakStat.size > maxBackupBytes) {
          writeFrame({ type: 'error', code: 'BACKUP_TOO_LARGE', message: '站点数据库备份超出 ' + maxBackupMiB + ' MiB 大小限制' });
          process.exit(0);
        }
        fd = fs.openSync(tmpBackupPath, 'r');
        const chunkBuf = Buffer.allocUnsafe(256 * 1024);
        let totalSent = 0;
        while (true) {
          const n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
          if (n <= 0) break;
          totalSent += n;
          if (totalSent > maxBackupBytes) {
            writeFrame({ type: 'error', code: 'BACKUP_TOO_LARGE', message: '站点数据库备份超出 ' + maxBackupMiB + ' MiB 大小限制' });
            process.exit(0);
          }
          writeFrame({ type: 'db_backup_chunk', dataBase64: chunkBuf.subarray(0, n).toString('base64') });
        }
        writeFrame({ type: 'db_backup_end' });
        process.exit(0);
      } finally {
        if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
        if (dbInstance) { try { dbInstance.close(); } catch {} dbInstance = null; }
        for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpBackupPath + suf); } catch {} }
      }
    }

    if (initMsg.mode === 'db-restore') {
      const maxBackupBytes = Number(initMsg.maxBackupBytes) || ${SITE_DB_MAX_BACKUP_BYTES};
      const maxDataBytes = Math.min(maxBackupBytes, Number(initMsg.maxDataBytes) || ${SITE_DB_MAX_DATA_BYTES});
      const maxPageCount = Number(initMsg.maxPageCount) || ${SITE_DB_MAX_PAGE_COUNT};
      const uploadPath = '/site/data/upload.sqlite', cleanPath = '/site/data/site.db';
      let st;
      try { st = fs.lstatSync(uploadPath); } catch {
        writeFrame({ type: 'error', code: 'INVALID_SQLITE', message: '未找到待恢复的数据库上传文件' }); process.exit(0);
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size < 100 || st.size > maxBackupBytes) {
        const over = st.size > maxBackupBytes;
        writeFrame({ type: 'error', code: over ? 'BACKUP_TOO_LARGE' : 'INVALID_SQLITE', message: over ? '备份文件超出大小限制' : '无效的 SQLite 备份文件' });
        process.exit(0);
      }
      const hdr = Buffer.alloc(16), rfd = fs.openSync(uploadPath, 'r');
      try { fs.readSync(rfd, hdr, 0, 16, 0); } finally { fs.closeSync(rfd); }
      if (!hdr.equals(Buffer.from('SQLite format 3\\0', 'ascii'))) {
        writeFrame({ type: 'error', code: 'INVALID_SQLITE', message: '文件头魔数校验失败：非标准 SQLite 3 数据库' });
        process.exit(0);
      }
      try {
        const Ctor = loadSqliteCtor();
        dbInstance = new Ctor(uploadPath, { readonly: true, fileMustExist: true, timeout: 5000 });
        dbInstance.pragma('query_only = ON');
        const pageCount = Number(dbInstance.pragma('page_count', { simple: true }));
        const pageSize = Number(dbInstance.pragma('page_size', { simple: true }));
        if (!Number.isFinite(pageCount) || pageCount < 0 || pageCount > maxPageCount || (Number.isFinite(pageSize) && pageCount * pageSize > maxDataBytes)) {
          writeFrame({ type: 'error', code: 'DB_TOO_LARGE', message: '数据库容量超过单站上限（最大 ' + Math.max(1, Math.round(maxDataBytes / (1024 * 1024))) + ' MiB / ' + maxPageCount + ' 页）' });
          process.exit(0);
        }
        const qc = dbInstance.pragma('quick_check(1)');
        const qcVal = Array.isArray(qc) && qc.length === 1 && qc[0] && typeof qc[0] === 'object' ? String(Object.values(qc[0])[0] || '').toLowerCase() : '';
        if (qcVal !== 'ok') {
          writeFrame({ type: 'error', code: 'DB_CORRUPT', message: '数据库完整性校验失败（文件可能已损坏）' });
          process.exit(0);
        }
        const tableCount = Number(((dbInstance.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get()) || {}).cnt || 0);
        await dbInstance.backup(cleanPath);
        dbInstance.close(); dbInstance = null;
        const cleanSt = fs.lstatSync(cleanPath);
        if (cleanSt.isSymbolicLink() || !cleanSt.isFile() || cleanSt.size > maxDataBytes) {
          writeFrame({ type: 'error', code: 'BACKUP_TOO_LARGE', message: '恢复导出后的数据库超出单站大小限制' });
          process.exit(0);
        }
        for (const suf of ['-wal', '-shm', '-journal']) { try { fs.unlinkSync(cleanPath + suf); } catch {} }
        writeFrame({ type: 'result', payload: { ok: true, sizeBytes: cleanSt.size, pageCount, tableCount } });
        process.exit(0);
      } catch (err) {
        writeFrame({ type: 'error', code: 'DB_CORRUPT', message: '无效或损坏的 SQLite 数据库: ' + String((err && err.message) || '校验失败') });
        process.exit(0);
      }
    }

    globalThis.fetch = sandboxFetch;
    const unwrapParams = (p) => (p.length === 1 && Array.isArray(p[0]) ? p[0] : p);
    const dbHelper = {
      exec(sql) { assertSafeSqlChild(sql); getRwDb().exec(sql); },
      query(sql, ...params) { assertSafeSqlChild(sql); return getRwDb().prepare(sql).all(...unwrapParams(params)); },
      all(sql, ...params) { assertSafeSqlChild(sql); return getRwDb().prepare(sql).all(...unwrapParams(params)); },
      get(sql, ...params) { assertSafeSqlChild(sql); return getRwDb().prepare(sql).get(...unwrapParams(params)); },
      run(sql, ...params) {
        assertSafeSqlChild(sql);
        const info = getRwDb().prepare(sql).run(...unwrapParams(params));
        return { changes: info.changes, lastInsertRowid: typeof info.lastInsertRowid === 'bigint' ? info.lastInsertRowid.toString() : info.lastInsertRowid };
      },
    };
    const aiHelper = {
      chat(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const reqAuth = String((initMsg.headers && initMsg.headers.authorization) || '');
        const fallbackTok = reqAuth.toLowerCase().startsWith('bearer ') ? reqAuth.slice(7).trim() : '';
        const visitorToken = typeof cfg.visitorToken === 'string' && cfg.visitorToken.trim() ? cfg.visitorToken.trim() : fallbackTok;
        const stream = Boolean(cfg.stream);
        const body = { messages: Array.isArray(cfg.messages) ? cfg.messages : [], ...(typeof cfg.model === 'string' && cfg.model ? { model: cfg.model } : {}), ...(typeof cfg.temperature === 'number' ? { temperature: cfg.temperature } : {}), ...(typeof cfg.max_tokens === 'number' ? { max_tokens: cfg.max_tokens } : {}), ...(typeof cfg.max_completion_tokens === 'number' ? { max_completion_tokens: cfg.max_completion_tokens } : {}), ...(cfg.thinking !== undefined ? { thinking: cfg.thinking } : {}), ...(typeof cfg.reasoning_effort === 'string' && cfg.reasoning_effort ? { reasoning_effort: cfg.reasoning_effort } : {}), stream };
        return new Promise((resolve, reject) => {
          const id = ++fetchSeq;
          if (stream) {
            pendingAiCalls.set(id, { resolve, reject, queue: createAsyncChunkQueue() });
          } else {
            pendingAiCalls.set(id, {
              resolve(res) {
                const raw = Buffer.from(res.bodyBase64 || '', 'base64').toString('utf8');
                if (res.status >= 400) { reject(new Error('AI_HTTP_' + res.status + ': ' + raw.slice(0, 300))); return; }
                try { resolve(JSON.parse(raw)); } catch { resolve({ text: raw }); }
              },
              reject,
            });
          }
          writeFrame({ type: 'ai_chat_req', id, visitorToken, body, stream });
        });
      },
    };
    const callSitePay = (op, payload) => {
      return new Promise((resolve, reject) => {
        const id = ++fetchSeq;
        pendingPayCalls.set(id, {
          resolve(res) {
            const raw = Buffer.from(res.bodyBase64 || '', 'base64').toString('utf8');
            let parsed = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch {}
            if (res.status >= 400) {
              const errCode = (parsed && parsed.error && parsed.error.code) || ('PAY_HTTP_' + res.status);
              const errMsg = (parsed && parsed.error && parsed.error.message) || raw.slice(0, 300) || ('Site pay request failed (' + res.status + ')');
              const err = new Error(errCode + ': ' + errMsg);
              err.status = res.status;
              err.code = errCode;
              reject(err);
              return;
            }
            resolve(parsed !== null ? parsed : { raw });
          },
          reject,
        });
        writeFrame({ type: 'pay_req', id, op, payload: payload || {} });
      });
    };
    const payHelper = {
      createOrder(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const payload = {
          ...(typeof cfg.sku === 'string' && cfg.sku ? { sku: cfg.sku } : {}),
          title: typeof cfg.title === 'string' ? cfg.title : '',
          amountCents: cfg.amountCents,
          ...(typeof cfg.returnUrl === 'string' && cfg.returnUrl ? { returnUrl: cfg.returnUrl } : {}),
          ...(cfg.metadata && typeof cfg.metadata === 'object' && !Array.isArray(cfg.metadata) ? { metadata: cfg.metadata } : {}),
          ...(cfg.scene === 'native' || cfg.scene === 'h5' ? { scene: cfg.scene } : {}),
        };
        return callSitePay('createOrder', payload);
      },
      getOrder(orderNo) {
        return callSitePay('getOrder', { orderNo: String(orderNo ?? '').trim() });
      },
      listOrders(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const payload = {
          ...(typeof cfg.buyerSub === 'string' && cfg.buyerSub ? { buyerSub: cfg.buyerSub } : {}),
          ...(typeof cfg.sku === 'string' && cfg.sku ? { sku: cfg.sku } : {}),
          ...(typeof cfg.status === 'string' && cfg.status ? { status: cfg.status } : {}),
          ...(typeof cfg.limit === 'number' && Number.isFinite(cfg.limit) ? { limit: cfg.limit } : {}),
        };
        return callSitePay('listOrders', payload);
      },
    };
    const callSitePg = (op, payload) => {
      return new Promise((resolve, reject) => {
        const id = ++fetchSeq;
        pendingPgCalls.set(id, {
          resolve(res) {
            const raw = Buffer.from(res.bodyBase64 || '', 'base64').toString('utf8');
            let parsed = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch {}
            if (res.status >= 400) {
              const errCode = (parsed && parsed.error && parsed.error.code) || ('PG_HTTP_' + res.status);
              const errMsg = (parsed && parsed.error && parsed.error.message) || raw.slice(0, 300) || ('Site PG request failed (' + res.status + ')');
              const err = new Error(errCode + ': ' + errMsg);
              err.status = res.status;
              err.code = errCode;
              reject(err);
              return;
            }
            resolve(parsed !== null ? parsed : { raw });
          },
          reject,
        });
        writeFrame({ type: 'pg_req', id, op, payload: payload || {} });
      });
    };
    const pgHelper = {
      query(sql, params, opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        return callSitePg('query', {
          sql: String(sql ?? ''),
          ...(Array.isArray(params) ? { params } : {}),
          ...(typeof cfg.timeoutMs === 'number' ? { timeoutMs: cfg.timeoutMs } : {}),
          ...(typeof cfg.maxRows === 'number' ? { maxRows: cfg.maxRows } : {}),
        });
      },
      tx(statements, opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        return callSitePg('tx', {
          statements: Array.isArray(statements) ? statements : [],
          ...(typeof cfg.timeoutMs === 'number' ? { timeoutMs: cfg.timeoutMs } : {}),
          ...(typeof cfg.maxRows === 'number' ? { maxRows: cfg.maxRows } : {}),
        });
      },
    };
    function createSseHelper(arg) {
      const isFn = typeof arg === 'function', isIter = isStreamLikeBody(arg);
      const optHeaders = !isFn && !isIter && arg && typeof arg === 'object' && arg.headers ? arg.headers : {};
      const optStatus = !isFn && !isIter && arg && typeof arg === 'object' && typeof arg.status === 'number' ? arg.status : 200;
      const { outHeaders, setCookies } = extractHeadersAndCookies(optHeaders);
      startSse(optStatus, outHeaders, setCookies);
      const send = (data, event, id) => {
        let ev = event, evId = id, evRetry, payloadData = data;
        if (event === undefined && id === undefined && data !== null && typeof data === 'object' && !Array.isArray(data) && !Buffer.isBuffer(data) && !(data instanceof Uint8Array) && typeof data.event === 'string' && 'data' in data) {
          ev = data.event;
          evId = data.id;
          evRetry = data.retry;
          payloadData = data.data;
        } else if (id === undefined && event !== undefined && typeof data === 'string' && typeof event !== 'string') {
          ev = data;
          payloadData = event;
        }
        let frame = '';
        if (evId !== undefined && evId !== null) frame += 'id: ' + String(evId).replace(/[\\r\\n]/g, '') + '\\n';
        if (ev) frame += 'event: ' + String(ev).replace(/[\\r\\n]/g, '') + '\\n';
        if (evRetry !== undefined && evRetry !== null) frame += 'retry: ' + String(evRetry).replace(/[\\r\\n]/g, '') + '\\n';
        const payload = payloadData === undefined ? '' : typeof payloadData === 'string' ? payloadData : JSON.stringify(payloadData);
        for (const line of String(payload).split(/\\r?\\n/)) frame += 'data: ' + line + '\\n';
        emitSseChunk(Buffer.from(frame + '\\n', 'utf8'));
      };
      const streamObj = { __ocSseStream: true, send, write(raw) { emitSseChunk(toSseChunkBuffer(raw)); }, comment(text) { emitSseChunk(Buffer.from(': ' + String(text ?? '').replace(/[\\r\\n]/g, ' ') + '\\n\\n', 'utf8')); }, close() { endSse(); }, end() { endSse(); } };
      if (isFn) return Promise.resolve(arg(send, () => endSse(), streamObj)).then(() => { endSse(); return streamObj; });
      if (isIter) return pipeStreamToSse(arg, emitSseChunk).then(() => { endSse(); return streamObj; });
      return streamObj;
    }

    const rawBody = Buffer.from(initMsg.bodyBase64 || '', 'base64');
    const mod = await import(pathToFileURL('/site/server/' + path.basename(initMsg.entryBasename)).href + '?v=' + String(initMsg.revision));
    if (mod && mod.config && typeof mod.config === 'object' && typeof mod.config.timeoutMs === 'number' && Number.isFinite(mod.config.timeoutMs)) {
      writeFrame({ type: 'config', timeoutMs: mod.config.timeoutMs });
    }
    const fn = typeof mod.default === 'function' ? mod.default : typeof mod.handler === 'function' ? mod.handler : null;
    if (!fn) {
      writeFrame({ type: 'result', status: 500, headers: { 'content-type': 'application/json; charset=utf-8' }, setCookies: [], bodyBase64: Buffer.from(JSON.stringify({ error: 'API entrypoint must export default function(ctx)' })).toString('base64') });
      process.exit(0);
    }
    const ctx = {
      req: { method: initMsg.method, url: initMsg.url, pathname: initMsg.pathname, query: initMsg.query, headers: initMsg.headers, body: rawBody, text() { return rawBody.toString('utf8'); }, json() { return rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null; } },
      site: Object.freeze({ slug: initMsg.slug || '', revision: initMsg.revision }),
      env: Object.freeze({ ...(initMsg.env || {}) }),
      db: dbHelper, pg: pgHelper, ai: aiHelper, pay: payHelper, sse: createSseHelper,
      json(data, status = 200, headers = {}) { return { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers }, body: JSON.stringify(data) }; },
      text(str, status = 200, headers = {}) { return { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers }, body: String(str ?? '') }; },
    };
    const result = fn.length >= 2 ? await fn(ctx.req, ctx) : await fn(ctx);
    if (sseStarted) { endSse(); process.exit(0); }

    let outStatus = 200, outHeaders = { 'content-type': 'application/json; charset=utf-8' }, setCookies = [], outBuf = Buffer.alloc(0);
    if (result && typeof result === 'object' && typeof result.arrayBuffer === 'function' && typeof result.status === 'number') {
      outStatus = result.status;
      ({ outHeaders, setCookies } = extractHeadersAndCookies(result.headers));
      if (String(outHeaders['content-type'] || '').toLowerCase().includes('text/event-stream') && isStreamLikeBody(result.body)) {
        startSse(outStatus, outHeaders, setCookies);
        await pipeStreamToSse(result.body, emitSseChunk);
        endSse(); process.exit(0);
      }
      outBuf = Buffer.from(await result.arrayBuffer());
    } else if (result && typeof result === 'object' && ('status' in result || 'body' in result || 'headers' in result)) {
      outStatus = typeof result.status === 'number' ? result.status : 200;
      if (result.headers && typeof result.headers === 'object') ({ outHeaders, setCookies } = extractHeadersAndCookies(result.headers));
      if (String(outHeaders['content-type'] || '').toLowerCase().includes('text/event-stream') && isStreamLikeBody(result.body)) {
        startSse(outStatus, outHeaders, setCookies);
        await pipeStreamToSse(result.body, emitSseChunk);
        endSse(); process.exit(0);
      }
      if (Buffer.isBuffer(result.body)) outBuf = result.body;
      else if (typeof result.body === 'string') outBuf = Buffer.from(result.body, 'utf8');
      else if (result.body !== undefined) outBuf = Buffer.from(JSON.stringify(result.body), 'utf8');
    } else if (result !== undefined) {
      outBuf = Buffer.from(JSON.stringify(result), 'utf8');
    }
    if (outBuf.length > initMsg.maxResponseBytes) {
      writeFrame({ type: 'result', status: 502, headers: { 'content-type': 'application/json; charset=utf-8' }, setCookies: [], bodyBase64: Buffer.from(JSON.stringify({ error: 'API response exceeded size limit' })).toString('base64') });
      process.exit(0);
    }
    writeFrame({ type: 'result', status: outStatus, headers: outHeaders, setCookies, bodyBase64: outBuf.toString('base64') });
    process.exit(0);
  } catch (err) {
    const msg = (err && err.message) || 'Sandbox task failed';
    if (sseStarted) {
      try { emitSseChunk(Buffer.from('event: error\\ndata: ' + JSON.stringify({ error: msg }) + '\\n\\n', 'utf8')); } catch {}
      try { endSse(); } catch {}
      process.exit(0);
    }
    try { writeFrame({ type: 'error', message: msg }); } catch {}
    process.exit(1);
  } finally {
    if (dbInstance) { try { dbInstance.close(); } catch {} }
  }
}
`
