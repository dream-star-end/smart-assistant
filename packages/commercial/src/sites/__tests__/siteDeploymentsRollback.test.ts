import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { signAccess } from '../../auth/jwt.js'
import type { RequestContext } from '../../http/handlers.js'
import { dispatchSitesBrowserRoute } from '../browserHttp.js'
import { createHttpSitesEdgeClient } from '../edgeClient.js'
import { MAX_RETAINED_SITE_DEPLOYMENTS } from '../edgeDeployments.js'
import { createSitesEdgeServer } from '../edgeServer.js'
import type {
  CommitPublishInput,
  DeleteReservation,
  MetaUpdateReservation,
  PublishReservation,
  PublishReservationInput,
  SitesRepo,
  StoredSiteCollaboratorRow,
  StoredSiteEnvVarRow,
} from '../repo.js'
import { SitesService } from '../service.js'
import {
  type SiteAccessRole,
  type SiteCollaboratorRole,
  SitesError,
  type UserSiteRow,
  encodeSiteBundle,
} from '../types.js'

const EDGE_SECRET = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff'
const JWT_SECRET = 'ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211'

function createTestRepo(): SitesRepo & {
  addCollaboratorForTest(siteId: string, userId: number, role: SiteCollaboratorRole): void
} {
  const bySlug = new Map<string, UserSiteRow>()
  const leases = new Map<string, { leaseId: string; leaseUntil: number }>()
  const envStore = new Map<string, Map<string, StoredSiteEnvVarRow>>()
  const collabStore = new Map<string, Map<number, StoredSiteCollaboratorRow>>()
  let revCounter = 0
  let idSeq = 0

  const users = new Map<number, { email: string; displayName: string }>([
    [1, { email: 'owner@example.com', displayName: 'Owner' }],
    [2, { email: 'editor@example.com', displayName: 'Editor' }],
    [3, { email: 'viewer@example.com', displayName: 'Viewer' }],
  ])

  function decorate(row: UserSiteRow, actorUserId: number): UserSiteRow {
    const owner = users.get(row.userId)
    const collabs = collabStore.get(row.id)
    const role: SiteAccessRole =
      row.userId === actorUserId ? 'owner' : (collabs?.get(actorUserId)?.role ?? 'owner')
    return {
      ...row,
      accessRole: role,
      ownerEmail: owner?.email ?? null,
      ownerDisplayName: owner?.displayName ?? null,
      collaboratorCount: collabs?.size ?? 0,
    }
  }

  return {
    addCollaboratorForTest(siteId, userId, role) {
      let m = collabStore.get(siteId)
      if (!m) {
        m = new Map()
        collabStore.set(siteId, m)
      }
      const u = users.get(userId) ?? { email: `u${userId}@example.com`, displayName: `User ${userId}` }
      const now = new Date()
      m.set(userId, { siteId, userId, email: u.email, displayName: u.displayName, role, createdAt: now, updatedAt: now })
    },
    async listByUser(userId) {
      return [...bySlug.values()]
        .filter((r) => r.edgeRevision > 0 && (r.userId === userId || Boolean(collabStore.get(r.id)?.has(userId))))
        .map((r) => decorate(r, userId))
    },
    async getByUserAndSlug(userId, slug) {
      const row = bySlug.get(slug)
      if (!row || row.edgeRevision <= 0) return null
      if (row.userId !== userId && !collabStore.get(row.id)?.has(userId)) return null
      return decorate(row, userId)
    },
    async listUnleasedPendingByUser() {
      return []
    },
    async tryClaimReconcileLease() {
      return null
    },
    async reconcileFromEdge() {
      return null
    },
    async beginPublishReservation(input: PublishReservationInput): Promise<PublishReservation> {
      const existing = bySlug.get(input.slug)
      const leaseId = randomUUID()
      const leaseUntil = Date.now() + 60_000
      if (existing) {
        let accessRole: SiteAccessRole = 'owner'
        if (existing.userId !== input.userId) {
          const role = collabStore.get(existing.id)?.get(input.userId)?.role
          if (!role || existing.edgeRevision <= 0) throw new SitesError('SLUG_TAKEN', 'slug taken', 409)
          if (role !== 'editor') throw new SitesError('FORBIDDEN', 'viewer cannot publish', 403)
          accessRole = 'editor'
        }
        const activeLease = leases.get(existing.id)
        if (activeLease && activeLease.leaseUntil > Date.now()) {
          throw new SitesError('SLUG_BUSY', 'site busy', 409, true)
        }
        if (input.expectedSiteId && existing.id !== input.expectedSiteId) {
          throw new SitesError('STALE_REVISION', 'siteId mismatch', 409)
        }
        if (
          accessRole === 'editor' &&
          (input.hasServerApi || existing.hasServerApi || Boolean(existing.serverApiSha256))
        ) {
          const approvedSha = existing.serverApiSha256 ?? ''
          const incomingSha = input.hasServerApi ? (input.serverApiSha256 ?? '') : ''
          const ok = existing.hasServerApi
            ? input.hasServerApi && Boolean(approvedSha) && incomingSha === approvedSha
            : !input.hasServerApi && approvedSha === '' && incomingSha === ''
          if (!ok) {
            throw new SitesError('FORBIDDEN', '仅站点所有者可修改服务端 /api/* 代码', 403)
          }
        }
        if (input.expectedBaseRevision !== undefined && existing.edgeRevision !== input.expectedBaseRevision) {
          throw new SitesError('STALE_REVISION', 'expectedBaseRevision mismatch', 409)
        }
        revCounter = Math.max(revCounter, existing.edgeRevision) + 1
        leases.set(existing.id, { leaseId, leaseUntil })
        return {
          siteId: existing.id,
          ownerUserId: existing.userId,
          accessRole,
          leaseId,
          isNewPlaceholder: false,
          edgeRevision: revCounter,
          baseRevision: existing.edgeRevision,
          existing: decorate(existing, input.userId),
        }
      }
      idSeq += 1
      revCounter += 1
      const id = `11111111-1111-4111-8111-${String(idSeq).padStart(12, '0')}`
      const now = new Date()
      const row: UserSiteRow = {
        id,
        slug: input.slug,
        userId: input.userId,
        title: input.title,
        visibility: input.visibility,
        passwordSalt: input.passwordSalt,
        passwordHash: input.passwordHash,
        spaMode: input.spaMode,
        allowIndexing: input.allowIndexing ?? true,
        sourceDir: input.sourceDir ?? null,
        customDomain: null,
        customDomainVerified: false,
        customDomainToken: null,
        originSessionId: input.originSessionId ?? null,
        hasServerApi: input.hasServerApi,
        serverApiSha256: input.serverApiSha256 ?? '',
        previewAclVersion: 1,
        previewAclTargetVersion: 1,
        envDigest: '',
        fileCount: 0,
        sizeBytes: 0,
        contentSha256: '',
        edgeRevision: 0,
        createdAt: now,
        updatedAt: now,
        lastPublishedAt: now,
      }
      bySlug.set(input.slug, row)
      leases.set(id, { leaseId, leaseUntil })
      return {
        siteId: id,
        ownerUserId: input.userId,
        accessRole: 'owner',
        leaseId,
        isNewPlaceholder: true,
        edgeRevision: revCounter,
        baseRevision: 0,
        existing: null,
      }
    },
    async commitPublish(input: CommitPublishInput): Promise<UserSiteRow> {
      const cur = [...bySlug.values()].find((r) => r.id === input.siteId && r.userId === input.userId)
      if (!cur) throw new SitesError('SITE_NOT_FOUND', 'missing site', 404)
      const now = new Date()
      const updated: UserSiteRow = {
        ...cur,
        title: input.title,
        visibility: input.visibility,
        passwordSalt: input.passwordSalt,
        passwordHash: input.passwordHash,
        spaMode: input.spaMode,
        allowIndexing: input.allowIndexing ?? cur.allowIndexing,
        hasServerApi: input.hasServerApi,
        serverApiSha256:
          input.serverApiSha256 !== undefined ? input.serverApiSha256 : (cur.serverApiSha256 ?? ''),
        fileCount: input.fileCount,
        sizeBytes: input.sizeBytes,
        contentSha256: input.contentSha256,
        edgeRevision: input.edgeRevision,
        updatedAt: now,
        lastPublishedAt: now,
      }
      bySlug.set(cur.slug, updated)
      leases.delete(cur.id)
      return updated
    },
    async abortPublishPlaceholder(siteId) {
      for (const [slug, row] of bySlug) {
        if (row.id === siteId && row.edgeRevision === 0) bySlug.delete(slug)
      }
      leases.delete(siteId)
    },
    async releaseLease(siteId) {
      leases.delete(siteId)
    },
    async prepareMetaUpdate(userId, slug, _opKind, _pendingEnvDigest, _checkDomain, allowEditor): Promise<MetaUpdateReservation> {
      const cur = bySlug.get(slug)
      if (!cur || cur.edgeRevision <= 0) throw new SitesError('SITE_NOT_FOUND', 'missing', 404)
      if (cur.userId !== userId) {
        const role = collabStore.get(cur.id)?.get(userId)?.role
        if (!allowEditor || role !== 'editor') throw new SitesError('FORBIDDEN', 'forbidden', 403)
      }
      const leaseId = randomUUID()
      revCounter = Math.max(revCounter, cur.edgeRevision) + 1
      leases.set(cur.id, { leaseId, leaseUntil: Date.now() + 60_000 })
      return { site: decorate(cur, userId), leaseId, nextRevision: revCounter }
    },
    async commitMetaUpdate(input) {
      const cur = [...bySlug.values()].find((r) => r.id === input.siteId && r.userId === input.userId)
      if (!cur) throw new SitesError('SITE_NOT_FOUND', 'missing', 404)
      const updated: UserSiteRow = {
        ...cur,
        title: input.title,
        visibility: input.visibility,
        passwordSalt: input.passwordSalt,
        passwordHash: input.passwordHash,
        spaMode: input.spaMode,
        allowIndexing: input.allowIndexing ?? cur.allowIndexing,
        customDomain: input.customDomain,
        customDomainVerified: input.customDomainVerified,
        customDomainToken: input.customDomainToken,
        edgeRevision: input.edgeRevision,
        updatedAt: new Date(),
      }
      bySlug.set(cur.slug, updated)
      leases.delete(cur.id)
      return updated
    },
    async prepareRename() {
      throw new Error('not used')
    },
    async commitRename() {
      throw new Error('not used')
    },
    async abortRenameReservation() {},
    async prepareDelete(userId, slug): Promise<DeleteReservation> {
      const cur = bySlug.get(slug)
      if (!cur || cur.userId !== userId) throw new SitesError('SITE_NOT_FOUND', 'missing', 404)
      const leaseId = randomUUID()
      revCounter = Math.max(revCounter, cur.edgeRevision) + 1
      leases.set(cur.id, { leaseId, leaseUntil: Date.now() + 60_000 })
      return { site: decorate(cur, userId), leaseId, deleteRevision: revCounter }
    },
    async commitDelete(siteId) {
      for (const [slug, row] of bySlug) {
        if (row.id === siteId) bySlug.delete(slug)
      }
      leases.delete(siteId)
      collabStore.delete(siteId)
      envStore.delete(siteId)
    },
    async listSiteEnvRows(siteId) {
      return [...(envStore.get(siteId)?.values() ?? [])]
    },
    async upsertSiteEnvRow() {
      throw new Error('not used')
    },
    async deleteSiteEnvRow() {
      return false
    },
  }
}

async function httpReq(
  port: number,
  opts: { method?: string; path: string; host?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: {
          ...(opts.host ? { host: opts.host } : {}),
          ...(opts.headers ?? {}),
          ...(opts.body ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

function makeBundle(html: string, serverApi?: string): Buffer {
  const files: Array<{ path: string; content: Buffer }> = [
    { path: 'index.html', content: Buffer.from(html, 'utf8') },
  ]
  if (serverApi) {
    files.push({ path: '__oc_server/api.mjs', content: Buffer.from(serverApi, 'utf8') })
  }
  return encodeSiteBundle(files).gzipped
}

describe('sites deployment history snapshots & one-click rollback', () => {
  let tmpDir: string
  let edgePort: number
  let browserPort: number
  let closeEdge: () => Promise<void>
  let browserServer: ReturnType<typeof createServer>
  let repo: ReturnType<typeof createTestRepo>
  let service: SitesService
  let ownerJwt: string
  let editorJwt: string
  let viewerJwt: string

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'oc-sites-deploy-test-'))
    const edgeSrv = createSitesEdgeServer({
      bind: '127.0.0.1',
      port: 0,
      dataRoot: tmpDir,
      baseDomain: 'congjianai.com',
      secret: EDGE_SECRET,
    })
    const bound = await edgeSrv.listen()
    edgePort = bound.port
    closeEdge = edgeSrv.close

    repo = createTestRepo()
    const edgeClient = createHttpSitesEdgeClient({
      baseUrl: `http://127.0.0.1:${edgePort}`,
      secret: EDGE_SECRET,
    })
    service = new SitesService({
      enabled: true,
      baseDomain: 'congjianai.com',
      edgeSecret: EDGE_SECRET,
      repo,
      edge: edgeClient,
      thumbnailService: null,
    })

    ownerJwt = (await signAccess({ sub: '1', role: 'user' }, JWT_SECRET)).token
    editorJwt = (await signAccess({ sub: '2', role: 'user' }, JWT_SECRET)).token
    viewerJwt = (await signAccess({ sub: '3', role: 'user' }, JWT_SECRET)).token

    browserServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        await dispatchSitesBrowserRoute(
          req,
          res,
          { requestId: 'test', ip: '127.0.0.1' } as unknown as RequestContext,
          {
          jwtSecret: JWT_SECRET,
          sites: service,
          skipDbActiveCheck: true,
        })
      } catch (err) {
        const status = typeof (err as { status?: number }).status === 'number' ? (err as { status: number }).status : 500
        const code = typeof (err as { code?: string }).code === 'string' ? (err as { code: string }).code : 'INTERNAL'
        const message = err instanceof Error ? err.message : String(err)
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: { code, message } }))
      }
    })
    await new Promise<void>((resolve) => {
      browserServer.listen(0, '127.0.0.1', () => {
        const addr = browserServer.address()
        browserPort = typeof addr === 'object' && addr ? addr.port : 0
        resolve()
      })
    })
  })

  after(async () => {
    await new Promise<void>((resolve) => browserServer.close(() => resolve()))
    await closeEdge()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('retains up to 10 snapshots, serves list via browser HTTP, rolls back monotonically with optimistic lock and preserves metadata rev accuracy', async () => {
    const slug = 'hist-site'
    const v1 = await service.publishSite(1, { slug, title: 'Hist Site', gzippedBundle: makeBundle('<h1>Version 1</h1>') })
    const v2 = await service.publishSite(1, { slug, gzippedBundle: makeBundle('<h1>Version 2</h1>') })
    const v3 = await service.publishSite(1, { slug, gzippedBundle: makeBundle('<h1>Version 3</h1>') })

    // Metadata update bumps edgeRevision without publishing a new bundle; active release remains v3
    const patched = await service.updateSite(1, slug, { title: 'Hist Site Renamed' })
    assert.equal(patched.edgeRevision, v3.edgeRevision + 1)

    const listRes = await httpReq(browserPort, {
      path: `/api/sites/${slug}/deployments`,
      headers: { authorization: `Bearer ${ownerJwt}` },
    })
    assert.equal(listRes.status, 200)
    const listBody = JSON.parse(listRes.body) as {
      activeRevision: number
      currentRevision: number
      deployments: Array<{ revision: number; isCurrent: boolean; canRollback: boolean }>
    }
    assert.equal(listBody.activeRevision, v3.edgeRevision)
    assert.equal(listBody.currentRevision, patched.edgeRevision)
    assert.deepEqual(
      listBody.deployments.map((d) => ({ rev: d.revision, cur: d.isCurrent, rb: d.canRollback })),
      [
        { rev: v3.edgeRevision, cur: true, rb: false },
        { rev: v2.edgeRevision, cur: false, rb: true },
        { rev: v1.edgeRevision, cur: false, rb: true },
      ],
    )

    // Stale expectedRevision rejected with 409
    const staleRes = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${ownerJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: v1.edgeRevision, expectedRevision: v1.edgeRevision }),
    })
    assert.equal(staleRes.status, 409)

    // Rolling back to currently active release rejected with 400
    const sameRes = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${ownerJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: v3.edgeRevision, expectedRevision: patched.edgeRevision }),
    })
    assert.equal(sameRes.status, 400)

    // Valid rollback to v1 creates new monotonic revision and restores HTML on Edge
    const rbRes = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${ownerJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: v1.edgeRevision, expectedRevision: patched.edgeRevision }),
    })
    assert.equal(rbRes.status, 200, rbRes.body)
    const rbBody = JSON.parse(rbRes.body) as {
      site: { edgeRevision: number; contentSha256: string }
      rolledBackFromRevision: number
      deployments: Array<{ revision: number; isCurrent: boolean; rollbackFromRevision: number | null }>
    }
    assert.equal(rbBody.rolledBackFromRevision, v1.edgeRevision)
    assert.ok(rbBody.site.edgeRevision > patched.edgeRevision)
    assert.equal(rbBody.site.contentSha256, v1.contentSha256)
    assert.equal(rbBody.deployments[0]?.revision, rbBody.site.edgeRevision)
    assert.equal(rbBody.deployments[0]?.isCurrent, true)
    assert.equal(rbBody.deployments[0]?.rollbackFromRevision, v1.edgeRevision)

    const livePage = await httpReq(edgePort, { path: '/', host: `${slug}.congjianai.com` })
    assert.equal(livePage.status, 200)
    assert.equal(livePage.body, '<h1>Version 1</h1>')

    // Publishing additional versions prunes retained snapshots to MAX_RETAINED_SITE_DEPLOYMENTS
    for (let i = 0; i < MAX_RETAINED_SITE_DEPLOYMENTS + 2; i++) {
      await service.publishSite(1, { slug, gzippedBundle: makeBundle(`<h1>Extra ${i}</h1>`) })
    }
    const afterMany = await service.listDeployments(1, slug)
    assert.equal(afterMany.deployments.length, MAX_RETAINED_SITE_DEPLOYMENTS)
    const releaseEntries = readdirSync(join(tmpDir, 'sites', slug, 'releases'))
    assert.equal(releaseEntries.length, MAX_RETAINED_SITE_DEPLOYMENTS)
  })

  test('enforces viewer read-only, editor static-only rollback, editor server-API mismatch block, and cross-tenant isolation after delete', async () => {
    const slug = 'perm-site'
    const apiV1 = 'export default async function() { return { status: 200, body: "v1" } }'
    const apiV2 = 'export default async function() { return { status: 200, body: "v2" } }'

    const r1 = await service.publishSite(1, { slug, title: 'Perm Site', gzippedBundle: makeBundle('<h1>Static+API1</h1>', apiV1) })
    const r2 = await service.publishSite(1, { slug, gzippedBundle: makeBundle('<h1>Static2+API2</h1>', apiV2) })
    const r3 = await service.publishSite(1, { slug, gzippedBundle: makeBundle('<h1>Static3+API2</h1>', apiV2) })

    repo.addCollaboratorForTest(r1.id, 2, 'editor')
    repo.addCollaboratorForTest(r1.id, 3, 'viewer')

    // Viewer can list, cannot rollback
    const viewerList = await httpReq(browserPort, {
      path: `/api/sites/${slug}/deployments`,
      headers: { authorization: `Bearer ${viewerJwt}` },
    })
    assert.equal(viewerList.status, 200)
    const viewerData = JSON.parse(viewerList.body) as { deployments: Array<{ canRollback: boolean }> }
    assert.ok(viewerData.deployments.every((d) => d.canRollback === false))

    const viewerRb = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${viewerJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: r2.edgeRevision }),
    })
    assert.equal(viewerRb.status, 403)

    // Editor list shows r2 (same serverApiSha256) allowed, r1 (different serverApiSha256) blocked
    const editorList = await httpReq(browserPort, {
      path: `/api/sites/${slug}/deployments`,
      headers: { authorization: `Bearer ${editorJwt}` },
    })
    assert.equal(editorList.status, 200)
    const editorData = JSON.parse(editorList.body) as {
      deployments: Array<{ revision: number; canRollback: boolean; rollbackBlockedReason: string | null }>
    }
    const snapR2 = editorData.deployments.find((d) => d.revision === r2.edgeRevision)
    const snapR1 = editorData.deployments.find((d) => d.revision === r1.edgeRevision)
    assert.equal(snapR2?.canRollback, true)
    assert.equal(snapR1?.canRollback, false)
    assert.ok(snapR1?.rollbackBlockedReason)

    // Editor rollback to r1 (different server API) rejected with 403
    const editorBlocked = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${editorJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: r1.edgeRevision, expectedRevision: r3.edgeRevision }),
    })
    assert.equal(editorBlocked.status, 403)

    // Editor rollback to r2 (identical server API, different static HTML) succeeds
    const editorOk = await httpReq(browserPort, {
      method: 'POST',
      path: `/api/sites/${slug}/deployments/rollback`,
      headers: { authorization: `Bearer ${editorJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: r2.edgeRevision, expectedRevision: r3.edgeRevision }),
    })
    assert.equal(editorOk.status, 200, editorOk.body)
    const liveHtml = await httpReq(edgePort, { path: '/', host: `${slug}.congjianai.com` })
    assert.equal(liveHtml.body, '<h1>Static2+API2</h1>')

    // Deleting site and recreating under same slug clears previous tenant's deployments
    await service.deleteSite(1, slug)
    assert.equal(existsSync(join(tmpDir, 'sites', slug, 'deployments.json')), false)
    const fresh = await service.publishSite(1, { slug, title: 'Fresh Site', gzippedBundle: makeBundle('<h1>Fresh</h1>') })
    const freshList = await service.listDeployments(1, slug)
    assert.equal(freshList.deployments.length, 1)
    assert.equal(freshList.deployments[0]?.revision, fresh.edgeRevision)
  })
})
