import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { signAccess } from '../../auth/jwt.js'
import type { RequestContext } from '../../http/handlers.js'
import { dispatchSitesBrowserRoute } from '../browserHttp.js'
import type { SitesEdgeClientExtended } from '../siteOverhaulTypes.js'
import type { SitesRepo } from '../repo.js'
import { SitesService } from '../service.js'
import {
  type PlaywrightBrowserLike,
  type PlaywrightChromiumLike,
  type PlaywrightRouteLike,
  SiteThumbnailService,
  isBlockedSsrfHostname,
  isPrivateOrReservedIp,
  resolveSiteThumbnailBrowserExecutable,
  validateThumbnailTargetUrl,
} from '../siteThumbnailService.js'
import {
  type SiteAccessRole,
  SitesError,
  type UserSiteRow,
  encodeSiteBundle,
  verifySitePreviewToken,
} from '../types.js'

const JWT_SECRET = 'test-jwt-secret-for-site-thumbnails-123456'
const EDGE_SECRET = 'test-edge-secret-for-site-thumbnails-abcdef'
const BASE_DOMAIN = 'congjianai.com'

const tmpDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeFakeWebp(label: string): Buffer {
  return Buffer.from(`RIFF-FAKE-WEBP-${label}`, 'utf8')
}

interface MockPlaywrightController {
  chromium: PlaywrightChromiumLike
  activeCaptures: number
  maxObservedConcurrency: number
  totalCaptures: number
  launchCount: number
  closeCount: number
  capturedUrls: string[]
  routeDecisions: Array<{ url: string; action: 'abort' | 'continue' }>
}

function createMockPlaywright(opts?: {
  delayMs?: number
  failNetworkIdleOnce?: boolean
  subrequestsToSimulate?: string[]
  onGoto?: (url: string, waitUntil?: string) => Promise<void> | void
}): MockPlaywrightController {
  const ctrl: MockPlaywrightController = {
    chromium: null as unknown as PlaywrightChromiumLike,
    activeCaptures: 0,
    maxObservedConcurrency: 0,
    totalCaptures: 0,
    launchCount: 0,
    closeCount: 0,
    capturedUrls: [],
    routeDecisions: [],
  }

  let networkIdleFailures = 0

  ctrl.chromium = {
    async launch() {
      ctrl.launchCount += 1
      let connected = true
      const browser: PlaywrightBrowserLike = {
        isConnected: () => connected,
        on() {},
        async close() {
          if (connected) {
            connected = false
            ctrl.closeCount += 1
          }
        },
        async newContext() {
          return {
            async newPage() {
              let routeHandler: ((route: PlaywrightRouteLike) => Promise<void> | void) | null = null
              let currentUrl = 'about:blank'
              return {
                async route(_pattern, handler) {
                  routeHandler = handler
                },
                url: () => currentUrl,
                async goto(url, gotoOpts) {
                  ctrl.activeCaptures += 1
                  ctrl.totalCaptures += 1
                  if (ctrl.activeCaptures > ctrl.maxObservedConcurrency) {
                    ctrl.maxObservedConcurrency = ctrl.activeCaptures
                  }
                  ctrl.capturedUrls.push(url)
                  try {
                    if (routeHandler) {
                      for (const subUrl of opts?.subrequestsToSimulate ?? []) {
                        let decision: 'abort' | 'continue' = 'continue'
                        await routeHandler({
                          request: () => ({ url: () => subUrl }),
                          async abort() {
                            decision = 'abort'
                          },
                          async continue() {
                            decision = 'continue'
                          },
                        })
                        ctrl.routeDecisions.push({ url: subUrl, action: decision })
                      }
                    }
                    if (opts?.onGoto) {
                      await opts.onGoto(url, gotoOpts?.waitUntil)
                    }
                    if (opts?.delayMs) {
                      await delay(opts.delayMs)
                    }
                    currentUrl = url
                    if (opts?.failNetworkIdleOnce && gotoOpts?.waitUntil === 'networkidle' && networkIdleFailures === 0) {
                      networkIdleFailures += 1
                      throw new Error('Timeout 8000ms exceeded while waiting for networkidle')
                    }
                  } finally {
                    ctrl.activeCaptures -= 1
                  }
                },
                async waitForLoadState() {},
                async waitForTimeout() {},
                async screenshot() {
                  return Buffer.from(`RAW-PNG:${currentUrl}`, 'utf8')
                },
              }
            },
            async close() {},
          }
        },
      }
      return browser
    },
  }

  return ctrl
}

function makeSiteRow(overrides: Partial<UserSiteRow> = {}): UserSiteRow {
  const now = new Date('2026-12-03T12:00:00.000Z')
  return {
    id: 'site_1',
    userId: 1,
    accessRole: 'owner',
    ownerEmail: 'owner@example.com',
    ownerDisplayName: 'Owner',
    collaboratorCount: 1,
    slug: 'demo-app',
    customDomain: null,
    customDomainVerified: false,
    customDomainToken: null,
    originSessionId: null,
    hasServerApi: false,
    title: 'Demo App',
    visibility: 'public',
    passwordSalt: null,
    passwordHash: null,
    spaMode: false,
    allowIndexing: true,
    sourceDir: null,
    previewAclVersion: 2,
    previewAclTargetVersion: undefined,
    envDigest: '',
    fileCount: 2,
    sizeBytes: 512,
    contentSha256: 'a'.repeat(64),
    edgeRevision: 3,
    createdAt: now,
    updatedAt: now,
    lastPublishedAt: now,
    ...overrides,
  }
}

describe('SiteThumbnailService', () => {
  test('browser resolution respects priority and degrades gracefully when unavailable', async () => {
    const dir = makeTempDir('oc-thumb-browser-')
    const customChrome = join(dir, 'custom-chrome')
    const e2eChrome = join(dir, 'e2e-chrome')
    writeFileSync(customChrome, 'bin')
    writeFileSync(e2eChrome, 'bin')

    assert.equal(
      resolveSiteThumbnailBrowserExecutable({
        OC_SITES_THUMB_BROWSER: customChrome,
        OC_E2E_BROWSER: e2eChrome,
      }),
      customChrome,
    )
    assert.equal(
      resolveSiteThumbnailBrowserExecutable({
        OC_SITES_THUMB_BROWSER: join(dir, 'missing-chrome'),
        OC_E2E_BROWSER: e2eChrome,
      }),
      null,
    )

    const svc = new SiteThumbnailService({
      baseDomain: BASE_DOMAIN,
      storageDir: join(dir, 'thumbs'),
      browserExecutable: null,
    })
    await assert.rejects(
      () =>
        svc.capture({
          siteId: 'site_no_browser',
          slug: 'demo',
          revision: 1,
          targetUrl: `https://demo.${BASE_DOMAIN}/`,
        }),
      (err: unknown) => err instanceof SitesError && err.code === 'THUMBNAIL_BROWSER_UNAVAILABLE' && err.status === 503,
    )
  })

  test('SSRF & target URL validation blocks private IPs, loopback, metadata, DNS rebinding, and mismatched hosts', async () => {
    // Direct IP checks
    for (const badIp of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
    ]) {
      assert.equal(isPrivateOrReservedIp(badIp), true, `expected private/reserved: ${badIp}`)
    }
    for (const goodIp of ['8.8.8.8', '1.1.1.1', '104.21.10.2', '2606:4700::1111']) {
      assert.equal(isPrivateOrReservedIp(goodIp), false, `expected public: ${goodIp}`)
    }

    for (const badHost of ['localhost', 'a.localhost', 'metadata.google.internal', '0x7f000001', '2130706433']) {
      assert.equal(isBlockedSsrfHostname(badHost), true, `expected blocked hostname: ${badHost}`)
    }

    // Target URL must match managed domain or verified custom domain
    assert.doesNotThrow(() =>
      validateThumbnailTargetUrl(
        `https://alpha.${BASE_DOMAIN}/__oc_site_preview_bootstrap?code=abc`,
        { slug: 'alpha', customDomain: null, customDomainVerified: false },
        BASE_DOMAIN,
      ),
    )
    assert.doesNotThrow(() =>
      validateThumbnailTargetUrl(
        'https://shop.example.org/',
        { slug: 'alpha', customDomain: 'shop.example.org', customDomainVerified: true },
        BASE_DOMAIN,
      ),
    )
    assert.throws(
      () =>
        validateThumbnailTargetUrl(
          'https://shop.example.org/',
          { slug: 'alpha', customDomain: 'shop.example.org', customDomainVerified: false },
          BASE_DOMAIN,
        ),
      (err: unknown) => err instanceof SitesError && err.status === 403,
    )
    assert.throws(
      () =>
        validateThumbnailTargetUrl(
          'https://evil.example.com/',
          { slug: 'alpha', customDomain: null, customDomainVerified: false },
          BASE_DOMAIN,
        ),
      (err: unknown) => err instanceof SitesError && err.status === 403,
    )
    assert.throws(
      () =>
        validateThumbnailTargetUrl(
          `http://alpha.${BASE_DOMAIN}/`,
          { slug: 'alpha', customDomain: null, customDomainVerified: false },
          BASE_DOMAIN,
        ),
      (err: unknown) => err instanceof SitesError && err.status === 400,
    )

    // Verify page.route intercepts internal/SSRF subrequests including DNS-to-private-IP
    const dir = makeTempDir('oc-thumb-ssrf-')
    const mock = createMockPlaywright({
      subrequestsToSimulate: [
        `https://alpha.${BASE_DOMAIN}/app.js`,
        'https://cdn.public.example/font.woff2',
        'data:image/png;base64,AAAA',
        'http://127.0.0.1:18789/internal',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.8/secret',
        'http://172.16.1.2/admin',
        'http://192.168.1.50/',
        'http://[::1]:8080/',
        'http://[fc00::1]/',
        'http://localhost:3000/',
        'https://rebind.evil.test/steal',
        'file:///etc/passwd',
      ],
    })
    const svc = new SiteThumbnailService({
      baseDomain: BASE_DOMAIN,
      storageDir: dir,
      browserExecutable: '/fake/chrome',
      settleDelayMs: 0,
      loadChromium: () => mock.chromium,
      encodeWebp: async (raw) => makeFakeWebp(raw.toString('utf8')),
      resolveHostIps: async (host) => {
        if (host === 'rebind.evil.test') return ['127.0.0.1']
        return ['104.21.10.2']
      },
    })

    await svc.capture({
      siteId: 'site_ssrf',
      slug: 'alpha',
      revision: 1,
      targetUrl: `https://alpha.${BASE_DOMAIN}/`,
    })
    await svc.close()

    const byUrl = new Map(mock.routeDecisions.map((d) => [d.url, d.action]))
    assert.equal(byUrl.get(`https://alpha.${BASE_DOMAIN}/app.js`), 'continue')
    assert.equal(byUrl.get('https://cdn.public.example/font.woff2'), 'continue')
    assert.equal(byUrl.get('data:image/png;base64,AAAA'), 'continue')
    for (const blocked of [
      'http://127.0.0.1:18789/internal',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.8/secret',
      'http://172.16.1.2/admin',
      'http://192.168.1.50/',
      'http://[::1]:8080/',
      'http://[fc00::1]/',
      'http://localhost:3000/',
      'https://rebind.evil.test/steal',
      'file:///etc/passwd',
    ]) {
      assert.equal(byUrl.get(blocked), 'abort', `expected SSRF route abort for ${blocked}`)
    }
  })

  test('enforces maxConcurrency=2, per-siteId singleflight dedupe, revision coalescing, networkidle fallback, and idle browser close', async () => {
    const dir = makeTempDir('oc-thumb-queue-')
    const mock = createMockPlaywright({
      delayMs: 35,
      failNetworkIdleOnce: true,
    })
    const svc = new SiteThumbnailService({
      baseDomain: BASE_DOMAIN,
      storageDir: dir,
      maxConcurrency: 2,
      idleCloseMs: 60,
      settleDelayMs: 0,
      browserExecutable: '/fake/chrome',
      loadChromium: () => mock.chromium,
      encodeWebp: async (raw) => makeFakeWebp(raw.toString('utf8')),
      resolveHostIps: async () => ['104.21.10.2'],
    })

    // 1. Concurrency cap across 4 distinct sites + duplicate same-siteId singleflight
    const p1a = svc.capture({ siteId: 's1', slug: 's1', revision: 1, targetUrl: `https://s1.${BASE_DOMAIN}/` })
    const p1b = svc.capture({ siteId: 's1', slug: 's1', revision: 1, targetUrl: `https://s1.${BASE_DOMAIN}/` })
    const p2 = svc.capture({ siteId: 's2', slug: 's2', revision: 1, targetUrl: `https://s2.${BASE_DOMAIN}/` })
    const p3 = svc.capture({ siteId: 's3', slug: 's3', revision: 1, targetUrl: `https://s3.${BASE_DOMAIN}/` })
    const p4 = svc.capture({ siteId: 's4', slug: 's4', revision: 1, targetUrl: `https://s4.${BASE_DOMAIN}/` })

    const [m1a, m1b, m2, m3, m4] = await Promise.all([p1a, p1b, p2, p3, p4])
    assert.equal(m1a.sha256, m1b.sha256)
    assert.equal(m2.revision, 1)
    assert.equal(m3.revision, 1)
    assert.equal(m4.revision, 1)
    assert.equal(mock.maxObservedConcurrency, 2)
    assert.equal(mock.totalCaptures, 4, 'duplicate s1 capture must dedupe into single flight')
    assert.equal(mock.launchCount, 1, 'lazy singleton Chromium should launch once')

    // 2. Newer revision arriving while s1 is in flight queues sequentially and finishes with latest rev
    const first = svc.capture({ siteId: 's1', slug: 's1', revision: 2, targetUrl: `https://s1.${BASE_DOMAIN}/` })
    const second = svc.capture({ siteId: 's1', slug: 's1', revision: 3, targetUrl: `https://s1.${BASE_DOMAIN}/` })
    const [rFirst, rSecond] = await Promise.all([first, second])
    assert.equal(rFirst.revision, 2)
    assert.equal(rSecond.revision, 3)
    const saved = await svc.readThumbnail('s1')
    assert.ok(saved)
    assert.equal(saved.meta.revision, 3)

    // 3. Idle timer automatically closes browser
    await delay(110)
    assert.equal(mock.closeCount, 1, 'idle browser must auto-close after idleCloseMs')
  })

  test('deleteThumbnail cleans files and prevents in-flight capture from resurrecting deleted site', async () => {
    const dir = makeTempDir('oc-thumb-delete-')
    let entered!: () => void
    let release!: () => void
    const navigating = new Promise<void>((resolve) => { entered = resolve })
    const hold = new Promise<void>((resolve) => { release = resolve })
    const mock = createMockPlaywright({
      onGoto: async () => {
        entered()
        await hold
      },
    })
    const svc = new SiteThumbnailService({
      baseDomain: BASE_DOMAIN,
      storageDir: dir,
      settleDelayMs: 0,
      browserExecutable: '/fake/chrome',
      loadChromium: () => mock.chromium,
      encodeWebp: async (raw) => makeFakeWebp(raw.toString('utf8')),
      resolveHostIps: async () => ['104.21.10.2'],
    })

    const inFlight = svc.capture({
      siteId: 's_del',
      slug: 's-del',
      revision: 1,
      targetUrl: `https://s-del.${BASE_DOMAIN}/`,
    })
    const deleted = assert.rejects(inFlight, (err: unknown) => err instanceof SitesError && err.code === 'SITE_NOT_FOUND')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        navigating,
        deleted.then(() => assert.fail('capture ended before delete')),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('capture never entered navigation')), 2_000)
        }),
      ])
      await svc.deleteThumbnail('s_del')
      release()
      await deleted
      assert.equal(existsSync(join(dir, 's_del.webp')), false)
      assert.equal(existsSync(join(dir, 's_del.meta.json')), false)
    } finally {
      clearTimeout(timer)
      release()
      await svc.close()
    }
  })
})

describe('SitesService + browserHttp thumbnail routes', () => {
  test('supports 202 pending, 200 WebP + ETag + 304, viewer/editor/owner ACL, refresh, publish trigger, and delete cleanup', async () => {
    const dir = makeTempDir('oc-thumb-http-')
    const mock = createMockPlaywright({ delayMs: 25 })
    const thumbSvc = new SiteThumbnailService({
      baseDomain: BASE_DOMAIN,
      storageDir: dir,
      settleDelayMs: 0,
      browserExecutable: '/fake/chrome',
      loadChromium: () => mock.chromium,
      encodeWebp: async (raw) => makeFakeWebp(`${raw.toString('utf8')}-${mock.totalCaptures}`),
      resolveHostIps: async () => ['104.21.10.2'],
    })

    const sitesBySlug = new Map<string, UserSiteRow>([
      ['demo-app', makeSiteRow({ id: 'site_demo', slug: 'demo-app', visibility: 'password', edgeRevision: 2 })],
      ['off-app', makeSiteRow({ id: 'site_off', slug: 'off-app', visibility: 'disabled', edgeRevision: 1 })],
    ])
    const roleByUserAndSlug = new Map<string, SiteAccessRole>([
      ['1:demo-app', 'owner'],
      ['2:demo-app', 'editor'],
      ['3:demo-app', 'viewer'],
      ['1:off-app', 'owner'],
    ])

    const repo = {
      async listUnleasedPendingByUser() {
        return []
      },
      async listByUser(userId: number) {
        return Array.from(sitesBySlug.values())
          .filter((s) => roleByUserAndSlug.has(`${userId}:${s.slug}`))
          .map((s) => ({ ...s, accessRole: roleByUserAndSlug.get(`${userId}:${s.slug}`)! }))
      },
      async getByUserAndSlug(userId: number, slug: string) {
        const base = sitesBySlug.get(slug)
        const role = roleByUserAndSlug.get(`${userId}:${slug}`)
        if (!base || !role) return null
        return { ...base, accessRole: role }
      },
      async countByUser() {
        return sitesBySlug.size
      },
      async beginPublishReservation(input: {
        userId: number
        slug: string
        title: string
        visibility: UserSiteRow['visibility']
      }) {
        const existing = sitesBySlug.get(input.slug)
        const nextRev = (existing?.edgeRevision ?? 0) + 1
        const siteId = existing?.id ?? `site_${input.slug.replace(/[^a-z0-9]/g, '_')}`
        return {
          siteId,
          ownerUserId: existing?.userId ?? input.userId,
          accessRole: 'owner' as SiteAccessRole,
          leaseId: 'lease-pub',
          isNewPlaceholder: !existing,
          edgeRevision: nextRev,
          baseRevision: existing?.edgeRevision ?? 0,
          existing: existing ?? null,
        }
      },
      async commitPublish(input: {
        siteId: string
        userId: number
        edgeRevision: number
        fileCount: number
        sizeBytes: number
        contentSha256: string
      }) {
        const row = makeSiteRow({
          id: input.siteId,
          userId: input.userId,
          slug: 'fresh-pub',
          visibility: 'password',
          edgeRevision: input.edgeRevision,
          fileCount: input.fileCount,
          sizeBytes: input.sizeBytes,
          contentSha256: input.contentSha256,
        })
        sitesBySlug.set(row.slug, row)
        roleByUserAndSlug.set(`${input.userId}:${row.slug}`, 'owner')
        return row
      },
      async listSiteEnvRows() {
        return []
      },
      async abortPublishPlaceholder() {},
      async releaseLease() {},
      async prepareDelete(_userId: number, slug: string) {
        const site = sitesBySlug.get(slug)!
        return { site, leaseId: 'lease-del', deleteRevision: site.edgeRevision + 1 }
      },
      async commitDelete(_siteId: string) {
        for (const [slug, row] of sitesBySlug) {
          if (row.id === _siteId) sitesBySlug.delete(slug)
        }
      },
    } as unknown as SitesRepo

    const edge = {
      async pushBundle() {
        return { ok: true }
      },
      async deleteSite() {
        return { ok: true }
      },
    } as unknown as SitesEdgeClientExtended

    const service = new SitesService({
      enabled: true,
      baseDomain: BASE_DOMAIN,
      edgeSecret: EDGE_SECRET,
      repo,
      edge,
      thumbnailService: thumbSvc,
    })

    const server = createServer((req, res) => {
      const ctx = {
        requestId: 'req-thumb-test',
        clientIp: '127.0.0.1',
        authBoundIp: '127.0.0.1',
        userAgent: 'test',
        log: { info() {}, warn() {}, error() {}, child() { return this } },
      } as unknown as RequestContext
      void dispatchSitesBrowserRoute(req, res, ctx, {
        jwtSecret: JWT_SECRET,
        sites: service,
        verifyActiveAccount: async () => true,
      }).catch((err) => {
        if (res.headersSent) return
        const e = err as { status?: number; code?: string; message?: string; extraHeaders?: Record<string, string> }
        if (e.extraHeaders) {
          for (const [k, v] of Object.entries(e.extraHeaders)) res.setHeader(k, v)
        }
        res.statusCode = e.status ?? 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: { code: e.code ?? 'ERR', message: e.message ?? 'err' } }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const ownerTok = (await signAccess({ sub: '1', role: 'user' }, JWT_SECRET, { ttlSeconds: 3600 })).token
      const editorTok = (await signAccess({ sub: '2', role: 'user' }, JWT_SECRET, { ttlSeconds: 3600 })).token
      const viewerTok = (await signAccess({ sub: '3', role: 'user' }, JWT_SECRET, { ttlSeconds: 3600 })).token
      const strangerTok = (await signAccess({ sub: '99', role: 'user' }, JWT_SECRET, { ttlSeconds: 3600 })).token

      // 1. Missing thumbnail on active password site -> 202 pending + background singleflight capture via preview bootstrap!
      const rPending = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${viewerTok}` },
      })
      assert.equal(rPending.status, 202)
      assert.equal(rPending.headers.get('x-thumbnail-status'), 'pending')
      const pendingJson = (await rPending.json()) as { status: string; revision: number }
      assert.equal(pendingJson.status, 'pending')
      assert.equal(pendingJson.revision, 2)

      // Wait deterministically for background capture to finish (tolerant under heavy CI load)
      for (let i = 0; i < 100 && !existsSync(join(dir, 'site_demo.meta.json')); i += 1) {
        await delay(25)
      }

      // Verify capture used signed preview bootstrap URL (bypasses password gate & skips PV analytics)
      assert.ok(mock.capturedUrls.length >= 1)
      const capUrl = new URL(mock.capturedUrls[0]!)
      assert.equal(capUrl.hostname, `demo-app.${BASE_DOMAIN}`)
      assert.equal(capUrl.pathname, '/__oc_site_preview_bootstrap')
      const verifiedToken = verifySitePreviewToken({
        secret: EDGE_SECRET,
        token: capUrl.searchParams.get('code') ?? undefined,
        expectedSlug: 'demo-app',
        expectedKind: 'boot',
      })
      assert.ok(verifiedToken, 'thumbnail capture must sign a valid preview boot token')
      assert.equal(verifiedToken.siteId, 'site_demo')

      // 2. Viewer reads cached thumbnail -> 200 image/webp + ETag + Cache-Control
      const rReady = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${viewerTok}` },
      })
      assert.equal(rReady.status, 200)
      assert.equal(rReady.headers.get('content-type'), 'image/webp')
      assert.equal(rReady.headers.get('cache-control'), 'private, max-age=300')
      const etag = rReady.headers.get('etag')
      assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'))
      const imgBytes = Buffer.from(await rReady.arrayBuffer())
      assert.ok(imgBytes.length > 0)

      // 3. If-None-Match matching ETag -> 304 Not Modified
      const r304 = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${viewerTok}`, 'If-None-Match': etag },
      })
      assert.equal(r304.status, 304)
      assert.equal((await r304.arrayBuffer()).byteLength, 0)

      // 3b. Stale revision thumbnail -> 200 + X-Thumbnail-Revalidating=1 + Cache-Control: no-store + auto background recapture
      const metaPath = join(dir, 'site_demo.meta.json')
      const staleMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as { revision: number }
      writeFileSync(metaPath, JSON.stringify({ ...staleMeta, revision: 1 }))
      const rStale = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${viewerTok}`, 'If-None-Match': etag },
      })
      assert.equal(rStale.status, 200)
      assert.equal(rStale.headers.get('x-thumbnail-revalidating'), '1')
      assert.equal(rStale.headers.get('cache-control'), 'no-store')
      for (let i = 0; i < 100; i += 1) {
        const cur = JSON.parse(readFileSync(metaPath, 'utf8')) as { revision: number }
        if (cur.revision >= 2) break
        await delay(25)
      }
      const rFreshAfterAuto = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${viewerTok}` },
      })
      assert.equal(rFreshAfterAuto.status, 200)
      assert.equal(rFreshAfterAuto.headers.get('x-thumbnail-revalidating'), null)
      assert.equal(rFreshAfterAuto.headers.get('cache-control'), 'private, max-age=300')

      // 4. Stranger (no ACL) gets 404; unauthenticated gets 401
      const rStranger = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`, {
        headers: { Authorization: `Bearer ${strangerTok}` },
      })
      assert.equal(rStranger.status, 404)
      const rNoAuth = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail`)
      assert.equal(rNoAuth.status, 401)

      // 5. Disabled site with no thumbnail -> 404 (and does NOT enqueue capture)
      const capturesBeforeDisabled = mock.totalCaptures
      const rDisabled404 = await fetch(`${baseUrl}/api/sites/off-app/thumbnail`, {
        headers: { Authorization: `Bearer ${ownerTok}` },
      })
      assert.equal(rDisabled404.status, 404)
      assert.equal(mock.totalCaptures, capturesBeforeDisabled)

      // 6. POST /thumbnail/refresh: viewer -> 403, editor -> 200, disabled -> 409
      const rViewerRefresh = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerTok}` },
      })
      assert.equal(rViewerRefresh.status, 403)

      const rEditorRefresh = await fetch(`${baseUrl}/api/sites/demo-app/thumbnail/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${editorTok}` },
      })
      assert.equal(rEditorRefresh.status, 200)
      const refreshed = (await rEditorRefresh.json()) as { ok: boolean; capturedAt: string; revision: number }
      assert.equal(refreshed.ok, true)
      assert.equal(refreshed.revision, 2)
      assert.ok(typeof refreshed.capturedAt === 'string' && refreshed.capturedAt.length > 0)

      const rDisabledRefresh = await fetch(`${baseUrl}/api/sites/off-app/thumbnail/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerTok}` },
      })
      assert.equal(rDisabledRefresh.status, 409)

      // 7. publishSite triggers async non-blocking capture, and deleteSite removes cached cover files
      const bundle = encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>Hello</h1>', 'utf8') },
      ])
      const pubDto = await service.publishSite(1, {
        slug: 'fresh-pub',
        title: 'Fresh Site',
        visibility: 'password',
        password: 'secret-password-123',
        gzippedBundle: bundle.gzipped,
      })
      assert.equal(pubDto.slug, 'fresh-pub')
      for (let i = 0; i < 100 && !existsSync(join(dir, `${pubDto.id}.meta.json`)); i += 1) {
        await delay(25)
      }
      assert.equal(existsSync(join(dir, `${pubDto.id}.webp`)), true)
      assert.equal(existsSync(join(dir, `${pubDto.id}.meta.json`)), true)

      await service.deleteSite(1, 'fresh-pub')
      await delay(20)
      assert.equal(existsSync(join(dir, `${pubDto.id}.webp`)), false)
      assert.equal(existsSync(join(dir, `${pubDto.id}.meta.json`)), false)
    } finally {
      await thumbSvc.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('resolves ms-playwright cache directory when system chrome is absent', () => {
    const dir = makeTempDir('oc-thumb-pwcache-')
    const rev1200 = join(dir, '.cache', 'ms-playwright', 'chromium-1200', 'chrome-linux64')
    const rev1223 = join(dir, '.cache', 'ms-playwright', 'chromium-1223', 'chrome-linux64')
    mkdirSync(rev1200, { recursive: true })
    mkdirSync(rev1223, { recursive: true })
    writeFileSync(join(rev1200, 'chrome'), 'old')
    writeFileSync(join(rev1223, 'chrome'), 'new')
    const resolved = resolveSiteThumbnailBrowserExecutable({ HOME: dir })
    assert.ok(resolved !== null)
    // On hosts with /usr/bin/google-chrome, system chrome wins; otherwise newest chromium-1223 wins.
    assert.ok(
      resolved.endsWith('chromium-1223/chrome-linux64/chrome') ||
        resolved.startsWith('/usr/bin/'),
    )
  })
})
