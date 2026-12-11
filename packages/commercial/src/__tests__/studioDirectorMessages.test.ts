import assert from 'node:assert/strict'
import { type Server, createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { studioAccess } from '../media-studio/access.js'
import type { StudioBlobStore } from '../media-studio/blobs.js'
import { type StudioHttpDeps, dispatchStudioRoute } from '../media-studio/http.js'
import { type OrchestratorApi, makeOrchestratorApi } from '../media-studio/orchestrator/service.js'
import type { StudioStore } from '../media-studio/store.js'

const SECRET = 'studio-director-msg-test-secret-1234567890'
const PROJECT = '11111111-2222-4333-8444-555555555555'
const SHOT = '22222222-3333-4444-8555-666666666666'

function createFakePool(opts: {
  projectStatus?: string | null
  shotExists?: boolean
  annotationCount?: number
  inflightCount?: number
}) {
  const executed: Array<{ sql: string; params: unknown[] }> = []
  const client: Partial<PoolClient> = {
    query: (async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      executed.push({ sql: normalized, params })
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      if (normalized.startsWith('SELECT status FROM studio_projects')) {
        if (!opts.projectStatus) return { rows: [], rowCount: 0 }
        return { rows: [{ status: opts.projectStatus }], rowCount: 1 }
      }
      if (normalized.startsWith('SELECT 1 FROM studio_shots')) {
        return opts.shotExists ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (normalized.startsWith('SELECT COUNT(*)::text AS n FROM studio_annotations')) {
        return { rows: [{ n: String(opts.annotationCount ?? 0) }], rowCount: 1 }
      }
      if (normalized.startsWith("SELECT settings->>'directorModel'")) {
        return { rows: [{ model: null }], rowCount: 1 }
      }
      if (normalized.startsWith('UPDATE studio_projects SET reserved_credits')) {
        return { rows: [{ id: PROJECT }], rowCount: 1 }
      }
      if (normalized.startsWith('INSERT INTO studio_annotations')) {
        return { rows: [], rowCount: 1 }
      }
      if (normalized.startsWith('SELECT COUNT(*)::text AS n FROM studio_tasks')) {
        return { rows: [{ n: String(opts.inflightCount ?? 0) }], rowCount: 1 }
      }
      if (normalized.startsWith('INSERT INTO studio_tasks')) {
        return { rows: [{ id: params[0] }], rowCount: 1 }
      }
      if (normalized.startsWith('INSERT INTO studio_events')) {
        return { rows: [{ id: '9001' }], rowCount: 1 }
      }
      throw new Error(`unexpected SQL in test: ${normalized}`)
    }) as PoolClient['query'],
    release: () => {},
  }
  const pool = {
    connect: async () => client as PoolClient,
  } as unknown as Pool
  return { pool, executed }
}

describe('Media Studio sendDirectorMessage orchestrator', () => {
  it('inserts project-level annotation, enqueues interpret task, appends event and kicks project', async () => {
    const { pool, executed } = createFakePool({ projectStatus: 'running' })
    const kicked: string[] = []
    const api = makeOrchestratorApi(pool, (id) => kicked.push(id))

    const res = await api.sendDirectorMessage('247', PROJECT, { text: '  把 #3 镜头改成黄昏光线  ' })

    assert.equal(res.eventId, '9001')
    assert.match(res.annotationId, /^[0-9a-f-]{36}$/)
    assert.match(res.taskId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(kicked, [PROJECT])

    const insertAnnot = executed.find((q) => q.sql.startsWith('INSERT INTO studio_annotations'))
    assert.ok(insertAnnot)
    assert.equal(insertAnnot.params[1], PROJECT)
    assert.equal(insertAnnot.params[2], 'project')
    assert.equal(insertAnnot.params[3], PROJECT)
    assert.equal(insertAnnot.params[4], '把 #3 镜头改成黄昏光线')

    const insertTask = executed.find((q) => q.sql.startsWith('INSERT INTO studio_tasks'))
    assert.ok(insertTask)
    assert.equal(insertTask.params[2], 'interpret')

    const insertEvent = executed.find((q) => q.sql.startsWith('INSERT INTO studio_events'))
    assert.ok(insertEvent)
    assert.equal(insertEvent.params[1], 'director.message')
  })

  it('supports shot-level targetShotId when shot belongs to project', async () => {
    const { pool, executed } = createFakePool({ projectStatus: 'awaiting_user', shotExists: true })
    const api = makeOrchestratorApi(pool, () => {})

    await api.sendDirectorMessage('247', PROJECT, { text: '镜头拉近一点', targetShotId: SHOT })
    const insertAnnot = executed.find((q) => q.sql.startsWith('INSERT INTO studio_annotations'))
    assert.ok(insertAnnot)
    assert.equal(insertAnnot.params[2], 'shot')
    assert.equal(insertAnnot.params[3], SHOT)
  })

  it('rejects empty text, >2000 char text, foreign project, and terminal statuses', async () => {
    const apiRunning = makeOrchestratorApi(createFakePool({ projectStatus: 'running' }).pool, () => {})
    await assert.rejects(() => apiRunning.sendDirectorMessage('247', PROJECT, { text: '   ' }), {
      status: 400,
    })
    await assert.rejects(
      () => apiRunning.sendDirectorMessage('247', PROJECT, { text: 'a'.repeat(2001) }),
      { status: 400 },
    )

    const apiMissing = makeOrchestratorApi(createFakePool({ projectStatus: null }).pool, () => {})
    await assert.rejects(() => apiMissing.sendDirectorMessage('999', PROJECT, { text: 'hello' }), {
      status: 404,
    })

    for (const status of ['done', 'canceled', 'failed']) {
      const apiTerm = makeOrchestratorApi(createFakePool({ projectStatus: status }).pool, () => {})
      await assert.rejects(() => apiTerm.sendDirectorMessage('247', PROJECT, { text: 'hello' }), {
        status: 409,
        code: 'STUDIO_BAD_TRANSITION',
      })
    }
  })
})

describe('POST /api/studio/projects/:id/director-messages HTTP dispatch', () => {
  let server: Server
  let base = ''
  let orchestrator: OrchestratorApi | undefined
  const received: Array<{ uid: string; projectId: string; text: unknown }> = []

  before(async () => {
    server = createServer((req, res) => {
      const deps: StudioHttpDeps = {
        access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: ['247'] }),
        store: {} as StudioStore,
        blobs: {} as StudioBlobStore,
        ...(orchestrator ? { orchestrator } : {}),
      }
      void dispatchStudioRoute(req, res, {} as never, { jwtSecret: SECRET, studio: deps }).catch(
        (error) => {
          if (res.headersSent) return res.destroy()
          res.statusCode = typeof error?.status === 'number' ? error.status : 500
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ error: { code: error?.code ?? 'INTERNAL', message: error?.message } }))
        },
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    base = `http://127.0.0.1:${addr.port}/api/studio`
  })
  after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const bearer = async (sub: string) => `Bearer ${(await signAccess({ sub, role: 'user' }, SECRET)).token}`

  it('returns 503 when orchestrator is off and 202 with ids when wired', async () => {
    const auth = await bearer('247')
    orchestrator = undefined
    const off = await fetch(`${base}/projects/${PROJECT}/director-messages`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '加快节奏' }),
    })
    assert.equal(off.status, 503)

    orchestrator = {
      sendDirectorMessage: async (uid: string, projectId: string, body: Record<string, unknown>) => {
        received.push({ uid, projectId, text: body.text })
        return { eventId: '101', annotationId: 'ann-1', taskId: 'task-1' }
      },
    } as unknown as OrchestratorApi

    const ok = await fetch(`${base}/projects/${PROJECT}/director-messages`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '加快节奏' }),
    })
    assert.equal(ok.status, 202)
    assert.deepEqual(await ok.json(), { eventId: '101', annotationId: 'ann-1', taskId: 'task-1' })
    assert.deepEqual(received, [{ uid: '247', projectId: PROJECT, text: '加快节奏' }])

    // Non-allowlisted user gets 404
    const denied = await fetch(`${base}/projects/${PROJECT}/director-messages`, {
      method: 'POST',
      headers: { authorization: await bearer('999'), 'content-type': 'application/json' },
      body: JSON.stringify({ text: '加快节奏' }),
    })
    assert.equal(denied.status, 404)
  })
})
