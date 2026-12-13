import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  type IncomingMessage,
  type ServerResponse,
  request as httpRequest,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { createHttpSitesEdgeClient, type SitesEdgeClient } from '../edgeClient.js'
import {
  isCompressibleMime,
  matchesIfNoneMatch,
  negotiateContentEncoding,
  parseByteRange,
} from '../edgeHealthAndDbBackup.js'
import {
  EdgeRealtimeHub,
  REALTIME_MAX_CLIENTS_PER_SITE,
  REALTIME_MAX_POSTS_PER_WINDOW,
} from '../edgeRealtimeHub.js'
import {
  ADMISSION_QUEUE_TIMEOUT_MS,
  EdgeSandboxAdmission,
  GLOBAL_MAX_ACTIVE_OUTBOUND_FETCHES,
  GLOBAL_MAX_CONCURRENT,
  GLOBAL_MAX_QUEUE,
  PER_SITE_MAX_CONCURRENT,
  PER_SITE_MAX_QUEUE,
} from '../edgeSandbox.js'
import { createSitesEdgeServer, verifySitePasswordAsync } from '../edgeServer.js'
import {
  DEFAULT_AI_SITE_RPM,
  DEFAULT_AI_USER_RPM,
  SitesOverhaulService,
} from '../siteOverhaulService.js'
import type { SitePublicLookup, SiteVisitorAiPort } from '../siteOverhaulTypes.js'
import {
  SitesError,
  encodeSiteBundle,
  hashSitePassword,
  signSitePreviewToken,
} from '../types.js'

const EDGE_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

function edgeRawReq(opts: {
  port: number
  method?: string
  path: string
  host?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.host) headers.Host = opts.host
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body))
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on('error', rejectPromise)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

interface FakeRealtimeRes extends EventEmitter {
  statusCode: number
  headers: Record<string, string>
  chunks: string[]
  writableEnded: boolean
  destroyed: boolean
  writableLength: number
  setHeader(name: string, value: string): void
  flushHeaders(): void
  write(chunk: string): boolean
  end(chunk?: string): void
  destroy(): void
}

function makeFakeRealtimeReqRes(): { req: IncomingMessage; res: ServerResponse & FakeRealtimeRes } {
  const req = new EventEmitter() as unknown as IncomingMessage
  const res = new EventEmitter() as unknown as ServerResponse & FakeRealtimeRes
  res.statusCode = 200
  res.headers = {}
  res.chunks = []
  res.writableEnded = false
  res.destroyed = false
  res.writableLength = 0
  ;(res as unknown as FakeRealtimeRes).setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value
  }
  ;(res as unknown as FakeRealtimeRes).flushHeaders = () => {}
  ;(res as unknown as FakeRealtimeRes).write = (chunk: string) => {
    res.chunks.push(chunk)
    return true
  }
  ;(res as unknown as FakeRealtimeRes).end = (chunk?: string) => {
    if (chunk) res.chunks.push(chunk)
    res.writableEnded = true
    res.emit('close')
  }
  ;(res as unknown as FakeRealtimeRes).destroy = () => {
    res.destroyed = true
    res.emit('close')
  }
  return { req, res }
}

describe('OCV5-1261: Edge 100-concurrency runtime overhaul', () => {
  let workDir = ''
  let edgePort = 0
  let closeEdge: (() => Promise<void>) | undefined
  let edgeClient: SitesEdgeClient

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'oc-sites-conc100-'))
    const edge = createSitesEdgeServer({
      bind: '127.0.0.1',
      port: 0,
      dataRoot: join(workDir, 'edge-data'),
      baseDomain: 'congjianai.com',
      secret: EDGE_SECRET,
      allowPrivateFetchForTest: true,
    })
    closeEdge = edge.close
    edgePort = (await edge.listen()).port
    edgeClient = createHttpSitesEdgeClient({
      baseUrl: `http://127.0.0.1:${edgePort}`,
      secret: EDGE_SECRET,
    })
  })

  after(async () => {
    try {
      await closeEdge?.()
    } finally {
      if (workDir) rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('pure helpers: parseByteRange, negotiateContentEncoding, isCompressibleMime, matchesIfNoneMatch', () => {
    assert.deepEqual(parseByteRange('bytes=0-9', 100), { kind: 'range', start: 0, end: 9 })
    assert.deepEqual(parseByteRange('bytes=50-200', 100), { kind: 'range', start: 50, end: 99 })
    assert.deepEqual(parseByteRange('bytes=90-', 100), { kind: 'range', start: 90, end: 99 })
    assert.deepEqual(parseByteRange('bytes=-15', 100), { kind: 'range', start: 85, end: 99 })
    assert.deepEqual(parseByteRange('bytes=-500', 100), { kind: 'range', start: 0, end: 99 })
    assert.deepEqual(parseByteRange('bytes=100-', 100), { kind: 'unsatisfiable' })
    assert.deepEqual(parseByteRange('bytes=20-10', 100), { kind: 'unsatisfiable' })
    assert.deepEqual(parseByteRange('bytes=-0', 100), { kind: 'unsatisfiable' })
    assert.deepEqual(parseByteRange('bytes=0-0', 0), { kind: 'unsatisfiable' })
    assert.deepEqual(parseByteRange('bytes=0-9, 20-29', 100), { kind: 'none' })
    assert.deepEqual(parseByteRange('items=0-5', 100), { kind: 'none' })

    assert.equal(negotiateContentEncoding('gzip, deflate, br'), 'br')
    assert.equal(negotiateContentEncoding('gzip, deflate'), 'gzip')
    assert.equal(negotiateContentEncoding('br;q=0, gzip;q=1'), 'gzip')
    assert.equal(negotiateContentEncoding('br;q=0, gzip;q=0'), null)
    assert.equal(negotiateContentEncoding('br;q=0.4, gzip;q=0.8'), 'gzip')
    assert.equal(negotiateContentEncoding('identity'), null)
    assert.equal(negotiateContentEncoding(undefined), null)

    assert.equal(isCompressibleMime('text/html; charset=utf-8'), true)
    assert.equal(isCompressibleMime('application/javascript; charset=utf-8'), true)
    assert.equal(isCompressibleMime('application/json; charset=utf-8'), true)
    assert.equal(isCompressibleMime('image/svg+xml'), true)
    assert.equal(isCompressibleMime('application/wasm'), true)
    assert.equal(isCompressibleMime('video/mp4'), false)
    assert.equal(isCompressibleMime('image/png'), false)

    assert.equal(matchesIfNoneMatch('"abc-123"', '"abc-123"'), true)
    assert.equal(matchesIfNoneMatch('W/"abc-123"', '"abc-123"'), true)
    assert.equal(matchesIfNoneMatch('"other", W/"abc-123"', '"abc-123"'), true)
    assert.equal(matchesIfNoneMatch('*', '"abc-123"'), true)
    assert.equal(matchesIfNoneMatch('"wrong"', '"abc-123"'), false)
  })

  test('HTTP Range / 206 Partial Content, 416, If-Range, multi-range fallback & HEAD', async () => {
    const mediaPayload = Buffer.alloc(2048)
    for (let i = 0; i < mediaPayload.length; i += 1) mediaPayload[i] = i % 251
    const bundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<h1>Media</h1>') },
      { path: 'video.mp4', content: mediaPayload },
    ]).gzipped

    await edgeClient.pushBundle({
      slug: 'range-demo',
      revision: 1,
      gzippedBundle: bundle,
      meta: { title: 'Range Demo', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: false },
    })

    // Full GET advertises Accept-Ranges: bytes
    const fullRes = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip' },
    })
    assert.equal(fullRes.status, 200)
    assert.equal(fullRes.headers['accept-ranges'], 'bytes')
    assert.equal(fullRes.headers['content-encoding'], undefined, 'mp4 must not be compressed')
    assert.equal(fullRes.body.equals(mediaPayload), true)
    const strongEtag = String(fullRes.headers.etag ?? '')
    assert.ok(strongEtag.startsWith('"') && strongEtag.endsWith('"'))

    // start-end
    const r1 = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=10-29' },
    })
    assert.equal(r1.status, 206)
    assert.equal(r1.headers['accept-ranges'], 'bytes')
    assert.equal(r1.headers['content-range'], 'bytes 10-29/2048')
    assert.equal(r1.headers['content-length'], '20')
    assert.equal(r1.body.equals(mediaPayload.subarray(10, 30)), true)

    // start-
    const r2 = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=2000-' },
    })
    assert.equal(r2.status, 206)
    assert.equal(r2.headers['content-range'], 'bytes 2000-2047/2048')
    assert.equal(r2.headers['content-length'], '48')
    assert.equal(r2.body.equals(mediaPayload.subarray(2000)), true)

    // -suffix
    const r3 = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=-32' },
    })
    assert.equal(r3.status, 206)
    assert.equal(r3.headers['content-range'], 'bytes 2016-2047/2048')
    assert.equal(r3.headers['content-length'], '32')
    assert.equal(r3.body.equals(mediaPayload.subarray(2016)), true)

    // Out-of-bounds -> 416 + Content-Range: bytes */<size>
    const r416 = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=5000-6000' },
    })
    assert.equal(r416.status, 416)
    assert.equal(r416.headers['content-range'], 'bytes */2048')
    assert.equal(r416.body.length, 0)

    // If-Range matching strong ETag -> 206
    const ifRangeHit = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=0-15', 'If-Range': strongEtag },
    })
    assert.equal(ifRangeHit.status, 206)
    assert.equal(ifRangeHit.body.equals(mediaPayload.subarray(0, 16)), true)

    // If-Range mismatch (or weak ETag) -> fallback 200 full file
    const ifRangeMiss = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=0-15', 'If-Range': '"stale-etag"' },
    })
    assert.equal(ifRangeMiss.status, 200)
    assert.equal(ifRangeMiss.body.equals(mediaPayload), true)

    const ifRangeWeak = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=0-15', 'If-Range': `W/${strongEtag}` },
    })
    assert.equal(ifRangeWeak.status, 200)
    assert.equal(ifRangeWeak.body.equals(mediaPayload), true)

    // HEAD with Range -> 206 + Content-Range + Content-Length, empty body
    const headRange = await edgeRawReq({
      port: edgePort,
      method: 'HEAD',
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=0-99' },
    })
    assert.equal(headRange.status, 206)
    assert.equal(headRange.headers['content-range'], 'bytes 0-99/2048')
    assert.equal(headRange.headers['content-length'], '100')
    assert.equal(headRange.body.length, 0)

    // Multi-range -> safe fallback to 200 full file
    const multiRange = await edgeRawReq({
      port: edgePort,
      path: '/video.mp4',
      host: 'range-demo.congjianai.com',
      headers: { Range: 'bytes=0-10, 20-30' },
    })
    assert.equal(multiRange.status, 200)
    assert.equal(multiRange.body.equals(mediaPayload), true)
  })

  test('dynamic br/gzip compression, weak/strong ETag 304 compatibility & preview non-HTML 304', async () => {
    const bigJs = Buffer.from(
      `// compressible bundle\n${'export const item = "clarvy-edge-100-concurrency";\n'.repeat(120)}`,
      'utf8',
    )
    const smallJs = Buffer.from('console.log("small");', 'utf8')
    assert.ok(bigJs.length >= 1024)
    assert.ok(smallJs.length < 1024)

    const bundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<!doctype html><html><body>OK</body></html>') },
      { path: 'app.js', content: bigJs },
      { path: 'tiny.js', content: smallJs },
    ]).gzipped

    await edgeClient.pushBundle({
      slug: 'compress-demo',
      revision: 1,
      gzippedBundle: bundle,
      meta: { title: 'Compress Demo', visibility: 'public', passwordSalt: null, passwordHash: null, spaMode: false },
    })

    // Brotli preferred over gzip
    const brRes = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'gzip, deflate, br' },
    })
    assert.equal(brRes.status, 200)
    assert.equal(brRes.headers['content-encoding'], 'br')
    assert.match(String(brRes.headers.vary ?? ''), /Accept-Encoding/i)
    assert.equal(brRes.headers['content-length'], undefined, 'compressed response must not set raw Content-Length')
    const weakEtag = String(brRes.headers.etag ?? '')
    assert.ok(weakEtag.startsWith('W/"'), `expected weak ETag, got ${weakEtag}`)
    assert.equal(brotliDecompressSync(brRes.body).equals(bigJs), true)
    assert.ok(brRes.body.length < bigJs.length)

    // Respect br;q=0 -> fall back to gzip
    const gzRes = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' },
    })
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(gzRes.body).equals(bigJs), true)
    assert.equal(gzRes.headers.etag, weakEtag)

    // Uncompressed request -> strong ETag & Content-Length
    const rawRes = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0' },
    })
    assert.equal(rawRes.status, 200)
    assert.equal(rawRes.headers['content-encoding'], undefined)
    assert.equal(rawRes.headers['content-length'], String(bigJs.length))
    const strongEtag = String(rawRes.headers.etag ?? '')
    assert.ok(strongEtag.startsWith('"') && `W/${strongEtag}` === weakEtag)
    assert.equal(rawRes.body.equals(bigJs), true)

    // Range on compressible asset must NOT compress and returns exact byte slice
    const rangeJs = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip', Range: 'bytes=0-21' },
    })
    assert.equal(rangeJs.status, 206)
    assert.equal(rangeJs.headers['content-encoding'], undefined)
    assert.equal(rangeJs.body.toString('utf8'), '// compressible bundle')

    // HEAD on compressible asset must NOT compress
    const headJs = await edgeRawReq({
      port: edgePort,
      method: 'HEAD',
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip' },
    })
    assert.equal(headJs.status, 200)
    assert.equal(headJs.headers['content-encoding'], undefined)
    assert.equal(headJs.headers['content-length'], String(bigJs.length))

    // 304 matches BOTH weak and strong ETag across compressed and uncompressed requests
    const notModWeak = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': weakEtag },
    })
    assert.equal(notModWeak.status, 304)

    const notModStrong = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': strongEtag },
    })
    assert.equal(notModStrong.status, 304)

    const notModWeakToRaw = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'If-None-Match': weakEtag },
    })
    assert.equal(notModWeakToRaw.status, 304)

    // Small file (< 1024B) must NOT be compressed
    const tinyRes = await edgeRawReq({
      port: edgePort,
      path: '/tiny.js',
      host: 'compress-demo.congjianai.com',
      headers: { 'Accept-Encoding': 'br, gzip' },
    })
    assert.equal(tinyRes.status, 200)
    assert.equal(tinyRes.headers['content-encoding'], undefined)
    assert.equal(tinyRes.body.equals(smallJs), true)

    // Owner preview non-HTML static asset preserves Vary: Cookie + Accept-Encoding and allows 304
    const previewTok = signSitePreviewToken({
      secret: EDGE_SECRET,
      kind: 'boot',
      siteId: 'site-compress-demo',
      slug: 'compress-demo',
      parentOrigin: 'https://app.congjianai.com',
      expSec: Math.floor(Date.now() / 1000) + 300,
      aclVersion: 1,
      nonce: '0123456789abcdef0123456789abcdef',
    })
    const bootRes = await edgeRawReq({
      port: edgePort,
      path: `/__oc_site_preview_bootstrap?code=${encodeURIComponent(previewTok)}`,
      host: 'compress-demo.congjianai.com',
    })
    assert.equal(bootRes.status, 302)
    const previewCookie = (
      Array.isArray(bootRes.headers['set-cookie'])
        ? bootRes.headers['set-cookie'][0] ?? ''
        : bootRes.headers['set-cookie'] ?? ''
    ).split(';')[0]!

    const previewJs = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { Cookie: previewCookie, 'Accept-Encoding': 'br' },
    })
    assert.equal(previewJs.status, 200)
    assert.equal(previewJs.headers['cache-control'], 'private, no-cache')
    assert.equal(previewJs.headers['content-encoding'], 'br')
    assert.match(String(previewJs.headers.vary ?? ''), /Cookie/i)
    assert.match(String(previewJs.headers.vary ?? ''), /Accept-Encoding/i)
    assert.ok(typeof previewJs.headers.etag === 'string' && previewJs.headers.etag.length > 0)

    const preview304 = await edgeRawReq({
      port: edgePort,
      path: '/app.js',
      host: 'compress-demo.congjianai.com',
      headers: { Cookie: previewCookie, 'If-None-Match': String(previewJs.headers.etag) },
    })
    assert.equal(preview304.status, 304)
  })

  test('async password unlock: 30 concurrent NAT unlocks all pass (303), 10 wrong attempts still rate-limit (429)', async () => {
    const hashed = hashSitePassword('nat-team-secret-2026')
    assert.equal(await verifySitePasswordAsync('nat-team-secret-2026', hashed.salt, hashed.hash), true)
    assert.equal(await verifySitePasswordAsync('wrong-password', hashed.salt, hashed.hash), false)
    assert.equal(await verifySitePasswordAsync('', hashed.salt, hashed.hash), false)

    const bundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<h1>Team Portal</h1>') },
    ]).gzipped

    await edgeClient.pushBundle({
      slug: 'nat-unlock-site',
      revision: 1,
      gzippedBundle: bundle,
      meta: {
        title: 'Team Portal',
        visibility: 'password',
        passwordSalt: hashed.salt,
        passwordHash: hashed.hash,
        spaMode: false,
      },
    })

    // 30 simultaneous users behind the SAME NAT IP entering the CORRECT password -> all 30 get 303
    const okResponses = await Promise.all(
      Array.from({ length: 30 }, () =>
        edgeRawReq({
          port: edgePort,
          method: 'POST',
          path: '/__oc_site_unlock',
          host: 'nat-unlock-site.congjianai.com',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Real-IP': '198.51.100.10',
          },
          body: 'password=nat-team-secret-2026&redirect=%2F',
        }),
      ),
    )
    assert.equal(
      okResponses.filter((r) => r.status === 303).length,
      30,
      `expected all 30 concurrent valid unlocks to return 303, got ${JSON.stringify(okResponses.map((r) => r.status))}`,
    )

    // 10 sequential wrong guesses -> 10 x 401, 11th -> 429
    for (let i = 0; i < 10; i += 1) {
      const r = await edgeRawReq({
        port: edgePort,
        method: 'POST',
        path: '/__oc_site_unlock',
        host: 'nat-unlock-site.congjianai.com',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Real-IP': '198.51.100.20',
        },
        body: 'password=wrong-guess&redirect=%2F',
      })
      assert.equal(r.status, 401, `attempt ${i + 1} should return 401`)
    }
    const blocked = await edgeRawReq({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_unlock',
      host: 'nat-unlock-site.congjianai.com',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Real-IP': '198.51.100.20',
      },
      body: 'password=nat-team-secret-2026&redirect=%2F',
    })
    assert.equal(blocked.status, 429)

    // 15 simultaneous wrong guesses -> exact 10 x 401 + 5 x 429
    const burstWrong = await Promise.all(
      Array.from({ length: 15 }, () =>
        edgeRawReq({
          port: edgePort,
          method: 'POST',
          path: '/__oc_site_unlock',
          host: 'nat-unlock-site.congjianai.com',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Real-IP': '198.51.100.30',
          },
          body: 'password=wrong-burst&redirect=%2F',
        }),
      ),
    )
    assert.equal(burstWrong.filter((r) => r.status === 401).length, 10)
    assert.equal(burstWrong.filter((r) => r.status === 429).length, 5)
  })

  test('EdgeSandboxAdmission defaults (24/64/48/96, 5s timeout, 64 outbound) and env/custom overrides', async () => {
    assert.equal(PER_SITE_MAX_CONCURRENT, 24)
    assert.equal(PER_SITE_MAX_QUEUE, 64)
    assert.equal(GLOBAL_MAX_CONCURRENT, 48)
    assert.equal(GLOBAL_MAX_QUEUE, 96)
    assert.equal(ADMISSION_QUEUE_TIMEOUT_MS, 5_000)
    assert.equal(GLOBAL_MAX_ACTIVE_OUTBOUND_FETCHES, 64)

    const admission = new EdgeSandboxAdmission()
    const activeReleases: Array<() => void> = []
    for (let i = 0; i < 24; i += 1) {
      activeReleases.push(await admission.acquire('hot-site'))
    }
    const queued: Array<Promise<() => void>> = []
    for (let i = 0; i < 64; i += 1) {
      queued.push(admission.acquire('hot-site'))
    }
    // 89th concurrent request on same site hits SLUG_BUSY (429)
    await assert.rejects(
      () => admission.acquire('hot-site'),
      (err: unknown) => err instanceof SitesError && err.code === 'SLUG_BUSY' && err.status === 429,
    )

    // Second site can still use the remaining 24 global active slots (total 48)
    const siteBReleases: Array<() => void> = []
    for (let i = 0; i < 24; i += 1) {
      siteBReleases.push(await admission.acquire('site-b'))
    }

    // Drain everything cleanly
    for (const rel of activeReleases) rel()
    for (const rel of siteBReleases) rel()
    for (const p of queued) {
      const rel = await p
      rel()
    }

    // Custom small limits still respected by constructor
    const small = new EdgeSandboxAdmission({
      globalMaxConcurrent: 2,
      globalMaxQueue: 1,
      perSiteMaxConcurrent: 1,
      perSiteMaxQueue: 1,
      queueTimeoutMs: 200,
    })
    const r0 = await small.acquire('tiny')
    const q0 = small.acquire('tiny')
    await assert.rejects(
      () => small.acquire('tiny'),
      (err: unknown) => err instanceof SitesError && err.code === 'SLUG_BUSY',
    )
    r0()
    ;(await q0)()
  })

  test('EdgeRealtimeHub supports 120+ concurrent clients per site, 240 posts/10s & env/ctor overrides', async () => {
    assert.equal(REALTIME_MAX_CLIENTS_PER_SITE, 256)
    assert.equal(REALTIME_MAX_POSTS_PER_WINDOW, 240)

    const hub = new EdgeRealtimeHub({ heartbeatMs: 60_000 })
    const clients: Array<ReturnType<typeof makeFakeRealtimeReqRes>> = []
    try {
      for (let i = 0; i < 120; i += 1) {
        const pair = makeFakeRealtimeReqRes()
        hub.subscribe({
          slug: 'collab-100',
          room: 'lobby',
          req: pair.req,
          res: pair.res,
          isProtected: false,
          noIndex: false,
        })
        assert.equal(pair.res.statusCode, 200)
        clients.push(pair)
      }
      assert.equal(hub.getClientCount('collab-100', 'lobby'), 120)

      const bcast = hub.broadcast({
        slug: 'collab-100',
        room: 'lobby',
        event: 'sync',
        data: { online: 120 },
      })
      assert.equal(bcast.delivered, 120)

      // 240 POSTs within 10s from same NAT IP succeed; 241st returns 429
      for (let i = 0; i < 240; i += 1) {
        const pair = makeFakeRealtimeReqRes()
        const postReq = Readable.from([Buffer.from('{"event":"ping","data":1}')]) as unknown as IncomingMessage
        postReq.method = 'POST'
        await hub.handleHttpRequest({
          slug: 'collab-100',
          rawRoom: 'lobby',
          req: postReq,
          res: pair.res,
          clientIp: '198.51.100.99',
        })
        assert.equal(pair.res.statusCode, 200)
      }
      const pair241 = makeFakeRealtimeReqRes()
      const postReq241 = Readable.from([Buffer.from('{"event":"ping","data":1}')]) as unknown as IncomingMessage
      postReq241.method = 'POST'
      await hub.handleHttpRequest({
        slug: 'collab-100',
        rawRoom: 'lobby',
        req: postReq241,
        res: pair241.res,
        clientIp: '198.51.100.99',
      })
      assert.equal(pair241.res.statusCode, 429)

      // Env override works, constructor option takes precedence
      const prevEnv = process.env.OC_SITES_REALTIME_MAX_CLIENTS
      try {
        process.env.OC_SITES_REALTIME_MAX_CLIENTS = '4'
        const envHub = new EdgeRealtimeHub({ heartbeatMs: 60_000 })
        for (let i = 0; i < 4; i += 1) {
          const p = makeFakeRealtimeReqRes()
          envHub.subscribe({ slug: 'env-cap', room: 'r', req: p.req, res: p.res, isProtected: false, noIndex: false })
          assert.equal(p.res.statusCode, 200)
        }
        const p5 = makeFakeRealtimeReqRes()
        envHub.subscribe({ slug: 'env-cap', room: 'r', req: p5.req, res: p5.res, isProtected: false, noIndex: false })
        assert.equal(p5.res.statusCode, 429)
        envHub.close()

        const ctorHub = new EdgeRealtimeHub({ maxClientsPerSite: 6, heartbeatMs: 60_000 })
        for (let i = 0; i < 6; i += 1) {
          const p = makeFakeRealtimeReqRes()
          ctorHub.subscribe({ slug: 'ctor-cap', room: 'r', req: p.req, res: p.res, isProtected: false, noIndex: false })
          assert.equal(p.res.statusCode, 200)
        }
        ctorHub.close()
      } finally {
        if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'OC_SITES_REALTIME_MAX_CLIENTS')
        else process.env.OC_SITES_REALTIME_MAX_CLIENTS = prevEnv
      }
    } finally {
      hub.close()
    }
  })

  test('SitesOverhaulService visitor AI default RPM raised to 600/site and 40/user', async () => {
    assert.equal(DEFAULT_AI_SITE_RPM, 600)
    assert.equal(DEFAULT_AI_USER_RPM, 40)

    const fakeSite: SitePublicLookup = {
      id: 'site-ai-600',
      slug: 'ai-600-demo',
      userId: 1,
      title: 'AI 600 Demo',
      visibility: 'public',
      customDomain: null,
      customDomainVerified: false,
      allowIndexing: true,
    }
    const fakeAiPort: SiteVisitorAiPort = {
      async invokeChat() {
        return {
          kind: 'json',
          status: 200,
          body: {
            model: 'test-model',
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          },
        }
      },
    }
    const storedCodes = new Map<
      string,
      {
        siteId: string
        userId: number
        redirectOrigin: string
        codeChallenge: string
        scopes: string[]
      }
    >()
    const service = new SitesOverhaulService({
      baseDomain: 'congjianai.com',
      getSecret: () => EDGE_SECRET,
      requireReady: () => {
        throw new Error('not needed')
      },
      reconcileUser: async () => {},
      overhaulRepo: {
        getPublicSiteBySlug: async (slug: string) => (slug === fakeSite.slug ? fakeSite : null),
        getActiveUserProfile: async (userId: number) => ({ id: userId, displayName: `User ${userId}` }),
        storeSsoCode: async (entry: {
          codeHash: string
          siteId: string
          userId: number
          redirectOrigin: string
          codeChallenge: string
          scopes: string[]
        }) => {
          storedCodes.set(entry.codeHash, {
            siteId: entry.siteId,
            userId: entry.userId,
            redirectOrigin: entry.redirectOrigin,
            codeChallenge: entry.codeChallenge,
            scopes: entry.scopes,
          })
        },
        consumeSsoCode: async (codeHash: string) => {
          const rec = storedCodes.get(codeHash) ?? null
          if (rec) storedCodes.delete(codeHash)
          return rec
        },
      } as never,
      visitorAiPort: fakeAiPort,
    })

    // Helper to mint a valid visitor token via exchangeSsoCode using the service's own OAuth flow
    const mintToken = async (userId: number): Promise<string> => {
      const verifier = 'a'.repeat(48)
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const auth = await service.authorizeSso({
        slug: fakeSite.slug,
        redirectUri: `https://${fakeSite.slug}.congjianai.com/cb`,
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        state: 'state-1234',
        scope: 'profile ai',
        aiConsentConfirmed: true,
        userId,
      })
      const exchanged = await service.exchangeSsoCode({
        origin: `https://${fakeSite.slug}.congjianai.com`,
        code: auth.code,
        codeVerifier: verifier,
      })
      return exchanged.token
    }

    // 15 users × 40 calls = 600 calls all succeed under default limits!
    const tokens = await Promise.all(Array.from({ length: 16 }, (_, idx) => mintToken(idx + 1)))

    // First user hits 40 OK, 41st rejected with 429 (DEFAULT_AI_USER_RPM = 40)
    for (let i = 0; i < 40; i += 1) {
      await service.invokeVisitorAi({
        slug: fakeSite.slug,
        origin: `https://${fakeSite.slug}.congjianai.com`,
        visitorToken: tokens[0],
        body: { messages: [{ role: 'user', content: 'hi' }] },
        verifyActiveUser: async () => true,
      })
    }
    await assert.rejects(
      () =>
        service.invokeVisitorAi({
          slug: fakeSite.slug,
          origin: `https://${fakeSite.slug}.congjianai.com`,
          visitorToken: tokens[0],
          body: { messages: [{ role: 'user', content: 'hi' }] },
          verifyActiveUser: async () => true,
        }),
      (err: unknown) => err instanceof SitesError && err.code === 'RATE_LIMITED' && err.status === 429,
    )

    // Remaining 14 users (users 2..15) × 40 = 560 more calls (total 600 site calls) all succeed!
    for (let u = 1; u < 15; u += 1) {
      for (let i = 0; i < 40; i += 1) {
        await service.invokeVisitorAi({
          slug: fakeSite.slug,
          origin: `https://${fakeSite.slug}.congjianai.com`,
          visitorToken: tokens[u],
          body: { messages: [{ role: 'user', content: 'hi' }] },
          verifyActiveUser: async () => true,
        })
      }
    }

    // 16th user's 1st call = 601st site call -> rejected with 429 (DEFAULT_AI_SITE_RPM = 600)
    await assert.rejects(
      () =>
        service.invokeVisitorAi({
          slug: fakeSite.slug,
          origin: `https://${fakeSite.slug}.congjianai.com`,
          visitorToken: tokens[15],
          body: { messages: [{ role: 'user', content: 'hi' }] },
          verifyActiveUser: async () => true,
        }),
      (err: unknown) => err instanceof SitesError && err.code === 'RATE_LIMITED' && err.status === 429,
    )
  })
})
