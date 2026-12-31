import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { signAccess } from '../../../auth/jwt.js'
import {
  attachRemotePoolPreheatTransport,
  createRemoteLanePreheatTransport,
  preheatRemotePoolSession,
} from '../../../account-pool/remoteBrainPool.js'
import {
  handleSessionPreheat,
  parseSessionPreheatRequest,
  type SessionPreheatHttpDeps,
} from '../remotePool.js'

const JWT_SECRET = 'session-preheat-endpoint-test-secret-'.repeat(2)

async function callPreheatEndpoint(
  body: Record<string, unknown>,
  depsOverrides: Partial<SessionPreheatHttpDeps> = {},
) {
  const { token } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: { authorization: `Bearer ${token}` },
    url: '/api/sessions/preheat',
    method: 'POST',
  }) as IncomingMessage
  let responseBody = ''
  const res = {
    statusCode: 0,
    setHeader: () => {},
    end: (chunk?: string) => {
      responseBody = chunk ?? ''
    },
  } as unknown as ServerResponse
  const deps = {
    jwtSecret: JWT_SECRET,
    ...depsOverrides,
  } as unknown as SessionPreheatHttpDeps
  await handleSessionPreheat(req, res, {} as never, deps)
  return {
    statusCode: res.statusCode,
    json: JSON.parse(responseBody) as Record<string, unknown>,
  }
}

test('parseSessionPreheatRequest supports both legacy { sessionKey, model } and extended { sessionId, modelId, agentId, effortLevel, reason }', () => {
  const legacy = parseSessionPreheatRequest({
    sessionKey: 'agent:coder:webchat:dm:web_sess_1234',
    model: 'deepseek-v4-flash',
  })
  assert.equal(legacy.sessionKey, 'agent:coder:webchat:dm:web_sess_1234')
  assert.equal(legacy.sessionId, 'web_sess_1234')
  assert.equal(legacy.agentId, 'coder')
  assert.equal(legacy.model, 'deepseek-v4-flash')

  const modern = parseSessionPreheatRequest({
    sessionId: 'web_sess_5678',
    modelId: 'antigravity-gemini-4-neon',
    effortLevel: 'high',
    reason: 'composer_focus',
  })
  assert.equal(modern.sessionKey, 'agent:main:webchat:dm:web_sess_5678')
  assert.equal(modern.sessionId, 'web_sess_5678')
  assert.equal(modern.agentId, 'main')
  assert.equal(modern.model, 'antigravity-gemini-4-neon')
  assert.equal(modern.effortLevel, 'high')
  assert.equal(modern.reason, 'composer_focus')
})

test('POST /api/sessions/preheat dispatches preheatUserContainer for local CCB/Codex/Antigravity and existing sessions', async () => {
  const dispatched: unknown[] = []
  const { statusCode, json } = await callPreheatEndpoint(
    {
      sessionId: 'web_local_1234',
      agentId: 'main',
      modelId: 'deepseek-v4-flash',
      effortLevel: 'medium',
      reason: 'composer_focus',
    },
    {
      resolvePreheatTarget: async (model) => ({
        isRemote: false,
        canonicalModelId: model,
        reason: 'LOCAL_PLACEMENT',
      }),
      preheatUserContainer: async (args) => {
        dispatched.push(args)
      },
    },
  )

  assert.equal(statusCode, 200)
  assert.equal(json.ok, true)
  assert.equal(json.placement, 'local')
  assert.equal(json.preheated, true)
  assert.equal(json.reason, null)
  assert.equal(json.sessionId, 'web_local_1234')
  assert.deepEqual(dispatched, [
    {
      userId: 'c:42',
      sessionId: 'web_local_1234',
      agentId: 'main',
      modelId: 'deepseek-v4-flash',
      effortLevel: 'medium',
    },
  ])

  // Pi engine local models dispatch to preheatUserContainer identically
  const piDispatched: unknown[] = []
  const piRes = await callPreheatEndpoint(
    {
      sessionId: 'web_pi_5678',
      agentId: 'main',
      modelId: 'pi-gemini-4-neon',
      effortLevel: 'high',
      reason: 'session_open',
    },
    {
      resolvePreheatTarget: async (model) => ({
        isRemote: false,
        canonicalModelId: model,
        reason: 'LOCAL_PLACEMENT',
      }),
      preheatUserContainer: async (args) => {
        piDispatched.push(args)
      },
    },
  )
  assert.equal(piRes.statusCode, 200)
  assert.equal(piRes.json.ok, true)
  assert.equal(piRes.json.placement, 'local')
  assert.equal(piRes.json.preheated, true)
  assert.deepEqual(piDispatched, [
    {
      userId: 'c:42',
      sessionId: 'web_pi_5678',
      agentId: 'main',
      modelId: 'pi-gemini-4-neon',
      effortLevel: 'high',
    },
  ])
})

test('POST /api/sessions/preheat preheats remote_pool lane via attached transport and also triggers container-side preheat', async () => {
  const containerCalls: unknown[] = []
  const ensuredLanes: unknown[] = []

  const fakeRunner = {
    query: async (sql: string) => {
      assert.doesNotMatch(
        sql,
        /p\.engine\s+NOT\s+IN\s*\(\s*'codex'\s*,\s*'antigravity'\s*\)/i,
        'SQL must not exclude antigravity profiles',
      )
      return {
        rows: [
          {
            profile_id: 'prof-ag-1',
            node_id: 'node-kl-1',
            engine: 'antigravity',
            profile_name: 'kl-mirror-ag',
            driver_id: null,
            weight: 100,
            health_score: 100,
            hot_slots: 0,
            active_slots: 0,
            max_hot_slots: 8,
            max_active_slots: 4,
            rtt_ms_p50: 45,
            node_status: 'active',
          },
        ],
      }
    },
  }

  const transport = createRemoteLanePreheatTransport({
    runtime: {
      ensureLane: async (req) => {
        ensuredLanes.push(req)
        return {
          kind: 'remote-driver-v4',
          version: 4,
          engineId: 'antigravity',
          authorityEngine: 'antigravity',
          driverId: 'antigravity',
          driverVersion: '1.0.0',
          sessionKey: req.sessionKey,
          operationId: 'op-preheat-1',
          generation: '7',
          profileId: 'prof-ag-1',
          authEpoch: 'ep-1',
        }
      },
    },
    resolveRunningContainerId: async (uid) => {
      assert.equal(uid, '42')
      return '901'
    },
  })

  const { statusCode, json } = await callPreheatEndpoint(
    {
      sessionId: 'web_remote_999',
      modelId: 'antigravity-gemini-4-neon-remote',
      reason: 'session_open',
    },
    {
      resolvePreheatTarget: async (model) => ({
        isRemote: true,
        canonicalModelId: model,
        driverId: 'antigravity',
      }),
      remotePoolPreheatTransport: transport,
      isSelfhostV5: true,
      preheatRemoteSession: (input, _runner, opts) =>
        preheatRemotePoolSession(input, fakeRunner as never, opts),
      preheatUserContainer: async (args) => {
        containerCalls.push(args)
      },
    },
  )

  assert.equal(statusCode, 200)
  assert.equal(json.ok, true)
  assert.equal(json.placement, 'remote_pool')
  assert.equal(json.preheated, true)
  assert.equal(json.reason, null)
  assert.equal(json.selectedProfileId, 'prof-ag-1')
  assert.equal(json.selectedNodeId, 'node-kl-1')
  assert.equal(json.operationId, 'op-preheat-1')
  assert.equal(json.generation, '7')
  assert.deepEqual(ensuredLanes, [
    {
      preheatOnly: true,
      uid: 42,
      containerDbId: '901',
      sessionKey: 'agent:main:webchat:dm:web_remote_999',
      canonicalModel: 'antigravity-gemini-4-neon-remote',
      engine: 'antigravity',
    },
  ])
  assert.equal(containerCalls.length, 1)
})

test('remote preheat: validated transport overlaps exactly one container preheat, without awaiting it', async () => {
  const order: string[] = []
  const model = 'antigravity-gemini-4-neon-remote'
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const result = await callPreheatEndpoint(
    { sessionId: 'web_remote_pair', modelId: model, effortLevel: 'high' },
    {
      isSelfhostV5: true,
      resolvePreheatTarget: async () => ({ isRemote: true, canonicalModelId: model }),
      preheatRemoteSession: async (input, _runner, options) => {
        order.push('selected')
        const outcome = await options!.transport!({
          ...input, engine: 'antigravity', driverId: 'antigravity',
          selectedProfileId: 'test', selectedNodeId: 'test',
        })
        order.push('settled')
        return outcome
      },
      remotePoolPreheatTransport: async () => {
        order.push('remote')
        await new Promise<void>(resolve => setImmediate(resolve))
        order.push('reply')
        return { preheated: false, reason: 'REMOTE_PREHEAT_TIMEOUT' }
      },
      preheatUserContainer: async args => {
        order.push(`container:${args.modelId}:${args.effortLevel}`)
        await held
        throw new Error('late standby failure')
      },
    },
  )
  release()
  assert.deepEqual(order, ['selected', 'remote', `container:${model}:high`, 'reply', 'settled'])
  assert.equal(result.json.preheated, false)
  assert.equal(result.json.reason, 'REMOTE_PREHEAT_TIMEOUT')
})

test('remote preheat: no speculative work before selection, synchronous standby failure stays advisory', async () => {
  let calls = 0
  const model = 'gpt-6-luna-remote'
  const opts: Partial<SessionPreheatHttpDeps> = {
    isSelfhostV5: true,
    resolvePreheatTarget: async () => ({ isRemote: true, canonicalModelId: model }),
    remotePoolPreheatTransport: async () => ({ preheated: true }),
    preheatUserContainer: () => { calls++; throw new Error('standby unavailable') },
  }
  const body = { sessionId: 'web_remote_guard', modelId: model }
  await assert.rejects(callPreheatEndpoint(body, {
    ...opts, preheatRemoteSession: async () => { throw new Error('selection failed') },
  }), /selection failed/)
  assert.equal(calls, 0)
  const res = await callPreheatEndpoint(body, {
    ...opts, preheatRemoteSession: async () => ({ preheated: false, reason: 'NO_ELIGIBLE_REMOTE_PROFILE' }),
  })
  assert.equal(calls, 1)
  assert.equal(res.json.reason, 'NO_ELIGIBLE_REMOTE_PROFILE')
})

test('preheatRemotePoolSession supports cc, codex, and antigravity profiles, respects B7 disabled gate, and reports REMOTE_TRANSPORT_NOT_ATTACHED when unattached', async () => {
  const makeRunner = (engine: 'cc' | 'codex' | 'antigravity') => ({
    query: async () => ({
      rows: [
        {
          profile_id: `prof-${engine}`,
          node_id: `node-${engine}`,
          engine,
          profile_name: `${engine}-default`,
          driver_id: null,
          weight: 100,
          health_score: 100,
          hot_slots: 0,
          active_slots: 0,
          max_hot_slots: 8,
          max_active_slots: 4,
          rtt_ms_p50: 30,
          node_status: 'active',
        },
      ],
    }),
  })

  // Unattached transport -> honest REMOTE_TRANSPORT_NOT_ATTACHED with selectedProfileId
  attachRemotePoolPreheatTransport(null)
  const unattached = await preheatRemotePoolSession(
    {
      uid: '42',
      sessionKey: 'agent:main:webchat:dm:sess_unattached',
      canonicalModelId: 'antigravity-gemini-4-neon-remote',
    },
    makeRunner('antigravity') as never,
  )
  assert.equal(unattached.preheated, false)
  assert.equal(unattached.reason, 'REMOTE_TRANSPORT_NOT_ATTACHED')
  assert.equal(unattached.selectedProfileId, 'prof-antigravity')

  // Attached transport maps cc->ccb, codex->codex, antigravity->antigravity
  const seenEngines: Array<string | undefined> = []
  const transport = createRemoteLanePreheatTransport({
    runtime: {
      ensureLane: async (req) => {
        seenEngines.push(req.engine)
        return {
          kind: 'remote-driver-v4',
          version: 4,
          engineId: req.engine ?? 'ccb',
          authorityEngine: (req.engine ?? 'ccb') as 'ccb' | 'codex' | 'antigravity',
          driverId: req.engine ?? 'cc',
          driverVersion: '1.0.0',
          sessionKey: req.sessionKey,
          operationId: `op-${req.engine}`,
          generation: '1',
          profileId: `prof-${req.engine}`,
          authEpoch: 'ep-1',
        }
      },
    },
    resolveRunningContainerId: async () => '777',
  })

  try {
    attachRemotePoolPreheatTransport(transport)
    for (const [engine, model] of [
      ['cc', 'claude-opus-4-7-remote'],
      ['codex', 'gpt-5.4-codex-remote'],
      ['antigravity', 'antigravity-gemini-4-neon-remote'],
    ] as const) {
      const res = await preheatRemotePoolSession(
        {
          uid: '42',
          sessionKey: `agent:main:webchat:dm:sess_${engine}`,
          canonicalModelId: model,
        },
        makeRunner(engine) as never,
      )
      assert.equal(res.preheated, true)
      assert.equal(res.selectedProfileId, `prof-${engine}`)
    }
    assert.deepEqual(seenEngines, ['ccb', 'codex', 'antigravity'])

    // No running container -> fails open with NO_RUNNING_CONTAINER (never provisions)
    const noContainerTransport = createRemoteLanePreheatTransport({
      runtime: {
        ensureLane: async () => {
          throw new Error('must not call ensureLane when container is not running')
        },
      },
      resolveRunningContainerId: async () => null,
    })
    const noContainer = await preheatRemotePoolSession(
      {
        uid: '42',
        sessionKey: 'agent:main:webchat:dm:sess_stopped',
        canonicalModelId: 'claude-opus-4-7-remote',
      },
      makeRunner('cc') as never,
      { transport: noContainerTransport },
    )
    assert.equal(noContainer.preheated, false)
    assert.equal(noContainer.reason, 'NO_RUNNING_CONTAINER')

    // B7 disabled gate still wins even when transport is attached
    const prev = process.env.OC_REMOTE_POOL_EXECUTION_ENABLED
    process.env.OC_REMOTE_POOL_EXECUTION_ENABLED = '0'
    try {
      const gated = await preheatRemotePoolSession(
        {
          uid: '42',
          sessionKey: 'agent:main:webchat:dm:sess_b7',
          canonicalModelId: 'claude-opus-4-7-remote',
        },
        makeRunner('cc') as never,
      )
      assert.equal(gated.preheated, false)
      assert.equal(gated.reason, 'REMOTE_POOL_EXECUTION_DISABLED')
    } finally {
      if (prev === undefined) delete process.env.OC_REMOTE_POOL_EXECUTION_ENABLED
      else process.env.OC_REMOTE_POOL_EXECUTION_ENABLED = prev
    }
  } finally {
    attachRemotePoolPreheatTransport(null)
  }
})
