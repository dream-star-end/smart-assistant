/** Studio HTTP boundaries: route precedence, view composition and upload rollback. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { configRegistry, type ConfigOverrideEntry } from '../../configRegistry/index.js'
import { signAccess } from '../../auth/jwt.js'
import { createCutoverInFlightTracker } from '../../logging/cutoverInFlight.js'
import { studioAccess } from '../access.js'
import { type StudioHttpDeps, dispatchStudioRoute } from '../http.js'

const PROJECT_ID = '12345678-1111-4111-8111-123456789abc'
const PROJECT = `/projects/${PROJECT_ID}`
const NODE = '87654321-1111-4111-8111-123456789abc'
const SECRET = 'studio-route-contract-test-only-long-enough'

async function request(
  deps: Record<string, unknown>,
  method: string,
  path: string,
  body: string | Buffer = '',
) {
  const { token } = await signAccess({ sub: '247', role: 'user' }, SECRET)
  const req = Object.assign(Readable.from([body]), {
    method,
    url: `/api/studio${path}`,
    complete: true,
    headers: {
      authorization: `Bearer ${token}`,
      'content-length': String(Buffer.byteLength(body)),
      'content-type': typeof body === 'string' ? 'application/json' : 'audio/mpeg',
    },
  })
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    data: undefined as unknown,
    setHeader() {},
    end(json: string) {
      this.data = JSON.parse(json)
    },
  })
  const studio = {
    access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: ['247'] }),
    ...deps,
  } as unknown as StudioHttpDeps
  await dispatchStudioRoute(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    {} as never,
    { studio, jwtSecret: SECRET },
  )
  return { status: res.statusCode, data: res.data }
}

test('studio route availability precedes method/body validation only for matching resource gates', async () => {
  for (const [method, path, status, code] of [
    ['DELETE', '/workflow-templates', 503, 'STUDIO_WORKFLOW_OFF'],
    ['PATCH', `${PROJECT}/workflow/run`, 503, 'STUDIO_WORKFLOW_OFF'],
    ['GET', `${PROJECT}/director/stream`, 503, 'STUDIO_WORKFLOW_OFF'],
    ['POST', `${PROJECT}/workflow/nodes/${NODE}/takes`, 404, 'NOT_FOUND'],
    ['GET', `${PROJECT}/workflow/nodes/${NODE}/select-take`, 404, 'NOT_FOUND'],
    ['GET', `/annotations/${NODE}/apply`, 503, 'STUDIO_ORCHESTRATOR_OFF'],
    ['GET', `${PROJECT}/flow`, 404, 'NOT_FOUND'],
    ['POST', `${PROJECT}/flow`, 503, 'STUDIO_ORCHESTRATOR_OFF'],
    ['POST', `${PROJECT}/creative`, 404, 'NOT_FOUND'],
    ['POST', `${PROJECT}/creative-place`, 404, 'NOT_FOUND'],
  ] as const) {
    await assert.rejects(request({}, method, path, 'invalid'), { status, code }, path)
  }
})

test('workflow patches reject unknown fields; node takes route to the signed-in user and target node', async () => {
  const calls: unknown[] = []
  const workflowStore = {
    patchGraph: async () => assert.fail('invalid patch should never be written'),
    listNodeTakes: async (...args: unknown[]) => {
      calls.push(args)
      return { takes: [] }
    },
    selectNodeTake: async (...args: unknown[]) => {
      calls.push(args)
      return { ok: true }
    },
  }
  await assert.rejects(
    request({ workflowStore }, 'PATCH', `${PROJECT}/workflow`, '{"unknown":1}'),
    {
      status: 400,
      code: 'INVALID_PATCH',
    },
  )
  const path = `${PROJECT}/workflow/nodes/${NODE}`
  assert.deepEqual(await request({ workflowStore }, 'GET', `${path}/takes?before=B`), {
    status: 200,
    data: { takes: [] },
  })
  assert.deepEqual(
    await request({ workflowStore }, 'POST', `${path}/select-take`, '{"takeId":"T"}'),
    {
      status: 200,
      data: { ok: true },
    },
  )
  assert.deepEqual(calls, [
    ['247', PROJECT_ID, NODE, 'B'],
    ['247', PROJECT_ID, NODE, 'T'],
  ])
})

test('only GET enriches the project view; a failed graph read does not hide templates', async () => {
  const calls: string[] = []
  const deps = {
    store: {
      projectView: async () => {
        calls.push('view')
        return { project: PROJECT_ID }
      },
    },
    workflowStore: {
      getGraph: async () => {
        calls.push('graph')
        throw new Error('unavailable')
      },
      listTemplates: async () => {
        calls.push('templates')
        return ['template']
      },
    },
    orchestrator: {
      start: async () => calls.push('start'),
      approve: async () => calls.push('approve'),
    },
  }
  assert.deepEqual(await request(deps, 'GET', PROJECT), {
    status: 200,
    data: { project: PROJECT_ID, workflowTemplates: ['template'] },
  })
  for (const action of ['start', 'approve']) {
    assert.deepEqual(await request(deps, 'POST', `${PROJECT}/${action}`), {
      status: 200,
      data: { project: PROJECT_ID },
    })
  }
  assert.deepEqual(calls, ['view', 'graph', 'templates', 'start', 'view', 'approve', 'view'])
})

test('a failed music or project write drops only its upload ref, preserves the failure and releases tracking', async () => {
  for (const path of [`${PROJECT}/uploads`, '/music/tracks?rights=own_or_licensed&title=song']) {
    const tracker = createCutoverInFlightTracker()
    const error = new Error('failed to save')
    const refs: unknown[] = []
    const dropped: unknown[] = []
    const fail = async () => {
      throw error
    }
    const deps = {
      tracker,
      store: { projectOwned: async () => true, addUploadAsset: fail, addUserTrack: fail },
      blobs: {
        put: async ({ userId, ref }: { userId: bigint; ref: unknown }) => {
          assert.equal(tracker.snapshot().activeStudio, 1)
          refs.push([userId, ref])
          return { sha: 'a'.repeat(64), bytes: 3 }
        },
        dropRefs: async (...args: unknown[]) => {
          dropped.push(args)
          throw new Error('cleanup unavailable')
        },
      },
    }
    await assert.rejects(request(deps, 'POST', path, Buffer.from('ID3')), (e) => e === error)
    assert.equal(refs.length, 1)
    assert.deepEqual(dropped, refs)
    assert.equal(tracker.snapshot().activeStudio, 0)
  }
})

test('T25: providers project just the signed-in pilot decision, hot changes and rollback', async () => {
  const pilot = (uid: string) => configRegistry.applyDbSnapshot(new Map<string, ConfigOverrideEntry>([
    ['studio_film_pilot_uids', { value: [uid], updatedAt: '2027-01-01T00:00:00Z', updatedBy: null }],
    ['studio_film_preview', { value: false, updatedAt: '2027-01-01T00:00:00Z', updatedBy: null }],
    ['studio_film_works', { value: false, updatedAt: '2027-01-01T00:00:00Z', updatedBy: null }],
  ]), configRegistry.getEpoch() + 1n)
  const features = async () => {
    const result = await request({}, 'GET', '/providers')
    assert.equal(result.status, 200)
    return (result.data as Record<string, unknown>).filmFeatures
  }
  try {
    pilot('999')
    assert.deepEqual(await features(), {
      preview: false, revisions: false, candidates: false, review: false, works: false,
    })
    pilot('247')
    assert.deepEqual(await features(), {
      preview: false, revisions: true, candidates: true, review: true, works: false,
    })
  } finally {
    configRegistry.applyDbSnapshot(new Map(), configRegistry.getEpoch() + 1n)
  }
  assert.deepEqual(await features(), {
    preview: true, revisions: true, candidates: true, review: true, works: true,
  })
})
