import assert from 'node:assert/strict'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { signAccess } from '../../auth/jwt.js'
import { HttpError } from '../../http/util.js'
import { dispatchSitesBrowserRoute } from '../browserHttp.js'
import { runSiteApiWorker } from '../edgeApiRunner.js'
import { createHttpSitesEdgeClient, type SitesEdgeClient } from '../edgeClient.js'
import { assertValidSqliteBackupBuffer, restoreSiteDbBuffer } from '../edgeDbRestore.js'
import { resolvePublicSiteOrigin } from '../edgePublicHandlers.js'
import { resolveBetterSqliteModulePath, resolveBwrapBinary } from '../edgeSandbox.js'
import { createSitesEdgeServer } from '../edgeServer.js'
import { SQLITE_HEADER_MAGIC } from '../edgeSharedTypes.js'
import { SitesService } from '../service.js'
import { SITE_EDGE_V2_PREFIX, SitesError, encodeSiteBundle, type UserSiteRow } from '../types.js'
import type { SitesRepo } from '../repo.js'

const EDGE_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
const JWT_SECRET = 'test-jwt-secret-pr2b-sites-restore-origin-302-0123456789'

function hasBwrapAndSqlite(): boolean {
  try {
    resolveBwrapBinary()
    return resolveBetterSqliteModulePath() !== null
  } catch {
    return false
  }
}

type BetterSqliteCtor = new (
  p: string,
  o?: { readonly?: boolean; fileMustExist?: boolean },
) => {
  pragma(s: string): unknown
  exec(s: string): void
  prepare(s: string): { all(): Array<Record<string, unknown>>; run(...a: unknown[]): unknown }
  backup(dst: string): Promise<unknown>
  close(): void
}

function loadSqliteCtor(): BetterSqliteCtor {
  const modPath = resolveBetterSqliteModulePath()
  assert.ok(modPath, 'better-sqlite3 must be resolvable')
  const loaded = createRequire(import.meta.url)(modPath) as BetterSqliteCtor | { default: BetterSqliteCtor }
  return typeof loaded === 'function' ? loaded : loaded.default
}

async function createSqliteBuffer(
  workDir: string,
  name: string,
  setup: (db: InstanceType<BetterSqliteCtor>) => void,
): Promise<Buffer> {
  const Database = loadSqliteCtor()
  const srcPath = join(workDir, `${name}-src.db`)
  const bakPath = join(workDir, `${name}-bak.sqlite`)
  const db = new Database(srcPath)
  try {
    db.pragma('journal_mode = WAL')
    setup(db)
    await db.backup(bakPath)
  } finally {
    db.close()
  }
  return readFileSync(bakPath)
}

function sendHttp(opts: {
  port: number
  method?: string
  path: string
  host?: string
  headers?: Record<string, string>
  body?: Buffer | string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8')
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.host) headers.Host = opts.host
    if (bodyBuf !== undefined) headers['Content-Length'] = String(bodyBuf.length)
    const req = httpRequest(
      { hostname: '127.0.0.1', port: opts.port, method: opts.method ?? 'GET', path: opts.path, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', rejectPromise)
      },
    )
    req.on('error', rejectPromise)
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}

function createMinimalSitesRepo(initialRows: UserSiteRow[]): SitesRepo {
  const rows = [...initialRows]
  return {
    getByUserAndSlug: async (userId: number, slug: string) => {
      const row = rows.find((r) => r.slug === slug)
      if (!row) return null
      if (row.userId === userId) return { ...row, accessRole: 'owner' }
      if (userId === 2) return { ...row, accessRole: 'viewer' }
      return null
    },
    listByUser: async () => [],
    listPendingByUser: async () => [],
    listUnleasedPendingByUser: async () => [],
    listPendingAll: async () => [],
  } as unknown as SitesRepo
}

describe('PR-2B: SQLite backup restore + custom domain Origin + edgeSandbox cross-origin 302', () => {
  let workDir = ''
  let edgeDataRoot = ''
  let edgePort = 0
  let mockControlPort = 0
  let closeEdge: () => Promise<void>
  let closeMockControl: () => Promise<void>
  let edgeClient: SitesEdgeClient
  const controlHits: Array<{ method: string; url: string; origin?: string; auth?: string }> = []

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'oc-pr2b-sites-'))
    edgeDataRoot = join(workDir, 'edge-data')

    const mockControl = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const url = req.url ?? ''
        controlHits.push({
          method: req.method ?? 'GET',
          url,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        if (url.includes('/pay/runtime/orders/')) {
          res.end(
            JSON.stringify({
              order: {
                orderNo: 'sp_custom_1',
                status: 'paid',
                title: 'Pro Plan',
                amountCents: 1900,
                paidAt: '2026-12-11T00:00:00.000Z',
                expiresAt: null,
              },
            }),
          )
          return
        }
        res.end(
          JSON.stringify({
            id: 'chatcmpl-custom',
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
            echoedOrigin: req.headers.origin ?? null,
          }),
        )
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
      maxSiteBytes: 4 * 1024 * 1024,
      controlPlaneOrigin: `http://127.0.0.1:${mockControlPort}`,
      allowPrivateFetchForTest: true,
    })
    edgePort = (await edge.listen()).port
    closeEdge = edge.close
    edgeClient = createHttpSitesEdgeClient({ baseUrl: `http://127.0.0.1:${edgePort}`, secret: EDGE_SECRET })
  })

  after(async () => {
    await closeEdge?.()
    await closeMockControl?.()
    rmSync(workDir, { recursive: true, force: true })
  })

  test('resolvePublicSiteOrigin & custom-domain Origin forwarding for OAuth, Visitor AI, Site-Pay, and Server API', async () => {
    assert.equal(
      resolvePublicSiteOrigin({
        isHttps: true,
        hostHeader: 'shop.example.com',
        slug: 'my-shop',
        baseDomain: 'congjianai.com',
      }),
      'https://shop.example.com',
    )
    assert.equal(
      resolvePublicSiteOrigin({
        isHttps: false,
        hostHeader: 'shop.example.com.',
        slug: 'my-shop',
        baseDomain: 'congjianai.com',
      }),
      'https://shop.example.com',
    )
    assert.equal(
      resolvePublicSiteOrigin({
        isHttps: false,
        hostHeader: '127.0.0.1:8787',
        slug: 'my-shop',
        baseDomain: 'congjianai.com',
      }),
      'http://127.0.0.1:8787',
    )
    assert.equal(
      resolvePublicSiteOrigin({
        isHttps: true,
        hostHeader: '',
        slug: 'my-shop',
        baseDomain: 'congjianai.com',
      }),
      'https://my-shop.congjianai.com',
    )

    const bundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<h1>Custom Domain Site</h1>') },
      {
        path: '__oc_server/api.mjs',
        content: Buffer.from(
          'export default async function handler(ctx) {' +
            '  if (ctx.req.pathname === "/api/ai-origin") {' +
            '    const out = await ctx.ai.chat({ visitorToken: "ocsv1.test", messages: [{ role: "user", content: "hi" }] });' +
            '    return ctx.json({ out });' +
            '  }' +
            '  if (ctx.req.pathname === "/api/pay-origin") {' +
            '    const out = await ctx.pay.getOrder("sp_custom_1");' +
            '    return ctx.json({ out });' +
            '  }' +
            '  return ctx.json({ ok: true });' +
            '}',
        ),
      },
    ]).gzipped

    await edgeClient.pushBundle({
      slug: 'custom-origin-app',
      revision: 1,
      gzippedBundle: bundle,
      hasServerApi: true,
      meta: {
        siteId: '11111111-1111-4111-8111-111111111111',
        title: 'Custom Origin App',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        hasServerApi: true,
        customDomain: 'custom-ai.example.com',
      },
    })

    // 1. OAuth login redirect_uri uses custom domain
    const oauthRes = await sendHttp({
      port: edgePort,
      path: '/__oc_site_auth/login?redirect=/dashboard&state=st-custom',
      host: 'custom-ai.example.com',
      headers: { 'X-Forwarded-Proto': 'https' },
    })
    assert.equal(oauthRes.status, 302)
    const oauthLoc = new URL(String(oauthRes.headers.location ?? ''))
    assert.equal(oauthLoc.searchParams.get('redirect_uri'), 'https://custom-ai.example.com/dashboard')

    // 2. Public Visitor AI proxy forwards custom domain Origin
    controlHits.length = 0
    const aiRes = await sendHttp({
      port: edgePort,
      method: 'POST',
      path: '/__oc_site_ai/v1/chat/completions',
      host: 'custom-ai.example.com',
      headers: {
        'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/json',
        Authorization: 'Bearer ocsv1.visitor-tok-123',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], stream: false }),
    })
    assert.equal(aiRes.status, 200, aiRes.text)
    assert.equal(JSON.parse(aiRes.text).echoedOrigin, 'https://custom-ai.example.com')
    assert.equal(controlHits.at(-1)?.origin, 'https://custom-ai.example.com')

    // 3. Public Site-Pay order proxy forwards custom domain Origin
    const payRes = await sendHttp({
      port: edgePort,
      method: 'GET',
      path: '/__oc_site_pay/orders/sp_custom_1',
      host: 'custom-ai.example.com',
      headers: { 'X-Forwarded-Proto': 'https' },
    })
    assert.equal(payRes.status, 200, payRes.text)
    assert.equal(controlHits.at(-1)?.origin, 'https://custom-ai.example.com')

    // 4. Server API worker ctx.ai.chat & ctx.pay.getOrder also forward custom domain Origin
    if (hasBwrapAndSqlite()) {
      const apiAi = await sendHttp({
        port: edgePort,
        path: '/api/ai-origin',
        host: 'custom-ai.example.com',
        headers: { 'X-Forwarded-Proto': 'https' },
      })
      assert.equal(apiAi.status, 200, apiAi.text)
      assert.equal(controlHits.at(-1)?.origin, 'https://custom-ai.example.com')

      const apiPay = await sendHttp({
        port: edgePort,
        path: '/api/pay-origin',
        host: 'custom-ai.example.com',
        headers: { 'X-Forwarded-Proto': 'https' },
      })
      assert.equal(apiPay.status, 200, apiPay.text)
      assert.equal(controlHits.at(-1)?.origin, 'https://custom-ai.example.com')
    }
  })

  test('SQLite backup restore: valid restore replaces WAL DB atomically; rejects bad magic, corrupt DB, over page_count, symlink, and unauthorized users', async () => {
    // Fast host-side validation checks
    assert.throws(
      () => assertValidSqliteBackupBuffer(Buffer.from('not a sqlite file')),
      (e: unknown) => e instanceof SitesError && e.status === 400,
    )
    assert.throws(
      () => assertValidSqliteBackupBuffer(Buffer.alloc(200, 0x20)),
      (e: unknown) => e instanceof SitesError && e.status === 400,
    )

    if (!hasBwrapAndSqlite()) return

    const siteId = '22222222-2222-4222-8222-222222222222'
    await edgeClient.pushBundle({
      slug: 'restore-app',
      revision: 1,
      gzippedBundle: encodeSiteBundle([{ path: 'index.html', content: Buffer.from('<h1>Restore</h1>') }]).gzipped,
      meta: {
        siteId,
        title: 'Restore App',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        hasServerApi: true,
      },
    })

    // Seed original live DB in WAL mode
    await edgeClient.executeDbSql({
      slug: 'restore-app',
      siteId,
      expectedRevision: 1,
      sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)',
    })
    await edgeClient.executeDbSql({
      slug: 'restore-app',
      siteId,
      expectedRevision: 1,
      sql: 'INSERT INTO notes (text) VALUES (?)',
      params: ['original-row'],
    })

    // Prepare a valid replacement backup buffer with different table/rows
    const goodBackup = await createSqliteBuffer(workDir, 'good-restore', (db) => {
      db.exec('CREATE TABLE contacts (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
      db.prepare('INSERT INTO contacts (name) VALUES (?)').run('Alice')
      db.prepare('INSERT INTO contacts (name) VALUES (?)').run('Bob')
    })
    assert.ok(SQLITE_HEADER_MAGIC.equals(goodBackup.subarray(0, 16)))

    // 1. Reject invalid magic header via Edge
    await assert.rejects(
      () =>
        edgeClient.restoreSiteDb!({
          slug: 'restore-app',
          siteId,
          expectedRevision: 1,
          buffer: Buffer.alloc(4096, 0x41),
        }),
      (e: unknown) => e instanceof SitesError && e.status === 400,
    )

    // 2. Reject corrupted SQLite (valid 16-byte magic header + garbage body) and preserve original live DB!
    const corruptBuf = Buffer.alloc(4096, 0xaa)
    SQLITE_HEADER_MAGIC.copy(corruptBuf, 0)
    await assert.rejects(
      () =>
        edgeClient.restoreSiteDb!({
          slug: 'restore-app',
          siteId,
          expectedRevision: 1,
          buffer: corruptBuf,
        }),
      (e: unknown) => e instanceof SitesError && e.status === 400,
    )
    const stillOriginal = await edgeClient.executeDbSql({
      slug: 'restore-app',
      siteId,
      expectedRevision: 1,
      sql: 'SELECT text FROM notes',
      readOnly: true,
    })
    assert.deepEqual(stillOriginal.rows, [{ text: 'original-row' }])

    // 3. Reject DB exceeding page_count cap (tight maxPageCount=2 on a 10+ page DB)
    const multiPageBackup = await createSqliteBuffer(workDir, 'big-pages', (db) => {
      db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB)')
      for (let i = 0; i < 6; i += 1) {
        db.prepare('INSERT INTO blobs (payload) VALUES (zeroblob(4096))').run()
      }
    })
    const siteDir = join(edgeDataRoot, 'sites', 'restore-app')
    await assert.rejects(
      () => restoreSiteDbBuffer(siteDir, multiPageBackup, 'restore-app', { maxPageCount: 2 }),
      (e: unknown) => e instanceof SitesError && e.status === 413,
    )

    // 4. Reject symlink attack on site.db without modifying target
    const symlinkSiteDir = join(workDir, 'symlink-restore-site')
    mkdirSync(join(symlinkSiteDir, 'data'), { recursive: true })
    const outsideTarget = join(workDir, 'outside-secret.db')
    writeFileSync(outsideTarget, 'OUTSIDE_PROTECTED_CONTENT')
    symlinkSync(outsideTarget, join(symlinkSiteDir, 'data', 'site.db'))
    await assert.rejects(
      () => restoreSiteDbBuffer(symlinkSiteDir, goodBackup, 'symlink-restore'),
      (e: unknown) => e instanceof SitesError && e.status === 400,
    )
    assert.equal(readFileSync(outsideTarget, 'utf8'), 'OUTSIDE_PROTECTED_CONTENT')

    // 5. Full Control-Plane POST /api/sites/:slug/db/restore -> SitesService -> Edge -> Sandbox
    const row: UserSiteRow = {
      id: siteId,
      userId: 1,
      slug: 'restore-app',
      title: 'Restore App',
      visibility: 'public',
      passwordSalt: null,
      passwordHash: null,
      spaMode: true,
      allowIndexing: true,
      customDomain: null,
      customDomainVerified: false,
      customDomainToken: null,
      hasServerApi: true,
      sourceDir: null,
      originSessionId: null,
      envDigest: '',
      fileCount: 1,
      sizeBytes: 128,
      contentSha256: 'a'.repeat(64),
      edgeRevision: 1,
      previewAclVersion: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastPublishedAt: new Date(),
    }
    const sitesService = new SitesService({
      enabled: true,
      baseDomain: 'congjianai.com',
      maxPerUser: 10,
      maxSiteBytes: 4 * 1024 * 1024,
      edgeSecret: EDGE_SECRET,
      repo: createMinimalSitesRepo([row]),
      edge: edgeClient,
    })

    const controlServer = createServer((req, res) => {
      void dispatchSitesBrowserRoute(
        req,
        res,
        {} as never,
        { jwtSecret: JWT_SECRET, sites: sitesService, skipDbActiveCheck: true },
      ).catch((err) => {
        if (err instanceof HttpError) {
          res.statusCode = err.status
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: { code: err.code, message: err.message } }))
          return
        }
        res.statusCode = 500
        res.end(JSON.stringify({ error: { code: 'INTERNAL', message: String(err) } }))
      })
    })
    await new Promise<void>((r) => controlServer.listen(0, '127.0.0.1', () => r()))
    const ctrlPort = (controlServer.address() as { port: number }).port
    try {
      const ownerJwt = (await signAccess({ sub: '1', role: 'user' }, JWT_SECRET)).token
      const viewerJwt = (await signAccess({ sub: '2', role: 'user' }, JWT_SECRET)).token
      const outsiderJwt = (await signAccess({ sub: '3', role: 'user' }, JWT_SECRET)).token

      // Viewer rejected with 403
      const viewerRes = await sendHttp({
        port: ctrlPort,
        method: 'POST',
        path: '/api/sites/restore-app/db/restore',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/x-sqlite3' },
        body: goodBackup,
      })
      assert.equal(viewerRes.status, 403, viewerRes.text)

      // Outsider rejected with 404
      const outsiderRes = await sendHttp({
        port: ctrlPort,
        method: 'POST',
        path: '/api/sites/restore-app/db/restore',
        headers: { Authorization: `Bearer ${outsiderJwt}`, 'Content-Type': 'application/x-sqlite3' },
        body: goodBackup,
      })
      assert.equal(outsiderRes.status, 404, outsiderRes.text)

      // GET method rejected with 405
      const getRes = await sendHttp({
        port: ctrlPort,
        method: 'GET',
        path: '/api/sites/restore-app/db/restore',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })
      assert.equal(getRes.status, 405, getRes.text)

      // Owner succeeds!
      const ownerRes = await sendHttp({
        port: ctrlPort,
        method: 'POST',
        path: '/api/sites/restore-app/db/restore',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/x-sqlite3' },
        body: goodBackup,
      })
      assert.equal(ownerRes.status, 200, ownerRes.text)
      const restoredMeta = JSON.parse(ownerRes.text) as {
        ok: boolean
        sizeBytes: number
        pageCount: number
        tableCount: number
      }
      assert.equal(restoredMeta.ok, true)
      assert.equal(restoredMeta.tableCount, 1)
      assert.ok(restoredMeta.sizeBytes >= 4096)

      // Old WAL/SHM cleaned and file mode is 0o640
      const dataDir = join(siteDir, 'data')
      assert.equal(existsSync(join(dataDir, 'site.db-wal')), false)
      assert.equal(existsSync(join(dataDir, 'site.db-shm')), false)
      assert.equal(statSync(join(dataDir, 'site.db')).mode & 0o777, 0o640)

      // Query restored DB via Edge to confirm contents were replaced cleanly
      const afterRestore = await edgeClient.executeDbSql({
        slug: 'restore-app',
        siteId,
        expectedRevision: 1,
        sql: 'SELECT name FROM contacts ORDER BY id ASC',
        readOnly: true,
      })
      assert.deepEqual(afterRestore.rows, [{ name: 'Alice' }, { name: 'Bob' }])
    } finally {
      controlServer.closeAllConnections?.()
      await new Promise<void>((r) => controlServer.close(() => r()))
    }
  })

  test('edgeSandbox cross-origin 302 strips Authorization/Cookie/X-* and follows (POST->GET); 307 POST stays blocked', async () => {
    if (!hasBwrapAndSqlite()) return

    const targetHits: Array<{
      method: string
      path: string
      headers: Record<string, string | string[] | undefined>
      body: string
    }> = []
    const destServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        targetHits.push({ method: req.method ?? 'GET', path: req.url ?? '', headers: req.headers, body })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            method: req.method,
            body,
            auth: req.headers.authorization ?? null,
            cookie: req.headers.cookie ?? null,
            xToken: req.headers['x-api-token'] ?? null,
            accept: req.headers.accept ?? null,
          }),
        )
      })
    })
    await new Promise<void>((r) => destServer.listen(0, '127.0.0.1', () => r()))
    const destPort = (destServer.address() as { port: number }).port

    const originServer = createServer((req, res) => {
      if (req.url === '/r302') {
        res.statusCode = 302
        res.setHeader('Location', `http://127.0.0.1:${destPort}/final-302`)
        res.end()
        return
      }
      if (req.url === '/r307') {
        res.statusCode = 307
        res.setHeader('Location', `http://127.0.0.1:${destPort}/final-307`)
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((r) => originServer.listen(0, '127.0.0.1', () => r()))
    const originPort = (originServer.address() as { port: number }).port

    try {
      const srvDir = join(workDir, 'redir-302-srv')
      const siteDir = join(workDir, 'redir-302-site')
      mkdirSync(srvDir, { recursive: true })
      mkdirSync(join(siteDir, 'data'), { recursive: true })
      const entryPath = join(srvDir, 'api.mjs')
      writeFileSync(
        entryPath,
        `export default async function handler() {
  const get302 = await fetch('http://127.0.0.1:${originPort}/r302', {
    headers: {
      Authorization: 'Bearer top-secret',
      Cookie: 'sid=supersecret',
      'X-Api-Token': 'x-secret',
      Accept: 'application/json',
    },
  });
  const get302Body = await get302.json();

  const post302 = await fetch('http://127.0.0.1:${originPort}/r302', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer post-secret',
      'X-Api-Token': 'x-post',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sensitive: true }),
  });
  const post302Body = await post302.json();

  const get307 = await fetch('http://127.0.0.1:${originPort}/r307', {
    headers: { Authorization: 'Bearer get307-secret', Accept: 'application/json' },
  });
  const get307Body = await get307.json();

  let post307Error = '';
  try {
    await fetch('http://127.0.0.1:${originPort}/r307', {
      method: 'POST',
      headers: { Authorization: 'Bearer post307-secret' },
      body: 'must-not-forward',
    });
  } catch (e) {
    post307Error = String(e.message || e);
  }

  return {
    status: 200,
    body: { get302Body, post302Body, get307Body, post307Error },
  };
}`,
      )

      const workerRes = await runSiteApiWorker({
        slug: 'redir-302-test',
        siteDir,
        entryFilePath: entryPath,
        revision: 1,
        method: 'GET',
        url: '/api/test-redir',
        pathname: '/api/test-redir',
        query: {},
        headers: {},
        body: Buffer.alloc(0),
        env: {},
        allowPrivateFetchForTest: true,
      })
      assert.equal(workerRes.status, 200, workerRes.body.toString('utf8'))
      const parsed = JSON.parse(workerRes.body.toString('utf8')) as {
        get302Body: { method: string; auth: null; cookie: null; xToken: null; accept: string }
        post302Body: { method: string; body: string; auth: null; xToken: null }
        get307Body: { method: string; auth: null; accept: string }
        post307Error: string
      }
      assert.equal(parsed.get302Body.method, 'GET')
      assert.equal(parsed.get302Body.auth, null)
      assert.equal(parsed.get302Body.cookie, null)
      assert.equal(parsed.get302Body.xToken, null)
      assert.equal(parsed.get302Body.accept, 'application/json')

      assert.equal(parsed.post302Body.method, 'GET')
      assert.equal(parsed.post302Body.body, '')
      assert.equal(parsed.post302Body.auth, null)
      assert.equal(parsed.post302Body.xToken, null)

      assert.equal(parsed.get307Body.method, 'GET')
      assert.equal(parsed.get307Body.auth, null)
      assert.equal(parsed.get307Body.accept, 'application/json')

      assert.match(parsed.post307Error, /CROSS_ORIGIN_REDIRECT_BLOCKED/)
      assert.equal(targetHits.length, 3)
    } finally {
      originServer.closeAllConnections?.()
      destServer.closeAllConnections?.()
      await Promise.all([
        new Promise<void>((r) => originServer.close(() => r())),
        new Promise<void>((r) => destServer.close(() => r())),
      ])
    }
  })

  test('first API write survives a competing WAL transition without replaying the handler', async (t) => {
    if (!hasBwrapAndSqlite()) return t.skip('needs bwrap and better-sqlite3')
    const siteDir = join(workDir, 'wal-contention')
    const srvDir = join(workDir, 'wal-handler')
    mkdirSync(join(siteDir, 'data'), { recursive: true })
    mkdirSync(srvDir)
    const entryFilePath = join(srvDir, 'api.mjs')
    writeFileSync(entryFilePath, `export default function handler(ctx) {
      console.log('before-first-write')
      ctx.db.run("INSERT INTO hits (tag) VALUES (?)", ["once"])
      return ctx.json({ ok: true })
    }`)
    // A reserved lock permits reads but makes journal_mode=WAL fail immediately:
    // SQLite does not always invoke busy_timeout when upgrading a lock.
    const Sqlite = loadSqliteCtor()
    const db = new Sqlite(join(siteDir, 'data', 'site.db'))
    let release: ReturnType<typeof setTimeout> | undefined
    let starts = 0
    try {
      db.exec('CREATE TABLE hits (tag TEXT); BEGIN IMMEDIATE')
      const result = await runSiteApiWorker({
        slug: 'wal-contention', siteDir, entryFilePath, revision: 1, method: 'POST',
        pathname: '/api/write', url: '/api/write', query: {}, headers: {}, body: Buffer.alloc(0), env: {},
        onLog({ message }) {
          if (message !== 'before-first-write') return
          starts++
          if (!release) release = setTimeout(() => db.exec('COMMIT'), 80)
        },
      })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(starts, 1)
      assert.deepEqual(db.prepare('SELECT tag FROM hits').all(), [{ tag: 'once' }])
      assert.deepEqual(db.pragma('journal_mode'), [{ journal_mode: 'wal' }])
    } finally {
      if (release) clearTimeout(release)
      db.close()
    }
  })

  test('SQLite restore hardening: pre-body auth & HMAC reject, early magic-header abort, concurrent API drain safety, and non-default page_size data cap', async () => {
    if (!hasBwrapAndSqlite()) return

    const siteId = '33333333-3333-4333-8333-333333333333'
    const slug = 'restore-hardening-app'
    await edgeClient.pushBundle({
      slug,
      revision: 1,
      hasServerApi: true,
      gzippedBundle: encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>Hardening</h1>') },
        {
          path: '__oc_server/api.mjs',
          content: Buffer.from(
            'export default async function handler(ctx) {' +
              '  if (ctx.req.pathname === "/api/write") {' +
              '    ctx.db.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, tag TEXT)");' +
              '    ctx.db.run("INSERT INTO hits (tag) VALUES (?)", [String(Date.now())]);' +
              '    return ctx.json({ ok: true });' +
              '  }' +
              '  return ctx.json({ ok: true });' +
              '}',
          ),
        },
      ]).gzipped,
      meta: {
        siteId,
        title: 'Hardening App',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        hasServerApi: true,
      },
    })

    // Helper: opens a POST with a huge Content-Length and never finishes streaming the body.
    // If the server tries to buffer the full body before rejecting, this request would hang past timeout.
    const sendStreamingIncompletePost = (opts: {
      port: number
      path: string
      headers: Record<string, string>
      initialChunk?: Buffer
    }): Promise<{ status: number; text: string }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: opts.port,
            method: 'POST',
            path: opts.path,
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              req.destroy()
              resolvePromise({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
            })
            res.on('error', rejectPromise)
          },
        )
        const timer = setTimeout(() => {
          req.destroy()
          rejectPromise(new Error('server buffered incomplete body instead of rejecting early'))
        }, 3_000)
        req.on('close', () => clearTimeout(timer))
        req.on('error', (err) => {
          // Ignore ECONNRESET/EPIPE after server sends early HTTP response and closes socket.
          if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || (err as NodeJS.ErrnoException).code === 'EPIPE') {
            return
          }
          clearTimeout(timer)
          rejectPromise(err)
        })
        if (opts.initialChunk) req.write(opts.initialChunk)
        else req.flushHeaders()
        // Intentionally do NOT call req.end() — server must reject before reading the rest.
      })

    // 1. Edge control API rejects unauthenticated db-restore BEFORE reading body
    const unauthEdge = await sendStreamingIncompletePost({
      port: edgePort,
      path: `${SITE_EDGE_V2_PREFIX}/sites/${slug}/db/restore`,
      headers: { 'Content-Length': String(100 * 1024 * 1024), 'Content-Type': 'application/octet-stream' },
    })
    assert.equal(unauthEdge.status, 401, unauthEdge.text)

    // 2. Browser control-plane rejects viewer/outsider BEFORE reading body, and rejects bad magic on first 16 bytes
    const row: UserSiteRow = {
      id: siteId,
      userId: 1,
      slug,
      title: 'Hardening App',
      visibility: 'public',
      passwordSalt: null,
      passwordHash: null,
      spaMode: true,
      allowIndexing: true,
      customDomain: null,
      customDomainVerified: false,
      customDomainToken: null,
      hasServerApi: true,
      sourceDir: null,
      originSessionId: null,
      envDigest: '',
      fileCount: 2,
      sizeBytes: 256,
      contentSha256: 'b'.repeat(64),
      edgeRevision: 1,
      previewAclVersion: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastPublishedAt: new Date(),
    }
    const sitesService = new SitesService({
      enabled: true,
      baseDomain: 'congjianai.com',
      maxPerUser: 10,
      maxSiteBytes: 4 * 1024 * 1024,
      edgeSecret: EDGE_SECRET,
      repo: createMinimalSitesRepo([row]),
      edge: edgeClient,
    })
    const controlServer = createServer((req, res) => {
      void dispatchSitesBrowserRoute(
        req,
        res,
        {} as never,
        { jwtSecret: JWT_SECRET, sites: sitesService, skipDbActiveCheck: true },
      ).catch((err) => {
        if (err instanceof HttpError) {
          res.statusCode = err.status
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: { code: err.code, message: err.message } }))
          return
        }
        res.statusCode = 500
        res.end(JSON.stringify({ error: { code: 'INTERNAL', message: String(err) } }))
      })
    })
    await new Promise<void>((r) => controlServer.listen(0, '127.0.0.1', () => r()))
    const ctrlPort = (controlServer.address() as { port: number }).port
    try {
      const ownerJwt = (await signAccess({ sub: '1', role: 'user' }, JWT_SECRET)).token
      const viewerJwt = (await signAccess({ sub: '2', role: 'user' }, JWT_SECRET)).token
      const outsiderJwt = (await signAccess({ sub: '3', role: 'user' }, JWT_SECRET)).token

      const viewerEarly = await sendStreamingIncompletePost({
        port: ctrlPort,
        path: `/api/sites/${slug}/db/restore`,
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Length': String(100 * 1024 * 1024),
          'Content-Type': 'application/x-sqlite3',
        },
      })
      assert.equal(viewerEarly.status, 403, viewerEarly.text)

      const outsiderEarly = await sendStreamingIncompletePost({
        port: ctrlPort,
        path: `/api/sites/${slug}/db/restore`,
        headers: {
          Authorization: `Bearer ${outsiderJwt}`,
          'Content-Length': String(100 * 1024 * 1024),
          'Content-Type': 'application/x-sqlite3',
        },
      })
      assert.equal(outsiderEarly.status, 404, outsiderEarly.text)

      // Authorized owner sending garbage non-SQLite magic is aborted on first 64 bytes instead of buffering 50 MiB
      const badMagicEarly = await sendStreamingIncompletePost({
        port: ctrlPort,
        path: `/api/sites/${slug}/db/restore`,
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Length': String(50 * 1024 * 1024),
          'Content-Type': 'application/x-sqlite3',
        },
        initialChunk: Buffer.from('NOT_A_SQLITE_FILE_AT_ALL_0123456789abcdef'),
      })
      assert.equal(badMagicEarly.status, 400, badMagicEarly.text)
    } finally {
      controlServer.closeAllConnections?.()
      await new Promise<void>((r) => controlServer.close(() => r()))
    }

    // 3. Non-default page_size (16 KiB) cannot bypass maxDataBytes even when page_count <= maxPageCount
    const bigPageSizeBackup = await createSqliteBuffer(workDir, 'large-page-size', (db) => {
      db.pragma('page_size = 16384')
      db.exec('CREATE TABLE bigpages (id INTEGER PRIMARY KEY, payload BLOB)')
      for (let i = 0; i < 4; i += 1) {
        db.prepare('INSERT INTO bigpages (payload) VALUES (zeroblob(12000))').run()
      }
    })
    const siteDir = join(edgeDataRoot, 'sites', slug)
    await assert.rejects(
      () =>
        restoreSiteDbBuffer(siteDir, bigPageSizeBackup, slug, {
          maxPageCount: 100,
          maxBackupBytes: 512 * 1024,
          maxDataBytes: 32 * 1024,
        }),
      (e: unknown) => e instanceof SitesError && e.status === 413,
    )

    // 4. Concurrent live API writes + restore: exclusive drain prevents ENOENT / WAL corruption
    const replacementBackup = await createSqliteBuffer(workDir, 'concurrent-replace', (db) => {
      db.exec('CREATE TABLE restored_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
      db.prepare('INSERT INTO restored_items (label) VALUES (?)').run('fresh-after-drain')
    })
    const concurrentApiCalls = Array.from({ length: 4 }, () =>
      sendHttp({
        port: edgePort,
        method: 'POST',
        path: '/api/write',
        host: `${slug}.congjianai.com`,
        headers: { 'X-Forwarded-Proto': 'https' },
      }),
    )
    const restoreRes = await edgeClient.restoreSiteDb!({
      slug,
      siteId,
      expectedRevision: 1,
      buffer: replacementBackup,
    })
    const apiResults = await Promise.all(concurrentApiCalls)
    assert.equal(restoreRes.ok, true)
    assert.equal(restoreRes.tableCount, 1)
    for (const r of apiResults) {
      assert.equal(r.status, 200, r.text)
    }
    const queryAfter = await edgeClient.executeDbSql({
      slug,
      siteId,
      expectedRevision: 1,
      sql: 'SELECT label FROM restored_items',
      readOnly: true,
    })
    assert.deepEqual(queryAfter.rows, [{ label: 'fresh-after-drain' }])

    // 5. Valid 16 KiB page_size DB restores and writes cleanly under page_size-aware max_page_count cap
    const valid16kBackup = await createSqliteBuffer(workDir, 'valid-16k-pages', (db) => {
      db.pragma('page_size = 16384')
      db.exec('CREATE TABLE restored_16k (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
      db.prepare('INSERT INTO restored_16k (label) VALUES (?)').run('ok-16k')
    })
    const restore16kRes = await edgeClient.restoreSiteDb!({
      slug,
      siteId,
      expectedRevision: 1,
      buffer: valid16kBackup,
    })
    assert.equal(restore16kRes.ok, true)
    const writeAfter16k = await sendHttp({
      port: edgePort,
      method: 'POST',
      path: '/api/write',
      host: `${slug}.congjianai.com`,
      headers: { 'X-Forwarded-Proto': 'https' },
    })
    assert.equal(writeAfter16k.status, 200, writeAfter16k.text)
    const read16k = await edgeClient.executeDbSql({
      slug,
      siteId,
      expectedRevision: 1,
      sql: 'SELECT label FROM restored_16k',
      readOnly: true,
    })
    assert.deepEqual(read16k.rows, [{ label: 'ok-16k' }])
  })
})
