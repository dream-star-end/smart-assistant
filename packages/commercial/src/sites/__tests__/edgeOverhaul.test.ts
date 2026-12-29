import assert from 'node:assert/strict'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rootLogger } from '../../logging/logger.js'
import { EdgeAnalyticsStore, isBotUserAgent } from '../edgeAnalytics.js'
import {
  createHttpSitesEdgeClient,
  proxyControlPlaneStreamingPost,
  type SitesEdgeClient,
} from '../edgeClient.js'
import { resetEdgeHealthCacheForTest, resolveControlPlaneOriginForSlug, setPublicSiteSecurityHeaders } from '../edgeHealthAndDbBackup.js'
import { EdgeLogsRing, redactLogMessage } from '../edgeLogsRing.js'
import { EdgeRealtimeHub, REALTIME_MAX_WRITE_BUFFER_BYTES } from '../edgeRealtimeHub.js'
import {
  EdgeSandboxAdmission,
  PER_SITE_MAX_CONCURRENT,
  PER_SITE_MAX_QUEUE,
  SANDBOX_SPAWN_ENV,
  buildBwrapArgs,
  cleanupSiteDataExtras,
  ensureSandboxDataDirWritable,
  resolveBetterSqliteModulePath,
  resolveBwrapBinary,
} from '../edgeSandbox.js'
import { buildSandboxSpawnSpec, createSandboxIpcSession } from '../edgeSandboxHelpers.js'
import { createSitesEdgeServer } from '../edgeServer.js'
import {
  SITE_DB_MAX_BACKUP_BYTES,
  SITE_DB_MAX_DATA_BYTES,
  SITE_DB_MAX_PAGE_COUNT,
  assertReadOnlySiteSql,
  assertSafeSiteSql,
  isInternalCronApiPath,
  resolveRouteDefaultTimeoutMs,
  sanitizeSiteSetCookies,
  stripPlatformCookies,
} from '../edgeSharedTypes.js'
import { SANDBOX_CHILD_SCRIPT, applySiteApiResponseHeaders, formatSseFrame as formatEdgeSseFrame } from '../edgeSseStream.js'
import { SitesError, encodeSiteBundle, hashSitePassword, normalizeRelativeAssetPath, validateEnvVarKey } from '../types.js'

test('site env templates and app database URLs are allowed, real secrets and runtime keys are not', () => {
  assert.equal(validateEnvVarKey('DATABASE_URL'), 'DATABASE_URL')
  for (const key of ['NODE_OPTIONS', 'OC_SITES_EDGE_SECRET']) assert.throws(() => validateEnvVarKey(key), SitesError)
  for (const path of ['.env.example', 'web/.env.sample', '.env.template']) {
    assert.equal(normalizeRelativeAssetPath(path), path)
  }
  for (const path of ['.env', 'web/.env.local', '.env.production', '.env.sample.bak']) {
    assert.throws(() => normalizeRelativeAssetPath(path), SitesError)
  }
})

test('public pages, API and SSE preserve opener for OAuth popups', () => {
  const headers = new Map<string, string>()
  const res = {
    setHeader: (k: string, v: string) => headers.set(k, v),
    hasHeader: (k: string) => headers.has(k),
  } as unknown as ServerResponse
  setPublicSiteSecurityHeaders(res)
  assert.equal(headers.get('Cross-Origin-Opener-Policy'), 'same-origin-allow-popups')
  for (const isSse of [false, true]) {
    headers.clear()
    applySiteApiResponseHeaders(res, { status: 200, headers: {}, setCookies: [] },
      { isProtected: false, isHttps: true, noIndex: false, isSse })
    assert.equal(headers.get('Cross-Origin-Opener-Policy'), 'same-origin-allow-popups')
  }
})

test('concurrent edge requests keep origins isolated and observe edits and deletion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'site-origins-'))
  t.after(() => {
    resetEdgeHealthCacheForTest()
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'control-origins.json')
  const fallback = 'https://default.example'
  const origin = (slug: string) => resolveControlPlaneOriginForSlug(dir, fallback, slug)
  assert.equal(await origin('shop'), fallback)
  writeFileSync(file, JSON.stringify({ Shop: 'https://one.example/', other: 'https://two.example', bad: 'javascript:void(0)' }))
  assert.deepEqual(await Promise.all(['shop', 'other', 'bad', 'absent'].map(origin)),
    ['https://one.example', 'https://two.example', fallback, fallback])
  writeFileSync(file, JSON.stringify({ shop: 'https://new.example' }))
  assert.deepEqual(await Promise.all(['shop', 'other'].map(origin)), ['https://new.example', fallback])
  rmSync(file)
  assert.equal(await origin('shop'), fallback)
})

test('edge cleanup: a missing directory is benign, unexpected errors are observable without file names', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'site-cleanup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const warn = t.mock.method(rootLogger, 'warn', () => {})
  cleanupSiteDataExtras(join(dir, 'already-removed'))
  writeFileSync(join(dir, 'site.db'), 'preserve')
  writeFileSync(join(dir, 'remove-me'), 'temp')
  cleanupSiteDataExtras(dir)
  assert.equal(readFileSync(join(dir, 'site.db'), 'utf8'), 'preserve')
  assert.throws(() => lstatSync(join(dir, 'remove-me')), { code: 'ENOENT' })
  assert.equal(warn.mock.callCount(), 0)

  cleanupSiteDataExtras(join(dir, 'private-name\0bad'))
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ['sites_edge_cleanup_failed', { operation: 'site_data', code: 'OTHER' }],
  ])
})

test('edge cleanup: SSE close races are quiet; unexpected callback failures leave the streamed result intact', (t) => {
  const warn = t.mock.method(rootLogger, 'warn', () => {})
  for (const code of ['EPIPE', 'ECONNRESET', 'private-error-code']) {
    const session = createSandboxIpcSession({
      slug: 'test-site', mode: 'api', startedAt: 0, initialDeadlineMs: 10_000,
      maxFrameBytes: 1024, maxResponseBytes: 1024, allowPrivateFetch: false,
      fetchAbortSignal: new AbortController().signal, isSettled: () => false,
      scheduleTimeout: () => {}, finishResolve: () => {}, finishReject: err => { throw err },
      sendToChild: () => {}, executeAiChat: () => {}, executeFetch: async () => { throw new Error('unused') },
      sseCallbacks: {
        onStart() {}, onChunk() {},
        onEnd() { throw Object.assign(new Error('private callback payload'), { code }) },
      },
    })
    const frame = Buffer.from(JSON.stringify({ type: 'sse_start', status: 202 }))
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(frame.length)
    session.onData(Buffer.concat([prefix, frame]))
    assert.deepEqual(session.getActiveSseFallback(), {
      status: 202, headers: {}, setCookies: [], body: Buffer.alloc(0), streamed: true,
    })
  }
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ['sites_edge_cleanup_failed', { operation: 'sse_end', code: 'OTHER' }],
  ])
})

test('edge cleanup: bad metadata reports an incomplete startup scan without logging site data', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'site-scan-'))
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }))
  const dir = join(dataRoot, 'sites', 'private-name')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), 'private malformed metadata')
  const warn = t.mock.method(rootLogger, 'warn', () => {})
  const server = createSitesEdgeServer({ dataRoot, baseDomain: 'example.test', secret: 'x'.repeat(32) })
  await server.close()
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [['sites_edge_domain_scan_incomplete']])
})

test('sandbox admits 16 fetches and 64 PG queries, then rejects each independently', () => {
  const errors: unknown[] = []
  let fetches = 0
  let queries = 0
  const session = createSandboxIpcSession({
    slug: 'quota-test', mode: 'api', startedAt: Date.now(), initialDeadlineMs: Date.now() + 15_000,
    maxFrameBytes: 1024, maxResponseBytes: 1024, allowPrivateFetch: false,
    edgeSecret: 'test', siteId: '1', controlPlaneOrigin: 'https://example.org',
    fetchAbortSignal: new AbortController().signal, isSettled: () => false,
    scheduleTimeout: () => {}, finishResolve: () => {}, finishReject: err => { throw err },
    sendToChild: frame => { if (frame.error) errors.push(frame.error) },
    executeAiChat: () => {},
    executeFetch: async ({ url }) => {
      fetches += 1
      return { ok: true, status: 200, statusText: 'OK', url, redirected: false, headers: {}, bodyBase64: '' }
    },
    executeSitePg: () => { queries += 1 },
  })
  for (const [type, count] of [['fetch_req', 17], ['pg_req', 65]] as const) {
    for (let id = 1; id <= count; id++) {
      const raw = Buffer.from(JSON.stringify({ type, id, op: 'query', sql: 'SELECT 1', url: 'https://example.org' }))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(raw.length)
      session.onData(Buffer.concat([size, raw]))
    }
  }
  assert.equal(fetches, 16)
  assert.equal(queries, 64)
  assert.deepEqual(errors, ['FETCH_QUOTA_EXCEEDED: max 16 outbound requests per API call',
    'PG_QUOTA_EXCEEDED: max 64 queries per API call'])
})

const invalidPragmas = [
  'PRAGMA "main".synchronous = OFF',
  'PRAGMA "synchronous" = OFF',
  'PRAGMA [synchronous] = OFF',
  'PRAGMA [user_version] = 999',
  'PRAGMA `user_version` = 999',
  'PRAGMA temp.user_version',
  'PRAGMA main . synchronous /* comment */ (OFF)',
  'PRAGMA main.user_version; PRAGMA [user_version] = 999',
]

test('SQL allows REPLACE() and safe metadata inspection, not writes or unsafe PRAGMAs', () => {
  for (const sql of ["SELECT REPLACE('abc', 'a', 'x')", 'PRAGMA user_version', 'PRAGMA index_list(items)',
    'PRAGMA index_info(idx)', 'PRAGMA foreign_key_list(items)', 'PRAGMA table_xinfo(items)',
    'PRAGMA synchronous', 'PRAGMA integrity_check', 'PRAGMA MAIN . user_version;',
    'PRAGMA /* comment */ main.table_xinfo("items")']) {
    assert.doesNotThrow(() => assertReadOnlySiteSql(sql))
  }
  for (const sql of [...invalidPragmas, 'PRAGMA writable_schema', 'PRAGMA trusted_schema', 'PRAGMA synchronous=OFF', 'PRAGMA user_version(1)', 'VACUUM INTO "x.db"',
    'ATTACH DATABASE "a.db" AS aux', 'SELECT load_extension("evil")']) {
    assert.throws(() => assertSafeSiteSql(sql), SitesError)
  }
  for (const sql of ['WITH c AS (SELECT 1) REPLACE /* comment */ INTO t SELECT * FROM c',
    'PRAGMA user_version=2', 'PRAGMA synchronous(OFF)', 'PRAGMA query_only=0']) {
    assert.throws(() => assertReadOnlySiteSql(sql), SitesError)
  }
})

const EDGE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function hasBwrapAvailable(): boolean {
  try {
    resolveBwrapBinary()
    return true
  } catch {
    return false
  }
}

function edgeReq(opts: {
  port: number
  method?: string
  path: string
  host?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.host) headers.Host = opts.host
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body))
    const req = httpRequest(
      { hostname: '127.0.0.1', port: opts.port, method: opts.method ?? 'GET', path: opts.path, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', rejectPromise)
      },
    )
    req.on('error', rejectPromise)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

function openSseStream(opts: {
  port: number
  path: string
  host: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  chunks: Array<{ text: string; ts: number }>
  waitForText(substr: string, timeoutMs?: number): Promise<string>
  waitEnd(timeoutMs?: number): Promise<string>
  close(): void
}> {
  return new Promise((resolveOpen, rejectOpen) => {
    const headers: Record<string, string> = { Host: opts.host, ...(opts.headers ?? {}) }
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body))
    const req = httpRequest(
      { hostname: '127.0.0.1', port: opts.port, method: opts.method ?? 'GET', path: opts.path, headers },
      (res) => {
        const chunks: Array<{ text: string; ts: number }> = []
        let fullText = ''
        let ended = false
        const waiters: Array<() => void> = []
        const notify = () => { for (const w of waiters.splice(0)) w() }
        res.on('data', (buf: Buffer) => { chunks.push({ text: buf.toString('utf8'), ts: Date.now() }); fullText += buf.toString('utf8'); notify() })
        res.on('end', () => { ended = true; notify() })
        res.on('close', () => { ended = true; notify() })
        const waitPred = async (pred: () => boolean, timeoutMs: number): Promise<string> => {
          const deadline = Date.now() + timeoutMs
          while (!pred()) {
            const rem = deadline - Date.now()
            if (rem <= 0) break
            await new Promise<void>((r) => {
              const t = setTimeout(r, Math.min(rem, 150))
              t.unref()
              waiters.push(() => { clearTimeout(t); r() })
            })
          }
          return fullText
        }
        resolveOpen({
          status: res.statusCode ?? 0,
          headers: res.headers,
          chunks,
          waitForText: (substr, ms = 4_000) => waitPred(() => fullText.includes(substr) || ended, ms),
          waitEnd: (ms = 5_000) => waitPred(() => ended, ms),
          close() { res.destroy(); req.destroy() },
        })
      },
    )
    req.on('error', rejectOpen)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

describe('edge overhaul: sandbox, SEO/SPA, cookies, SSE, logs, DB readonly+backup, analytics, realtime, SSO/AI proxy', () => {
  let workDir = ''
  let edgeDataRoot = ''
  let edgePort = 0
  let mockControlPort = 0
  let closeEdge: () => Promise<void>
  let closeMockControl: () => Promise<void>
  let edgeClient: SitesEdgeClient
  const recordedAiRequests: Array<{ url: string; origin?: string; auth?: string; body: Record<string, unknown> }> = []
  const backpressureState = {
    emittedChunks: 0,
    totalChunks: 600,
    pausedByBackpressure: false,
    upstreamAborted: false,
    upstreamEnded: false,
  }

  before(async () => {
    resetEdgeHealthCacheForTest()
    workDir = mkdtempSync(join(tmpdir(), 'oc-edge-overhaul-'))
    edgeDataRoot = join(workDir, 'edge-data')

    const mockControl = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed: Record<string, unknown> = {}
        try { parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {} } catch {}
        recordedAiRequests.push({
          url: req.url ?? '',
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          body: parsed,
        })
        if (parsed.mode === 'backpressure-stream') {
          backpressureState.emittedChunks = 0
          backpressureState.pausedByBackpressure = false
          backpressureState.upstreamAborted = false
          backpressureState.upstreamEnded = false
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
          res.flushHeaders?.()
          res.once('close', () => {
            if (!res.writableEnded) backpressureState.upstreamAborted = true
          })
          const bigFrame = `data: {"pad":"${'x'.repeat(65_500)}"}\n\n`
          const pump = () => {
            backpressureState.pausedByBackpressure = false
            while (backpressureState.emittedChunks < backpressureState.totalChunks) {
              if (res.writableEnded || res.destroyed) return
              backpressureState.emittedChunks += 1
              if (!res.write(bigFrame)) {
                backpressureState.pausedByBackpressure = true
                res.once('drain', pump)
                return
              }
            }
            if (!res.writableEnded && !res.destroyed) {
              res.write('data: [DONE]\n\n')
              res.end(() => {
                backpressureState.upstreamEnded = true
              })
            }
          }
          pump()
          return
        }
        if (parsed.stream === true) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
          res.flushHeaders?.()
          res.write('data: {"delta":"part-1"}\n\n')
          setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write('data: {"delta":"part-2"}\n\ndata: [DONE]\n\n')
              res.end()
            }
          }, 60).unref()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({
          id: 'chatcmpl-test',
          choices: [{ message: { role: 'assistant', content: 'hello-from-visitor-ai' } }],
          echoedOrigin: req.headers.origin ?? null,
        }))
      })
    })
    await new Promise<void>((r) => mockControl.listen(0, '127.0.0.1', () => r()))
    mockControlPort = (mockControl.address() as { port: number }).port
    closeMockControl = () => {
      mockControl.closeAllConnections?.()
      return new Promise<void>((r, j) => mockControl.close((e) => (e ? j(e) : r())))
    }

    const edge = createSitesEdgeServer({
      bind: '127.0.0.1',
      port: 0,
      dataRoot: edgeDataRoot,
      baseDomain: 'congjianai.com',
      secret: EDGE_SECRET,
      maxSiteBytes: 2 * 1024 * 1024,
      controlPlaneOrigin: `http://127.0.0.1:${mockControlPort}`,
      realtimeHeartbeatMs: 120,
      allowPrivateFetchForTest: true,
    })
    edgePort = (await edge.listen()).port
    closeEdge = edge.close
    edgeClient = createHttpSitesEdgeClient({ baseUrl: `http://127.0.0.1:${edgePort}`, secret: EDGE_SECRET })
  })

  after(async () => {
    try {
      await closeEdge?.()
    } finally {
      try {
        await closeMockControl?.()
      } finally {
        if (workDir) rmSync(workDir, { recursive: true, force: true })
      }
    }
  })

  test('bwrap 0.4.1 compat (no --clearenv), clean spawn env, userns data/ chmod 0777, concurrency 24/64, timeout tiers', async () => {
    const bwrapArgs = buildBwrapArgs({ nodeReal: '/usr/bin/node', sqliteMounts: [], siteDataDir: join(workDir, 'perm-data') })
    assert.equal(bwrapArgs.includes('--clearenv'), false, 'must NOT pass --clearenv (breaks bwrap 0.4.1)')
    assert.deepEqual(Object.keys(SANDBOX_SPAWN_ENV).sort(), ['HOME', 'NODE_PATH', 'PATH', 'TMPDIR'])

    const permDir = join(workDir, 'userns-data')
    ensureSandboxDataDirWritable(permDir)
    assert.equal(statSync(permDir).mode & 0o777, 0o777)

    assert.equal(PER_SITE_MAX_CONCURRENT, 24)
    assert.equal(PER_SITE_MAX_QUEUE, 64)
    const admission = new EdgeSandboxAdmission({
      globalMaxConcurrent: 16,
      globalMaxQueue: 32,
      perSiteMaxConcurrent: 6,
      perSiteMaxQueue: 12,
      queueTimeoutMs: 500,
    })
    const releases: Array<() => void> = []
    for (let i = 0; i < 6; i += 1) releases.push(await admission.acquire('busy-site'))
    const queuedPromises: Array<Promise<() => void>> = []
    for (let i = 0; i < 12; i += 1) queuedPromises.push(admission.acquire('busy-site'))
    await assert.rejects(
      () => admission.acquire('busy-site'),
      (e: unknown) => e instanceof SitesError && e.code === 'SLUG_BUSY' && e.status === 429,
    )
    for (const rel of releases) rel()
    for (const qp of queuedPromises) {
      const rel = await qp
      rel()
    }

    assert.equal(resolveRouteDefaultTimeoutMs('/api/notes'), 15_000)
    assert.equal(resolveRouteDefaultTimeoutMs('/api/ai/chat'), 60_000)
    assert.equal(resolveRouteDefaultTimeoutMs('/api/__cron/refresh'), 60_000)
    assert.equal(resolveRouteDefaultTimeoutMs('/api/notes', 120_000), 60_000)
    assert.equal(resolveRouteDefaultTimeoutMs('/api/notes', 100), 1_000)
  })

  test('healthz probe endpoint returns structured payload and caches for 60s unless ?probe=1', async () => {
    const first = await edgeClient.getHealthz!()
    assert.equal(typeof first.ok, 'boolean')
    assert.equal(typeof first.sandboxOk, 'boolean')
    assert.equal(typeof first.sqliteOk, 'boolean')
    assert.ok(typeof first.probeCachedAt === 'string' && first.probeCachedAt.length > 0)

    const second = await edgeClient.getHealthz!()
    assert.equal(second.probeCachedAt, first.probeCachedAt)

    await delay(15)
    const forced = await edgeClient.getHealthz!({ probe: true })
    assert.notEqual(forced.probeCachedAt, first.probeCachedAt)
    if (hasBwrapAvailable()) {
      assert.equal(forced.ok, true, JSON.stringify(forced))
      assert.equal(forced.sandboxOk, true)
      assert.equal(forced.sqliteOk, true)
      assert.ok(forced.bwrapVersion)
    }
  })

  test('SPA /api/* returns 404 JSON API_NOT_CONFIGURED, auto robots.txt & X-Robots-Tag respect allowIndexing', async () => {
    const bundle = encodeSiteBundle([{ path: 'index.html', content: Buffer.from('<!doctype html><html><body>SPA_HOME</body></html>') }]).gzipped
    await edgeClient.pushBundle({
      slug: 'spa-seo-app',
      revision: 1,
      gzippedBundle: bundle,
      meta: { title: 'SPA SEO App', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true },
    })

    const spaRes = await edgeReq({ port: edgePort, path: '/settings/profile', host: 'spa-seo-app.congjianai.com' })
    assert.equal(spaRes.status, 200)
    assert.match(spaRes.text, /SPA_HOME/)
    assert.equal(spaRes.headers['x-robots-tag'], undefined)

    for (const apiPath of ['/api', '/api/users', '/api/v1/items']) {
      const r = await edgeReq({ port: edgePort, path: apiPath, host: 'spa-seo-app.congjianai.com' })
      assert.equal(r.status, 404, `expected 404 on ${apiPath}`)
      assert.match(String(r.headers['content-type'] ?? ''), /application\/json/)
      assert.equal(JSON.parse(r.text).error.code, 'API_NOT_CONFIGURED')
    }
    const postApi = await edgeReq({ port: edgePort, method: 'POST', path: '/api/submit', host: 'spa-seo-app.congjianai.com', body: '{}' })
    assert.equal(postApi.status, 404)
    assert.equal(JSON.parse(postApi.text).error.code, 'API_NOT_CONFIGURED')

    const robotsAllow = await edgeReq({ port: edgePort, path: '/robots.txt', host: 'spa-seo-app.congjianai.com' })
    assert.equal(robotsAllow.status, 200)
    assert.match(robotsAllow.text, /Allow: \//)
    assert.equal(robotsAllow.headers['x-robots-tag'], undefined)

    await edgeClient.updateMeta({
      slug: 'spa-seo-app',
      revision: 2,
      meta: {
        title: 'SPA SEO App',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        allowIndexing: false,
      } as Parameters<SitesEdgeClient['updateMeta']>[0]['meta'],
    })
    const robotsDisallow = await edgeReq({ port: edgePort, path: '/robots.txt', host: 'spa-seo-app.congjianai.com' })
    assert.equal(robotsDisallow.status, 200)
    assert.match(robotsDisallow.text, /Disallow: \//)
    assert.equal(robotsDisallow.headers['x-robots-tag'], 'noindex, nofollow')

    const homeNoIndex = await edgeReq({ port: edgePort, path: '/', host: 'spa-seo-app.congjianai.com' })
    assert.equal(homeNoIndex.headers['x-robots-tag'], 'noindex, nofollow')

    const customRobotsBundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<h1>CUSTOM</h1>') },
      { path: 'robots.txt', content: Buffer.from('User-agent: *\nDisallow: /private\n') },
    ]).gzipped
    await edgeClient.pushBundle({
      slug: 'custom-robots',
      revision: 1,
      gzippedBundle: customRobotsBundle,
      meta: { title: 'Custom Robots', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true },
    })
    const customRobotsRes = await edgeReq({ port: edgePort, path: '/robots.txt', host: 'custom-robots.congjianai.com' })
    assert.match(customRobotsRes.text, /Disallow: \/private/)

    await edgeClient.pushBundle({
      slug: 'pw-seo-site',
      revision: 1,
      gzippedBundle: bundle,
      meta: {
        title: 'PW Site',
        visibility: 'password',
        passwordSalt: '00112233445566778899aabbccddeeff',
        passwordHash: 'ab'.repeat(64),
        spaMode: true,
      },
    })
    const pwRobots = await edgeReq({ port: edgePort, path: '/robots.txt', host: 'pw-seo-site.congjianai.com' })
    assert.equal(pwRobots.status, 200)
    assert.match(pwRobots.text, /Disallow: \//)
    assert.equal(pwRobots.headers['x-robots-tag'], 'noindex, nofollow')
  })

  test('Set-Cookie sanitizer blocks reserved platform names, strips Domain=, enforces Path=/ & SameSite=Lax', () => {
    const clean = sanitizeSiteSetCookies(
      [
        'oc_site_auth=evil; Path=/',
        '__oc_site_preview=evil; Path=/',
        '__Host-oc_tok=evil; Secure',
        'OC_SESSION_1=evil',
        'app_sid=abc123; Domain=.congjianai.com; HttpOnly',
        'theme=dark; Path=/app; SameSite=Strict',
      ],
      true,
    )
    assert.deepEqual(clean, [
      'app_sid=abc123; HttpOnly; Path=/; SameSite=Lax',
      'theme=dark; Path=/app; SameSite=Strict',
    ])
    assert.equal(
      stripPlatformCookies('oc_site_auth=1; __oc_site_preview=2; __Host-oc-x=3; oc_session_v1=4; app_sid=keep; lang=zh'),
      'app_sid=keep; lang=zh',
    )
  })

  test('read-only SQL validator + online SQLite .backup() snapshot download (including WAL rows)', async () => {
    assert.doesNotThrow(() => assertReadOnlySiteSql("SELECT id, name FROM users WHERE note = 'DROP TABLE x'"))
    assert.doesNotThrow(() => assertReadOnlySiteSql('WITH cte AS (SELECT 1 AS v) SELECT v FROM cte;'))
    assert.doesNotThrow(() => assertReadOnlySiteSql('EXPLAIN QUERY PLAN SELECT 1'))
    for (const bad of [
      'DELETE FROM users',
      'INSERT INTO users VALUES (1)',
      'UPDATE users SET name = "x"',
      'DROP TABLE users',
      'SELECT 1; DROP TABLE users',
      'PRAGMA journal_mode = DELETE',
      'WITH x AS (SELECT 1) DELETE FROM users',
      "ATTACH DATABASE '/tmp/x.db' AS evil",
    ]) {
      assert.throws(() => assertReadOnlySiteSql(bad), (e: unknown) => e instanceof SitesError && e.status === 400)
    }

    await assert.rejects(
      () => edgeClient.downloadDbBackup!({ slug: 'spa-seo-app' }),
      (e: unknown) => e instanceof SitesError && e.status === 404,
    )

    if (hasBwrapAvailable()) {
      const sqlitePath = resolveBetterSqliteModulePath()
      assert.ok(sqlitePath)
      const loadMod = createRequire(import.meta.url)
      const Database = loadMod(sqlitePath) as new (p: string, o?: { readonly?: boolean }) => {
        pragma(s: string): unknown
        exec(s: string): void
        prepare(s: string): { all(): Array<Record<string, unknown>>; run(...a: unknown[]): unknown }
        close(): void
      }
      const dataDir = join(edgeDataRoot, 'sites', 'spa-seo-app', 'data')
      mkdirSync(dataDir, { recursive: true })
      const db = new Database(join(dataDir, 'site.db'))
      db.pragma('journal_mode = WAL')
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
      db.prepare('INSERT INTO items (label) VALUES (?)').run('wal-row-1')
      db.prepare('INSERT INTO items (label) VALUES (?)').run('wal-row-2')
      try {
        const backupBuf = await edgeClient.downloadDbBackup!({ slug: 'spa-seo-app' })
        assert.equal(backupBuf.subarray(0, 16).toString('ascii'), 'SQLite format 3\0')
        const restorePath = join(workDir, 'restored.sqlite')
        writeFileSync(restorePath, backupBuf)
        const restored = new Database(restorePath, { readonly: true })
        try {
          assert.deepEqual(restored.prepare('SELECT label FROM items ORDER BY id ASC').all(), [
            { label: 'wal-row-1' },
            { label: 'wal-row-2' },
          ])
        } finally {
          restored.close()
        }
      } finally {
        db.close()
      }
    }
  })

  test('logs ring caps at 200 entries, redacts secrets/tokens, and supports level filtering', () => {
    const ring = new EdgeLogsRing(200)
    const redacted = redactLogMessage(
      'Authorization: Bearer abcdef1234567890 key=sk-ant-api03-secretvalue1234567890 mySecretVal',
      ['mySecretVal'],
    )
    assert.equal(redacted.includes('abcdef1234567890'), false)
    assert.equal(redacted.includes('sk-ant-api03-'), false)
    assert.equal(redacted.includes('mySecretVal'), false)

    // Steward regression: JSON credential fields, JSON cookie, multi-pair Cookie header & boundary-crossing secret
    ring.append({ slug: 'cred-site', stream: 'stdout', message: '{"password":"SyntheticPassword123"}' })
    ring.append({ slug: 'cred-site', stream: 'stdout', message: '{"cookie":"session=SyntheticSession123"}' })
    ring.append({ slug: 'cred-site', stream: 'stderr', message: 'Cookie: theme=dark; sid=SyntheticSession123' })
    ring.append({
      slug: 'cred-site',
      stream: 'stdout',
      message: `${'a'.repeat(2038)} {"password":"SyntheticBoundarySecret999"}`,
    })
    const credLogs = ring.getLogs('cred-site', { limit: 20, level: 'all' })
    assert.equal(credLogs.length, 4)
    for (const entry of credLogs) {
      assert.equal(entry.message.includes('SyntheticPassword123'), false, entry.message)
      assert.equal(entry.message.includes('SyntheticSession123'), false, entry.message)
      assert.equal(entry.message.includes('SyntheticBoundary'), false, entry.message)
    }

    for (let i = 0; i < 230; i += 1) {
      ring.append({ slug: 'log-site', stream: i % 10 === 0 ? 'stderr' : 'stdout', message: `line-${i}` })
    }
    const allLogs = ring.getLogs('log-site', { limit: 200, level: 'all' })
    assert.equal(allLogs.length, 200)
    assert.equal(allLogs[0]?.message, 'line-30')
    assert.equal(allLogs[199]?.message, 'line-229')
    assert.equal(ring.getLogs('log-site', { limit: 50, level: 'error' }).length, 20)
  })

  test('enhanced analytics filters bots from human UV, tracks Top Paths, Referers, API 5xx, and POST /__oc_event', async () => {
    assert.equal(isBotUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1)'), true)
    assert.equal(isBotUserAgent('curl/8.5.0'), true)
    assert.equal(isBotUserAgent('Mozilla/5.0 Chrome/120'), false)
    assert.equal(isBotUserAgent(''), false)

    await edgeReq({
      port: edgePort,
      path: '/',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'X-Real-IP': '203.0.113.10', 'User-Agent': 'Mozilla/5.0 Chrome/120', Referer: 'https://github.com/openclaude' },
    })
    await edgeReq({
      port: edgePort,
      path: '/pricing',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'X-Real-IP': '203.0.113.11', 'User-Agent': 'Mozilla/5.0 Safari/17', Referer: 'https://spa-seo-app.congjianai.com/' },
    })
    await edgeReq({
      port: edgePort,
      path: '/',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'X-Real-IP': '198.51.100.99', 'User-Agent': 'Mozilla/5.0 (compatible; GPTBot/1.0)' },
    })
    for (let i = 0; i < 2; i += 1) {
      const ev = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: '/__oc_event',
        host: 'spa-seo-app.congjianai.com',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'cta_click', slot: 'hero' }),
      })
      assert.equal(ev.status, 200)
    }

    const summary = await edgeClient.getAnalytics({ slug: 'spa-seo-app', days: 7 })
    assert.ok((summary.totals.botRequests ?? 0) >= 1)
    assert.equal(summary.totals.eventCount, 2)
    assert.ok(summary.topPaths?.some((p) => p.path === '/pricing'))
    assert.ok(summary.topReferers?.some((r) => r.referer === 'github.com'))
    assert.equal(summary.topReferers?.some((r) => r.referer === 'spa-seo-app.congjianai.com'), false)
    assert.deepEqual(summary.events?.[0], { name: 'cta_click', slot: 'hero', count: 2 })

    const anaStore = new EdgeAnalyticsStore(join(workDir, 'ana-unit'), EDGE_SECRET)
    try {
      anaStore.recordHit({ slug: 's1', clientIp: '1.1.1.1', userAgent: 'Chrome', isPageView: false, path: '/api/boom', statusCode: 502, isApi: true })
      assert.equal(anaStore.getSummary('s1', 1).totals.apiErrors, 1)
    } finally {
      anaStore.close()
    }
  })

  test('realtime hub /__oc_realtime/:room broadcasts SSE to room subscribers, sends heartbeats, enforces 16KB & client cap', async () => {
    const subA = await openSseStream({ port: edgePort, path: '/__oc_realtime/lobby', host: 'spa-seo-app.congjianai.com' })
    const subB = await openSseStream({ port: edgePort, path: '/__oc_realtime/lobby', host: 'spa-seo-app.congjianai.com' })
    const subOther = await openSseStream({ port: edgePort, path: '/__oc_realtime/other', host: 'spa-seo-app.congjianai.com' })
    try {
      assert.equal(subA.status, 200)
      await subA.waitForText(': connected lobby')
      await subB.waitForText(': connected lobby')
      await subOther.waitForText(': connected other')

      const pubRes = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: '/__oc_realtime/lobby',
        host: 'spa-seo-app.congjianai.com',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'chat', data: { msg: 'hello-room' }, sender: 'alice' }),
      })
      assert.equal(pubRes.status, 200)
      assert.equal(JSON.parse(pubRes.text).delivered, 2)
      assert.match(await subA.waitForText('hello-room'), /event: chat/)
      assert.match(await subB.waitForText('hello-room'), /"sender":"alice"/)
      assert.match(await subA.waitForText(': ping ', 600), /: ping \d+/)
      assert.equal(subOther.chunks.map((c) => c.text).join('').includes('hello-room'), false)

      const bigRes = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: '/__oc_realtime/lobby',
        host: 'spa-seo-app.congjianai.com',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'big', data: 'x'.repeat(17 * 1024) }),
      })
      assert.equal(bigRes.status, 413)
    } finally {
      subA.close()
      subB.close()
      subOther.close()
    }

    const smallHub = new EdgeRealtimeHub({ maxClientsPerSite: 2, heartbeatMs: 60_000 })
    try {
      const mkRes = () => ({ statusCode: 200, writableEnded: false, destroyed: false, setHeader() {}, flushHeaders() {}, write() { return true }, end() { this.writableEnded = true }, once() {}, removeListener() {} })
      const fakeReq = { once() {}, removeListener() {} } as unknown as IncomingMessage
      const [r1, r2, r3] = [mkRes(), mkRes(), mkRes()]
      smallHub.subscribe({ slug: 'cap', room: 'r', req: fakeReq, res: r1 as unknown as ServerResponse })
      smallHub.subscribe({ slug: 'cap', room: 'r', req: fakeReq, res: r2 as unknown as ServerResponse })
      smallHub.subscribe({ slug: 'cap', room: 'r', req: fakeReq, res: r3 as unknown as ServerResponse })
      assert.deepEqual([r1.statusCode, r2.statusCode, r3.statusCode], [200, 200, 429])
    } finally {
      smallHub.close()
    }
  })

  test('same-origin OAuth /__oc_site_auth/login & Visitor AI proxy /__oc_site_ai/v1/chat/completions (JSON + SSE + Origin)', async () => {
    const loginRes = await edgeReq({ port: edgePort, path: '/__oc_site_auth/login?redirect=/chat&state=st123', host: 'spa-seo-app.congjianai.com' })
    assert.equal(loginRes.status, 302)
    const loc = new URL(String(loginRes.headers.location ?? ''))
    assert.equal(loc.pathname, '/api/sites/oauth/authorize')
    assert.equal(loc.searchParams.get('slug'), 'spa-seo-app')
    assert.equal(loc.searchParams.get('state'), 'st123')
    assert.equal(loc.searchParams.has('code_challenge'), false)
    assert.match(loc.searchParams.get('redirect_uri') ?? '', /spa-seo-app\.congjianai\.com\/chat$/)

    const pkceChallenge = 'abcDEF0123456789_-abcdefghijklmnopqrstuvwxyz123'
    const pkceLoginRes = await edgeReq({
      port: edgePort,
      path: `/__oc_site_auth/login?redirect=/chat&state=st12345678&code_challenge=${pkceChallenge}&code_challenge_method=S256&scope=profile%20ai`,
      host: 'spa-seo-app.congjianai.com',
    })
    assert.equal(pkceLoginRes.status, 302)
    const pkceLoc = new URL(String(pkceLoginRes.headers.location ?? ''))
    assert.equal(pkceLoc.pathname, '/api/sites/oauth/authorize')
    assert.equal(pkceLoc.searchParams.get('slug'), 'spa-seo-app')
    assert.equal(pkceLoc.searchParams.get('state'), 'st12345678')
    assert.equal(pkceLoc.searchParams.get('code_challenge'), pkceChallenge)
    assert.equal(pkceLoc.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(pkceLoc.searchParams.get('scope'), 'profile ai')
    assert.match(pkceLoc.searchParams.get('redirect_uri') ?? '', /spa-seo-app\.congjianai\.com\/chat$/)

    const unauthAi = await edgeReq({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_ai/v1/chat/completions',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(unauthAi.status, 401)

    recordedAiRequests.length = 0
    const jsonAi = await edgeReq({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_ai/v1/chat/completions',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer oc_site_visitor_tok_demo123' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    assert.equal(jsonAi.status, 200, jsonAi.text)
    const jsonBody = JSON.parse(jsonAi.text) as { choices: Array<{ message: { content: string } }>; echoedOrigin: string }
    assert.equal(jsonBody.choices[0]?.message.content, 'hello-from-visitor-ai')
    assert.equal(jsonBody.echoedOrigin, 'https://spa-seo-app.congjianai.com')
    assert.equal(recordedAiRequests[0]?.url, '/api/sites/spa-seo-app/visitor-ai')

    const sseAi = await openSseStream({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_ai/v1/chat/completions',
      host: 'spa-seo-app.congjianai.com',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer oc_site_visitor_tok_demo123' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'stream' }], stream: true }),
    })
    try {
      assert.equal(sseAi.status, 200)
      const fullSse = await sseAi.waitEnd()
      assert.match(fullSse, /part-1/)
      assert.match(fullSse, /part-2/)
      assert.match(fullSse, /\[DONE\]/)
    } finally {
      sseAi.close()
    }

    // Steward P1 verification: public /__oc_site_ai/v1/chat/completions slow-reader backpressure + recovery
    const waitUpstreamSettledOnBackpressure = async (): Promise<number> => {
      const deadline = Date.now() + 4_000
      let prev = -1
      let stableTicks = 0
      while (Date.now() < deadline) {
        await delay(35)
        const cur = backpressureState.emittedChunks
        if (backpressureState.pausedByBackpressure && cur > 0 && cur === prev) {
          stableTicks += 1
          // A delayed TCP window update can still drain the two local hops.
          // Require a full quiet window before checking that the stall persists.
          if (stableTicks >= 2) {
            await delay(100)
            if (backpressureState.pausedByBackpressure && backpressureState.emittedChunks === cur) return cur
          }
        } else {
          stableTicks = 0
        }
        prev = cur
      }
      assert.fail('upstream never reached sustained backpressure within 4s')
    }

    const bpBody = JSON.stringify({ mode: 'backpressure-stream', stream: true })
    await new Promise<void>((resolveSlow, rejectSlow) => {
      const slowReq = httpRequest(
        {
          hostname: '127.0.0.1',
          port: edgePort,
          method: 'POST',
          path: '/__oc_site_ai/v1/chat/completions',
          headers: {
            Host: 'spa-seo-app.congjianai.com',
            Authorization: 'Bearer oc_site_visitor_tok_demo123',
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(bpBody)),
          },
        },
        (slowRes) => {
          ;(async () => {
            assert.equal(slowRes.statusCode, 200)
            slowRes.pause()
            const pausedChunks = await waitUpstreamSettledOnBackpressure()
            assert.equal(
              backpressureState.pausedByBackpressure,
              true,
              'public AI proxy must propagate backpressure to control plane when browser stalls',
            )
            assert.ok(
              pausedChunks < backpressureState.totalChunks,
              `expected upstream pause before ${backpressureState.totalChunks}, got ${pausedChunks}`,
            )
            await delay(100)
            assert.equal(
              backpressureState.emittedChunks,
              pausedChunks,
              'upstream control plane must stay paused while browser is not reading',
            )

            let receivedBytes = 0
            let tail = ''
            slowRes.on('data', (buf: Buffer) => {
              receivedBytes += buf.length
              tail = (tail + buf.toString('utf8')).slice(-128)
            })
            slowRes.once('error', rejectSlow)
            slowRes.once('end', () => {
              try {
                assert.equal(backpressureState.emittedChunks, backpressureState.totalChunks)
                assert.ok(receivedBytes > backpressureState.totalChunks * 65_500)
                assert.match(tail, /data: \[DONE\]\n\n$/)
                resolveSlow()
              } catch (err) {
                slowRes.destroy()
                slowReq.destroy()
                rejectSlow(err)
              }
            })
            slowRes.resume()
          })().catch((err) => {
            slowRes.destroy()
            slowReq.destroy()
            rejectSlow(err)
          })
        },
      )
      slowReq.once('error', rejectSlow)
      slowReq.write(bpBody)
      slowReq.end()
    })

    // Steward P1 verification: public /__oc_site_ai/v1/chat/completions mid-stream disconnect cancels upstream
    await new Promise<void>((resolveAbort, rejectAbort) => {
      const abortReq = httpRequest(
        {
          hostname: '127.0.0.1',
          port: edgePort,
          method: 'POST',
          path: '/__oc_site_ai/v1/chat/completions',
          headers: {
            Host: 'spa-seo-app.congjianai.com',
            Authorization: 'Bearer oc_site_visitor_tok_demo123',
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(bpBody)),
          },
        },
        (abortRes) => {
          ;(async () => {
            try {
              assert.equal(abortRes.statusCode, 200)
              abortRes.pause()
              const deadline = Date.now() + 4_000
              while (!backpressureState.pausedByBackpressure && Date.now() < deadline) {
                await delay(15)
              }
              assert.equal(backpressureState.pausedByBackpressure, true)
              assert.ok(backpressureState.emittedChunks < backpressureState.totalChunks)
              abortRes.destroy()
              abortReq.destroy()

              const abortDeadline = Date.now() + 2_000
              while (!backpressureState.upstreamAborted && Date.now() < abortDeadline) {
                await delay(15)
              }
              assert.equal(
                backpressureState.upstreamAborted,
                true,
                'upstream control-plane response must cancel when browser disconnects mid-stream',
              )
              assert.equal(backpressureState.upstreamEnded, false)
              resolveAbort()
            } finally {
              abortRes.destroy()
              abortReq.destroy()
            }
          })().catch(rejectAbort)
        },
      )
      abortReq.on('error', () => {})
      abortReq.write(bpBody)
      abortReq.end()
    })

    const logsRes = await edgeClient.getSiteLogs!({ slug: 'spa-seo-app', limit: 20, level: 'all' })
    assert.ok(logsRes.logs.some((l) => l.stream === 'http' && l.path === '/__oc_site_ai/v1/chat/completions'))
  })

  test('bwrap fullstack integration: SSE ctx.sse(), business Set-Cookie, logs redaction, invoke-cron, readOnly SQL, ctx.ai.chat', async (t) => {
    if (!hasBwrapAvailable()) {
      t.skip('bwrap binary not installed in this container; runs on host via integrator-verifier')
      return
    }
    const apiCode = `
export const config = { timeoutMs: 12000 };
export default async function handler(ctx) {
  if (ctx.req.pathname === '/api/sse') {
    const s = ctx.sse();
    s.send({ step: 1 }, 'tick');
    await new Promise((r) => setTimeout(r, 40));
    s.send({ step: 2 }, 'tick');
    s.close();
    return s;
  }
  if (ctx.req.pathname === '/api/cookies') {
    console.log('user-log-secret Bearer tok-secret-1234567890');
    console.error('err-line-demo');
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'set-cookie': ['oc_site_auth=hijack; Path=/', 'biz_sid=xyz; Domain=.congjianai.com; HttpOnly'] },
      body: { ok: true },
    };
  }
  if (ctx.req.pathname === '/api/pragma-check') {
    const blocked = ${JSON.stringify(invalidPragmas)}.map(sql => {
      try { ctx.db.exec(sql); return false; }
      catch (err) { return err.message.startsWith('SQL_FORBIDDEN:'); }
    });
    return ctx.json({ blocked, version: ctx.db.get('PRAGMA main.user_version').user_version });
  }
  if (ctx.req.pathname === '/api/__cron/refresh') {
    ctx.db.exec('CREATE TABLE IF NOT EXISTS cron_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT)');
    ctx.db.run('INSERT INTO cron_runs (job) VALUES (?)', [ctx.req.headers['x-oc-site-cron-job-id'] || 'none']);
    return ctx.json({ cronHeader: ctx.req.headers['x-oc-site-cron'], ok: true });
  }
  if (ctx.req.pathname === '/api/ai/proxy') {
    const reply = await ctx.ai.chat({ visitorToken: 'oc_site_visitor_tok_sandbox', messages: [{ role: 'user', content: 'from-worker' }], stream: false });
    return ctx.json({ reply });
  }
  return ctx.json({ notFound: true }, 404);
}`
    await edgeClient.pushBundle({
      slug: 'fs-overhaul',
      revision: 1,
      gzippedBundle: encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>FULLSTACK</h1>') },
        { path: '__oc_server/api.mjs', content: Buffer.from(apiCode) },
      ]).gzipped,
      hasServerApi: true,
      meta: { title: 'Fullstack Overhaul', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, hasServerApi: true },
    })

    const sse = await openSseStream({ port: edgePort, path: '/api/sse', host: 'fs-overhaul.congjianai.com' })
    try {
      assert.equal(sse.status, 200)
      const sseBody = await sse.waitEnd()
      assert.match(sseBody, /event: tick/)
      assert.match(sseBody, /"step":1/)
      assert.match(sseBody, /"step":2/)
    } finally {
      sse.close()
    }

    const cookieRes = await edgeReq({ port: edgePort, path: '/api/cookies', host: 'fs-overhaul.congjianai.com' })
    const scList = Array.isArray(cookieRes.headers['set-cookie']) ? cookieRes.headers['set-cookie'] : cookieRes.headers['set-cookie'] ? [cookieRes.headers['set-cookie']] : []
    assert.deepEqual(scList, ['biz_sid=xyz; HttpOnly; Path=/; SameSite=Lax'])

    const logs = await edgeClient.getSiteLogs!({ slug: 'fs-overhaul', limit: 50, level: 'all' })
    assert.ok(logs.logs.some((l) => l.stream === 'stdout' && l.message.includes('Bearer <redacted>')))
    assert.ok(logs.logs.some((l) => l.stream === 'stderr' && l.message.includes('err-line-demo')))

    const cronRes = await edgeClient.invokeSiteCron!({ slug: 'fs-overhaul', path: '/api/__cron/refresh', jobId: 'job-42' })
    assert.equal(cronRes.status, 200)
    assert.match(cronRes.bodyPreview, /"cronHeader":"1"/)

    const check = await edgeReq({ port: edgePort, path: '/api/pragma-check', host: 'fs-overhaul.congjianai.com' })
    assert.equal(check.status, 200)
    assert.deepEqual(JSON.parse(check.text), { blocked: invalidPragmas.map(() => true), version: 0 })

    const roQuery = await edgeClient.executeDbSql({ slug: 'fs-overhaul', sql: 'SELECT job FROM cron_runs', readOnly: true })
    assert.equal(roQuery.rowCount, 1)
    assert.equal(typeof roQuery.durationMs, 'number')
    assert.equal(roQuery.rows[0]?.job, 'job-42')
    await assert.rejects(() => edgeClient.executeDbSql({ slug: 'fs-overhaul', sql: 'DELETE FROM cron_runs', readOnly: true }), (e: unknown) => e instanceof SitesError && e.status === 400)

    const backup = await edgeClient.downloadDbBackup!({ slug: 'fs-overhaul' })
    assert.equal(backup.subarray(0, 16).toString('ascii'), 'SQLite format 3\0')

    const aiWorkerRes = await edgeReq({ port: edgePort, path: '/api/ai/proxy', host: 'fs-overhaul.congjianai.com' })
    assert.equal(aiWorkerRes.status, 200, aiWorkerRes.text)
    assert.equal(JSON.parse(aiWorkerRes.text).reply.echoedOrigin, 'https://fs-overhaul.congjianai.com')
  })

  test('R1 Blocker #1: host never chmods data/* symlinks, cleanup unlinks symlinks, and bwrap db-backup refuses external symlinks', async () => {
    const outsideDir = join(workDir, 'host-secret-zone')
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 })
    chmodSync(outsideDir, 0o700)
    const outsideFile = join(outsideDir, 'host-secret.db')
    writeFileSync(outsideFile, 'HOST_SECRET_DO_NOT_TOUCH', { mode: 0o600 })
    chmodSync(outsideFile, 0o600)

    const symDataDir = join(workDir, 'sym-site-data')
    mkdirSync(symDataDir, { recursive: true })
    symlinkSync(outsideFile, join(symDataDir, 'site.db'))
    symlinkSync(outsideFile, join(symDataDir, 'site.db-wal'))
    symlinkSync(outsideFile, join(symDataDir, 'extra-link'))

    ensureSandboxDataDirWritable(symDataDir)
    assert.equal(statSync(outsideFile).mode & 0o777, 0o600, 'external file mode must NEVER be altered')

    cleanupSiteDataExtras(symDataDir)
    assert.throws(() => lstatSync(join(symDataDir, 'site.db')), { code: 'ENOENT' })
    assert.throws(() => lstatSync(join(symDataDir, 'site.db-wal')), { code: 'ENOENT' })
    assert.throws(() => lstatSync(join(symDataDir, 'extra-link')), { code: 'ENOENT' })
    assert.equal(statSync(outsideFile).mode & 0o777, 0o600)
    assert.equal(readFileSync(outsideFile, 'utf8'), 'HOST_SECRET_DO_NOT_TOUCH')

    // Symlinked data directory itself must be unlinked and replaced without touching external dir permissions
    const linkDataDir = join(workDir, 'symlinked-data-root')
    symlinkSync(outsideDir, linkDataDir)
    ensureSandboxDataDirWritable(linkDataDir)
    assert.equal(lstatSync(linkDataDir).isSymbolicLink(), false)
    assert.equal(lstatSync(linkDataDir).isDirectory(), true)
    assert.equal(statSync(outsideDir).mode & 0o777, 0o700)

    if (hasBwrapAvailable()) {
      // Real SQLite file outside site dir — worker plants symlink inside /site/data/site.db
      const sqlitePath = resolveBetterSqliteModulePath()
      assert.ok(sqlitePath)
      const loadMod = createRequire(import.meta.url)
      const Database = loadMod(sqlitePath) as new (p: string) => { exec(s: string): void; close(): void }
      const externalSqlite = join(outsideDir, 'external-real.db')
      const extDb = new Database(externalSqlite)
      extDb.exec("CREATE TABLE secrets (v TEXT); INSERT INTO secrets VALUES ('EXTERNAL_HOST_DB_SECRET')")
      extDb.close()
      chmodSync(externalSqlite, 0o600)

      const symlinkWorkerCode = `
import fs from 'node:fs';
export default async function(ctx) {
  if (ctx.req.pathname === '/api/plant-symlink') {
    try { fs.unlinkSync('/site/data/site.db'); } catch {}
    fs.symlinkSync(${JSON.stringify(externalSqlite)}, '/site/data/site.db');
    return ctx.json({ planted: true });
  }
  return ctx.json({ ok: true });
}`
      await edgeClient.pushBundle({
        slug: 'symlink-attack',
        revision: 1,
        gzippedBundle: encodeSiteBundle([
          { path: 'index.html', content: Buffer.from('<h1>SYM</h1>') },
          { path: '__oc_server/api.mjs', content: Buffer.from(symlinkWorkerCode) },
        ]).gzipped,
        hasServerApi: true,
        meta: { title: 'Symlink Attack', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, hasServerApi: true },
      })

      const plantRes = await edgeReq({ port: edgePort, path: '/api/plant-symlink', host: 'symlink-attack.congjianai.com' })
      assert.equal(plantRes.status, 200, plantRes.text)
      // Cleanup after worker exited must unlink the planted symlink without altering external file permissions
      const attackedDataDir = join(edgeDataRoot, 'sites', 'symlink-attack', 'data')
      assert.throws(() => lstatSync(join(attackedDataDir, 'site.db')), { code: 'ENOENT' })
      assert.equal(statSync(externalSqlite).mode & 0o777, 0o600)

      // Even if a symlink sits live inside data/site.db (concurrent worker race), bwrap db-backup refuses it with 404
      symlinkSync(externalSqlite, join(attackedDataDir, 'site.db'))
      await assert.rejects(
        () => edgeClient.downloadDbBackup!({ slug: 'symlink-attack' }),
        (e: unknown) => e instanceof SitesError && e.status === 404,
      )
      assert.equal(statSync(externalSqlite).mode & 0o777, 0o600)
      cleanupSiteDataExtras(attackedDataDir)
    }
  })

  test('R1 Blockers #2 & #8: Edge blocks /.oc-site-dev static paths, blocks public /api/__cron/* with 403, and strips forged cron headers', async () => {
    assert.equal(isInternalCronApiPath('/api/__cron'), true)
    assert.equal(isInternalCronApiPath('/api/__cron/refresh'), true)
    assert.equal(isInternalCronApiPath('/api/%5f%5fcron/refresh'), true)
    assert.equal(isInternalCronApiPath('/api//__CRON/sync'), true)
    assert.equal(isInternalCronApiPath('/api/notes'), false)

    // Plant .oc-site-dev inside release directory to prove Edge static router refuses it even for legacy releases
    const relDevDir = join(edgeDataRoot, 'sites', 'spa-seo-app', 'current', '.oc-site-dev')
    mkdirSync(relDevDir, { recursive: true })
    writeFileSync(join(relDevDir, 'site.db'), 'LOCAL_DEV_DB_BYTES')
    for (const badPath of ['/.oc-site-dev', '/.oc-site-dev/site.db', '/.OC-SITE-DEV/site.db', '/sub/.oc-site-dev/site.db']) {
      const r = await edgeReq({ port: edgePort, path: badPath, host: 'spa-seo-app.congjianai.com' })
      assert.equal(r.status, 404, `expected 404 for ${badPath}`)
      assert.equal(r.text.includes('LOCAL_DEV_DB_BYTES'), false)
      assert.equal(r.text.includes('SPA_HOME'), false)
    }

    for (const cronPath of ['/api/__cron', '/api/__cron/refresh', '/api/%5f%5fcron/refresh']) {
      const r = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: cronPath,
        host: 'spa-seo-app.congjianai.com',
        headers: { 'x-oc-site-cron': '1', 'x-oc-site-cron-job-id': 'forged-job' },
        body: '{}',
      })
      assert.equal(r.status, 403, `expected 403 on public ${cronPath}`)
      assert.equal(JSON.parse(r.text).error.code, 'CRON_INTERNAL_ONLY')
    }

    if (hasBwrapAvailable()) {
      const headerEchoApi = `
export default async function(ctx) {
  if (ctx.req.pathname === '/api/echo') {
    return ctx.json({
      cron: ctx.req.headers['x-oc-site-cron'] ?? null,
      jobId: ctx.req.headers['x-oc-site-cron-job-id'] ?? null,
      custom: ctx.req.headers['x-custom-ok'] ?? null,
    });
  }
  if (ctx.req.pathname === '/api/__cron/task') {
    return ctx.json({ cron: ctx.req.headers['x-oc-site-cron'] ?? null, jobId: ctx.req.headers['x-oc-site-cron-job-id'] ?? null });
  }
  return ctx.json({ ok: true });
}`
      await edgeClient.pushBundle({
        slug: 'cron-guard-site',
        revision: 1,
        gzippedBundle: encodeSiteBundle([
          { path: 'index.html', content: Buffer.from('<h1>CRON</h1>') },
          { path: '__oc_server/api.mjs', content: Buffer.from(headerEchoApi) },
        ]).gzipped,
        hasServerApi: true,
        meta: { title: 'Cron Guard', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, hasServerApi: true },
      })

      const publicCron = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: '/api/__cron/task',
        host: 'cron-guard-site.congjianai.com',
        headers: { 'x-oc-site-cron': '1', 'x-oc-site-cron-job-id': 'forged' },
        body: '{}',
      })
      assert.equal(publicCron.status, 403)
      assert.equal(JSON.parse(publicCron.text).error.code, 'CRON_INTERNAL_ONLY')

      const forgedEcho = await edgeReq({
        port: edgePort,
        path: '/api/echo',
        host: 'cron-guard-site.congjianai.com',
        headers: { 'x-oc-site-cron': '1', 'x-oc-site-cron-job-id': 'forged', 'x-custom-ok': 'kept' },
      })
      assert.equal(forgedEcho.status, 200)
      assert.deepEqual(JSON.parse(forgedEcho.text), { cron: null, jobId: null, custom: 'kept' })

      const legitCron = await edgeClient.invokeSiteCron!({ slug: 'cron-guard-site', path: '/api/__cron/task', jobId: 'sched-9' })
      assert.equal(legitCron.status, 200)
      assert.deepEqual(JSON.parse(legitCron.bodyPreview), { cron: '1', jobId: 'sched-9' })
    }
  })

  test('R1 Blockers #9 & #14: Realtime disconnects subscribers on access tightening/password/ACL changes and drops slow write-buffered clients', async () => {
    const bundle = encodeSiteBundle([{ path: 'index.html', content: Buffer.from('<h1>RT</h1>') }]).gzipped
    await edgeClient.pushBundle({
      slug: 'rt-acl-site',
      revision: 1,
      gzippedBundle: bundle,
      meta: { title: 'RT ACL', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, previewAclVersion: 1 },
    })

    // 1) Public subscriber stays connected on benign title update, disconnected when tightened to password
    const pubSub = await openSseStream({ port: edgePort, path: '/__oc_realtime/room1', host: 'rt-acl-site.congjianai.com' })
    try {
      assert.equal(pubSub.status, 200)
      await pubSub.waitForText(': connected room1')

      await edgeClient.updateMeta({
        slug: 'rt-acl-site',
        revision: 2,
        meta: { title: 'RT ACL Renamed', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, previewAclVersion: 1 },
      })
      const postOk = await edgeReq({
        port: edgePort,
        method: 'POST',
        path: '/__oc_realtime/room1',
        host: 'rt-acl-site.congjianai.com',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'ping', data: 'still-live' }),
      })
      assert.equal(JSON.parse(postOk.text).delivered, 1)
      await pubSub.waitForText('still-live')

      const pw1 = hashSitePassword('pass-one-1234')
      await edgeClient.updateMeta({
        slug: 'rt-acl-site',
        revision: 3,
        meta: { title: 'RT ACL', visibility: 'password', passwordSalt: pw1.salt, passwordHash: pw1.hash, spaMode: true, previewAclVersion: 1 },
      })
      await pubSub.waitEnd(2_000)
      // Reconnecting without password cookie is now rejected 401
      const reSub = await edgeReq({ port: edgePort, path: '/__oc_realtime/room1', host: 'rt-acl-site.congjianai.com' })
      assert.equal(reSub.status, 401)
    } finally {
      pubSub.close()
    }

    // 2) Unlock with pass #1, subscribe, then rotate to pass #2 -> old subscriber kicked
    const unlock1 = await edgeReq({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_unlock',
      host: 'rt-acl-site.congjianai.com',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=pass-one-1234&redirect=/',
    })
    assert.equal(unlock1.status, 303)
    const rawCookie1 = Array.isArray(unlock1.headers['set-cookie']) ? unlock1.headers['set-cookie'][0]! : String(unlock1.headers['set-cookie'] ?? '')
    const authCookie1 = rawCookie1.split(';')[0]!
    const pwSub1 = await openSseStream({
      port: edgePort,
      path: '/__oc_realtime/room1',
      host: 'rt-acl-site.congjianai.com',
      headers: { Cookie: authCookie1 },
    })
    try {
      assert.equal(pwSub1.status, 200)
      await pwSub1.waitForText(': connected room1')
      const pw2 = hashSitePassword('pass-two-5678')
      await edgeClient.updateMeta({
        slug: 'rt-acl-site',
        revision: 4,
        meta: { title: 'RT ACL', visibility: 'password', passwordSalt: pw2.salt, passwordHash: pw2.hash, spaMode: true, previewAclVersion: 1 },
      })
      await pwSub1.waitEnd(2_000)
    } finally {
      pwSub1.close()
    }

    // 3) Unlock with pass #2, subscribe, then pushBundle bumping previewAclVersion -> kicked!
    const unlock2 = await edgeReq({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_unlock',
      host: 'rt-acl-site.congjianai.com',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=pass-two-5678&redirect=/',
    })
    const rawCookie2 = Array.isArray(unlock2.headers['set-cookie']) ? unlock2.headers['set-cookie'][0]! : String(unlock2.headers['set-cookie'] ?? '')
    const authCookie2 = rawCookie2.split(';')[0]!
    const pwSub2 = await openSseStream({
      port: edgePort,
      path: '/__oc_realtime/room1',
      host: 'rt-acl-site.congjianai.com',
      headers: { Cookie: authCookie2 },
    })
    try {
      assert.equal(pwSub2.status, 200)
      await pwSub2.waitForText(': connected room1')
      const pw2 = hashSitePassword('pass-two-5678')
      await edgeClient.pushBundle({
        slug: 'rt-acl-site',
        revision: 5,
        gzippedBundle: bundle,
        meta: { title: 'RT ACL', visibility: 'password', passwordSalt: pw2.salt, passwordHash: pw2.hash, spaMode: true, previewAclVersion: 2 },
      })
      await pwSub2.waitEnd(2_000)
    } finally {
      pwSub2.close()
    }

    // 4) Blocker #14: slow subscriber exceeding 256 KiB write buffer is disconnected without affecting fast sibling
    const hub = new EdgeRealtimeHub({ heartbeatMs: 40 })
    try {
      const makeFakeRes = (initialLen = 0) => {
        const written: string[] = []
        return {
          statusCode: 200,
          writableEnded: false,
          destroyed: false,
          writableLength: initialLen,
          written,
          setHeader() {},
          flushHeaders() {},
          write(chunk: string) { written.push(chunk); return this.writableLength <= REALTIME_MAX_WRITE_BUFFER_BYTES },
          end() { this.writableEnded = true },
          destroy() { this.destroyed = true; this.writableEnded = true },
          once() {},
          removeListener() {},
        }
      }
      const fakeReq = { once() {}, removeListener() {} } as unknown as IncomingMessage
      const fastRes = makeFakeRes(0)
      const slowRes = makeFakeRes(0)
      hub.subscribe({ slug: 'slow-test', room: 'r1', req: fakeReq, res: fastRes as unknown as ServerResponse })
      hub.subscribe({ slug: 'slow-test', room: 'r1', req: fakeReq, res: slowRes as unknown as ServerResponse })
      assert.equal(hub.getClientCount('slow-test', 'r1'), 2)

      slowRes.writableLength = REALTIME_MAX_WRITE_BUFFER_BYTES + 1
      const bcast = hub.broadcast({ slug: 'slow-test', room: 'r1', event: 'msg', data: { ok: 1 } })
      assert.equal(bcast.delivered, 1, 'only healthy subscriber receives broadcast')
      assert.equal(slowRes.destroyed, true, 'slow subscriber must be destroyed')
      assert.equal(fastRes.destroyed, false, 'fast sibling must stay connected')
      assert.equal(hub.getClientCount('slow-test', 'r1'), 1)

      // Slow subscriber caught by heartbeat as well
      fastRes.writableLength = REALTIME_MAX_WRITE_BUFFER_BYTES + 10
      await delay(90)
      assert.equal(fastRes.destroyed, true, 'heartbeat must drop slow subscriber')
      assert.equal(hub.getClientCount('slow-test', 'r1'), 0)
    } finally {
      hub.close()
    }
  })

  test('R1 Blocker #18: unified SSE send(...) encoder produces byte-identical frames across Edge and ocSiteDev', async () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const ocSiteDevPath = resolve(here, '../../../agent-sandbox/platform-runtime/entrypoint/ocSiteDev.ts')
    const { formatSseFrame: formatDevSseFrame, createSiteDevServer } = (await import(
      pathToFileURL(ocSiteDevPath).href,
    )) as {
      formatSseFrame: (d: unknown, e?: unknown, id?: unknown) => string
      createSiteDevServer: (o: { target: string; port?: number; quiet?: boolean }) => Promise<{
        listen(): Promise<{ address: string; port: number }>
        close(): Promise<void>
      }>
    }

    const cases: Array<[unknown, unknown?, unknown?]> = [
      [{ event: 'delta', data: { text: 'Hello ' } }],
      [{ event: 'delta', data: 'line1\nline2', id: 'evt-1' }],
      [{ event: 'done', data: { ok: true } }],
      [{ step: 1 }, 'tick'],
      ['plain-text', 'delta', 'evt-2'],
      ['[DONE]'],
      [{ id: 'chatcmpl-1', choices: [{ delta: { content: 'hi' } }] }],
    ]
    for (const [a, b, c] of cases) {
      assert.equal(formatEdgeSseFrame(a, b, c), formatDevSseFrame(a, b, c), `mismatch for ${JSON.stringify([a, b, c])}`)
    }
    assert.equal(formatEdgeSseFrame({ event: 'delta', data: { text: 'Hello ' } }), 'event: delta\ndata: {"text":"Hello "}\n\n')
    assert.equal(formatEdgeSseFrame({ event: 'delta', data: 'x', id: 7 }), 'id: 7\nevent: delta\ndata: x\n\n')
    assert.equal(
      formatEdgeSseFrame({ id: 'chatcmpl-1', choices: [{ delta: { content: 'hi' } }] }),
      'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hi"}}]}\n\n',
    )

    // Compare identical handler output end-to-end across ocSiteDev and Edge bwrap
    const sharedHandler = `
export default async function handler(ctx) {
  if (ctx.req.pathname === '/api/ai/stream') {
    return ctx.sse(async (send, close) => {
      send({ event: 'delta', data: { text: 'Hello ' }, id: '1' });
      send({ step: 2 }, 'tick', '2');
      send({ event: 'done', data: { ok: true } });
      close();
    });
  }
  return ctx.json({ error: 'Not found' }, 404);
}`
    const devDir = join(workDir, 'sse-parity-dev')
    mkdirSync(join(devDir, 'server'), { recursive: true })
    writeFileSync(join(devDir, 'index.html'), '<h1>SSE</h1>')
    writeFileSync(join(devDir, 'server', 'api.mjs'), sharedHandler)
    const devSrv = await createSiteDevServer({ target: devDir, port: 0, quiet: true })
    let devStreamText = ''
    try {
      const info = await devSrv.listen()
      const resp = await fetch(`http://${info.address}:${info.port}/api/ai/stream`)
      assert.equal(resp.status, 200)
      devStreamText = await resp.text()
    } finally {
      await devSrv.close()
    }
    const expectedFrames =
      'id: 1\nevent: delta\ndata: {"text":"Hello "}\n\n' +
      'id: 2\nevent: tick\ndata: {"step":2}\n\n' +
      'event: done\ndata: {"ok":true}\n\n'
    assert.equal(devStreamText, expectedFrames)

    if (hasBwrapAvailable()) {
      await edgeClient.pushBundle({
        slug: 'sse-parity',
        revision: 1,
        gzippedBundle: encodeSiteBundle([
          { path: 'index.html', content: Buffer.from('<h1>SSE</h1>') },
          { path: '__oc_server/api.mjs', content: Buffer.from(sharedHandler) },
        ]).gzipped,
        hasServerApi: true,
        meta: { title: 'SSE Parity', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: true, hasServerApi: true },
      })
      const edgeSse = await openSseStream({ port: edgePort, path: '/api/ai/stream', host: 'sse-parity.congjianai.com' })
      try {
        assert.equal(edgeSse.status, 200)
        const edgeStreamText = await edgeSse.waitEnd()
        assert.equal(edgeStreamText, devStreamText, 'Edge and ocSiteDev must emit byte-identical SSE frames')
      } finally {
        edgeSse.close()
      }
    }
  })

  test('edgeClient: partial SSE timeout and >1MiB response settle promptly and close sockets', async () => {
    const stubUpstream = createServer((req, res) => {
      req.resume()
      if (req.url?.startsWith('/slow-partial-sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"step":1}\n\n')
        return
      }
      if (req.url?.startsWith('/active-long-sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        let step = 0
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(iv); return }
          step += 1
          res.write(`data: {"step":${step}}\n\n`)
          if (step >= 5) {
            clearInterval(iv)
            res.end('data: [DONE]\n\n')
          }
        }, 30)
        res.on('close', () => clearInterval(iv))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(Buffer.alloc(1_200_000, 0x61))
    })
    let downstreamSrv: ReturnType<typeof createServer> | null = null
    try {
      await new Promise<void>((r) => stubUpstream.listen(0, '127.0.0.1', () => r()))
      const upPort = (stubUpstream.address() as { port: number }).port

      let proxyPromise!: Promise<number>
      downstreamSrv = createServer((req, res) => {
        req.resume()
        const isActive = req.url?.startsWith('/active')
        proxyPromise = proxyControlPlaneStreamingPost({
          targetUrl: `http://127.0.0.1:${upPort}${isActive ? '/active-long-sse' : '/slow-partial-sse'}`,
          authorization: 'Bearer test',
          body: Buffer.from('{}'),
          slug: 't-sse',
          origin: 'https://t-sse.congjianai.com',
          res,
          timeoutMs: isActive ? 80 : 40,
          maxWallMs: 5_000,
        })
      })
      await new Promise<void>((r) => downstreamSrv!.listen(0, '127.0.0.1', () => r()))
      const downPort = (downstreamSrv.address() as { port: number }).port

      const t0 = Date.now()
      const sseClient = await openSseStream({ port: downPort, path: '/ai', host: 't-sse.congjianai.com' })
      try {
        await sseClient.waitEnd(500)
        const settledStatus = await Promise.race([
          proxyPromise,
          delay(500).then(() => -1),
        ])
        assert.equal(settledStatus, 502)
        assert.ok(Date.now() - t0 < 500, 'partial SSE timeout must settle promptly')
      } finally {
        sseClient.close()
      }

      // Active streaming exceeding idle timeoutMs (5 chunks * 30ms = 150ms > 80ms) must stay alive and return 200
      const activeClient = await openSseStream({ port: downPort, path: '/active', host: 't-sse.congjianai.com' })
      try {
        const activeBody = await activeClient.waitEnd(2_000)
        const activeStatus = await proxyPromise
        assert.equal(activeStatus, 200, 'active SSE stream resetting idle timer must complete with 200')
        assert.ok(activeBody.includes('"step":5') && activeBody.includes('data: [DONE]'))
      } finally {
        activeClient.close()
      }

      const oversizeClient = createHttpSitesEdgeClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        secret: EDGE_SECRET,
        timeoutMs: 5_000,
      })
      const t1 = Date.now()
      await assert.rejects(
        () => oversizeClient.getSiteStatus({ slug: 'oversize' }),
        (err: unknown) => err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE' && /exceeded size limit/.test(err.message),
      )
      assert.ok(Date.now() - t1 < 500, 'oversize response must reject immediately without waiting for timeout')
    } finally {
      if (downstreamSrv?.listening) {
        downstreamSrv.closeIdleConnections?.()
        downstreamSrv.closeAllConnections?.()
        await new Promise<void>((r) => downstreamSrv!.close(() => r()))
      }
      stubUpstream.closeIdleConnections?.()
      stubUpstream.closeAllConnections?.()
      await new Promise<void>((r) => stubUpstream.close(() => r()))
    }
  })

  test('site SQLite 200 MiB capacity cap: prlimit --fsize headroom, >64 MiB write & backup', async () => {
    assert.equal(SITE_DB_MAX_DATA_BYTES, 200 * 1024 * 1024)
    assert.equal(SITE_DB_MAX_PAGE_COUNT * 4096, 200 * 1024 * 1024)
    assert.equal(SITE_DB_MAX_BACKUP_BYTES, 256 * 1024 * 1024)
    assert.ok(SANDBOX_CHILD_SCRIPT.includes(`Math.floor(${SITE_DB_MAX_DATA_BYTES} / ps)`))
    assert.ok(SANDBOX_CHILD_SCRIPT.includes(`Math.min(${SITE_DB_MAX_PAGE_COUNT},`))
    assert.ok(SANDBOX_CHILD_SCRIPT.includes("dbInstance.pragma('max_page_count = ' + effectiveMaxPages)"))
    assert.ok(!SANDBOX_CHILD_SCRIPT.includes('max_page_count = 13107'))

    const apiSpec = buildSandboxSpawnSpec({
      mode: 'api',
      bwrapBin: '/usr/bin/bwrap',
      prlimitBin: '/usr/bin/prlimit',
      bwrapArgs: [],
      cgDir: null,
      maxResponseBytes: 4 * 1024 * 1024,
    })
    assert.ok(
      apiSpec.spawnArgs.includes(`--fsize=${256 * 1024 * 1024}`),
      `api mode fsize must allow 200 MiB DB + WAL, got: ${apiSpec.spawnArgs.join(' ')}`,
    )

    const backupSpec = buildSandboxSpawnSpec({
      mode: 'db-backup',
      bwrapBin: '/usr/bin/bwrap',
      prlimitBin: '/usr/bin/prlimit',
      bwrapArgs: [],
      cgDir: null,
      maxResponseBytes: SITE_DB_MAX_BACKUP_BYTES,
    })
    assert.ok(
      backupSpec.spawnArgs.includes(`--fsize=${264 * 1024 * 1024}`),
      `db-backup mode fsize must exceed 256 MiB backup cap, got: ${backupSpec.spawnArgs.join(' ')}`,
    )

    if (!hasBwrapAvailable() || !resolveBetterSqliteModulePath()) return
    await edgeClient.pushBundle({
      slug: 'db-cap-200m',
      revision: 1,
      gzippedBundle: encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>ok</h1>') },
        {
          path: '__oc_server/api.mjs',
          content: Buffer.from(
            'export const config = { timeoutMs: 30000 };' +
              'export default async function handler(ctx) {' +
              '  if (ctx.req.pathname === "/api/fill66m") {' +
              '    ctx.db.exec("CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY, b BLOB)");' +
              '    for (let i = 0; i < 66; i++) ctx.db.run("INSERT INTO blobs (b) VALUES (zeroblob(1048576))");' +
              '    const pc = ctx.db.get("PRAGMA page_count");' +
              '    return ctx.json({ ok: true, pageCount: Number(pc?.page_count || 0) });' +
              '  }' +
              '  return ctx.json({ ok: false }, 404);' +
              '}',
          ),
        },
      ]).gzipped,
      hasServerApi: true,
      meta: {
        title: 'DB Cap 200M',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        hasServerApi: true,
      },
    })
    const res = await edgeReq({ port: edgePort, path: '/api/fill66m', host: 'db-cap-200m.congjianai.com' })
    assert.equal(res.status, 200, res.text)
    const body = JSON.parse(res.text)
    assert.equal(body.ok, true)
    assert.ok(body.pageCount > 16_000, `expected >16000 pages (>64 MiB), got ${body.pageCount}`)

    const backup = await edgeClient.downloadDbBackup!({ slug: 'db-cap-200m' })
    assert.equal(backup.subarray(0, 16).toString('ascii'), 'SQLite format 3\0')
    assert.ok(backup.length > 64 * 1024 * 1024, `expected >64 MiB backup, got ${backup.length}`)
  })
})
