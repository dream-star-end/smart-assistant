import { installDelegateSandbox } from './helpers/delegateSandbox.js'
const sandbox = installDelegateSandbox()

/**
 * Gateway HTTP: `/delegate` async job + `/delegate/wait` long-poll.
 * Drives real handleDelegateTask / handleDelegateWait on an Object.create
 * Gateway.prototype stub (same scaffold as memberDelegateLimit.test.ts).
 *
 * Covers: 45s-window complete via wait, timeout returns jobId, wait later
 * yields the final result, TTL expiry. Short constants; submit is a barrier.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/delegateAsyncJobs.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'

const PRODUCT_ENV = [
  'OC_AGENT_ID',
  'OC_SELFHOST_ENGINE_LOCAL_TURNS',
  'OC_MODEL_AUTHORITY',
  'OC_MODEL_AUTHORITY_KEYRING',
] as const
const savedProductEnv: Record<string, string | undefined> = {}
before(() => {
  for (const key of PRODUCT_ENV) {
    savedProductEnv[key] = process.env[key]
    delete process.env[key]
  }
})
after(() => {
  for (const key of PRODUCT_ENV) {
    if (savedProductEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedProductEnv[key]
  }
})

import { DelegateJobStore } from '../delegateJobs.js'
import {
  ModelCatalogClient,
  ModelCatalogUnavailableError,
  _setModelCatalogClientForTests,
  parseCatalogResponse,
} from '../modelCatalogClient.js'
import {
  DELEGATE_CONTEXT_HEADER,
  issueDelegateContextToken,
  resetDelegateContextKeyForTests,
} from '../delegateContext.js'
import {
  Gateway,
  PerTurnDelegationGuard,
  assertKnownExplicitDelegateModel,
} from '../server.js'

const PARENT_KEY = 'agent:main:webchat:dm:wsess-async-delegate'

function makeGateway(holdSubmit = false): any {
  const agent = { id: 'main', provider: 'anthropic', model: 'glm-5.2' }
  const gw = sandbox.trackGateway(Object.create(Gateway.prototype) as any)
  gw._shuttingDown = false
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  gw.deps = {
    config: {
      version: 1,
      provider: 'anthropic',
      gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'test' },
      auth: { mode: 'subscription', claudeCodePath: '/tmp/ccb' },
      defaults: { model: 'glm-5.2', permissionMode: 'default' },
      channels: { webchat: { enabled: true } },
    },
  }
  gw._getAgentsConfig = async () => ({
    default: 'main',
    agents: [agent, { id: 'hidden-reviewer' }, { id: 'coding-assistant' }],
  })
  gw._runLog = { start: () => ({}), complete: () => {} }
  let releaseHold!: () => void
  gw._holdGate = holdSubmit
    ? new Promise<void>((res) => {
        releaseHold = res
      })
    : Promise.resolve()
  gw._releaseHold = () => releaseHold?.()
  gw.sessions = {
    destroySession: async () => {},
    getByKey: () => ({ _teamModeTurn: true, _currentTurnUserText: '测试任务' }),
    getOrCreate: async (opts: any) => {
      gw._created = [...(gw._created ?? []), opts]
      return {
        agentId: opts?.agent?.id ?? 'coding-assistant',
        currentTurnStatus: null,
        runner: { interrupt: () => {}, sendPermissionResponse: () => {}, on: () => {}, off: () => {} },
      }
    },
    retireKeepResume: async (key: string) => {
      gw._retiredKeys = [...(gw._retiredKeys ?? []), key]
    },
    forgetResume: () => {},
    submit: async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
      effort?: string,
      model?: string,
    ) => {
      gw._submitted = [...(gw._submitted ?? []), { effort, model }]
      onEvent({ kind: 'block', block: { kind: 'text', text: '子任务完成' } })
      await gw._holdGate
      onEvent({ kind: 'final', meta: { cost: 0, inputTokens: 1, outputTokens: 1, turn: 1 } })
    },
    bufferPendingAgentGroup: () => true,
  }
  gw.deliver = () => {}
  return sandbox.trackGateway(gw)
}

async function call(
  gw: any,
  method: 'handleDelegateTask' | 'handleDelegateWait',
  body: Record<string, unknown>,
  targetAgentId = 'coding-assistant',
  headers: Record<string, string> = {},
  opts: { autoContext?: boolean; readBody?: () => Promise<string> } = {},
): Promise<{ status: number; body: any }> {
  const reqHeaders = { ...headers }
  if (
    method === 'handleDelegateTask' &&
    body.async === true &&
    opts.autoContext !== false &&
    !reqHeaders[DELEGATE_CONTEXT_HEADER]
  ) {
    reqHeaders[DELEGATE_CONTEXT_HEADER] = issueDelegateContextToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
    })
  }
  const req: any = { method: 'POST', headers: reqHeaders }
  gw.readBody = opts.readBody ?? (async () => JSON.stringify(body))
  let status = 0
  let raw = ''
  const res: any = {
    writeHead: (code: number) => {
      status = code
    },
    end: (chunk?: unknown) => {
      raw = String(chunk ?? '')
    },
  }
  if (method === 'handleDelegateTask') await gw.handleDelegateTask(req, res, targetAgentId)
  else await gw.handleDelegateWait(req, res)
  return { status, body: raw ? JSON.parse(raw) : {} }
}

describe('handleDelegateTask async + handleDelegateWait', () => {
  it('default sync path is unchanged: no jobId, 200 + ok/output', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '快任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.output, '子任务完成')
    assert.equal(r.body.jobId, undefined)
    assert.equal(r.body.status, undefined)
  })

  it('async:true returns jobId immediately while the child is still running', async () => {
    const gw = makeGateway(true)
    const started = Date.now()
    const r = await call(gw, 'handleDelegateTask', {
      goal: '慢任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      async: true,
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 500, `async start should not block on the child; elapsed=${elapsed}`)
    assert.equal(r.status, 200)
    assert.equal(r.body.status, 'running')
    assert.equal(typeof r.body.jobId, 'string')
    assert.match(r.body.jobId, /^dlgjob-/)
    const still = await call(gw, 'handleDelegateWait', { jobId: r.body.jobId, waitMs: 30 })
    assert.equal(still.status, 200)
    assert.equal(still.body.status, 'running')
    assert.equal(still.body.jobId, r.body.jobId)
    gw._releaseHold()
  })

  it('wait later returns the full sync-shaped result', async () => {
    const gw = makeGateway(true)
    const start = await call(gw, 'handleDelegateTask', {
      goal: '慢任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      async: true,
    })
    const jobId = start.body.jobId as string
    const pending = call(gw, 'handleDelegateWait', { jobId, waitMs: 2_000 })
    setTimeout(() => gw._releaseHold(), 20)
    const waited = await pending
    assert.equal(waited.status, 200)
    assert.equal(waited.body.status, 'done')
    assert.equal(waited.body.ok, true)
    assert.equal(waited.body.output, '子任务完成')
    assert.equal(waited.body.jobId, jobId)
    assert.equal(waited.body.httpStatus, 200)
  })

  it('TTL starts after completion: running survives, retained result later expires', async () => {
    const gw = makeGateway(false)
    let now = 1_000
    gw._delegateJobs = new DelegateJobStore({ ttlMs: 50, now: () => now })
    const created = gw._delegateJobs.create('coding-assistant')
    now = 1_100
    const running = await call(gw, 'handleDelegateWait', { jobId: created.jobId, waitMs: 30 })
    assert.equal(running.status, 200)
    assert.equal(running.body.status, 'running')
    gw._delegateJobs.complete(created.jobId, {
      httpStatus: 200,
      body: { ok: true, output: 'done' },
    })
    now = 1_151
    const r = await call(gw, 'handleDelegateWait', { jobId: created.jobId, waitMs: 30 })
    assert.equal(r.status, 404)
    assert.equal(r.body.status, 'expired')
    assert.match(String(r.body.error), /expired/)
  })

  it('wait on an unknown jobId is expired, not a hang', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateWait', { jobId: 'dlgjob-nope', waitMs: 30 })
    assert.equal(r.status, 404)
    assert.equal(r.body.status, 'expired')
  })

  it('async start and wait-running share the minted sessionKey', async () => {
    const gw = makeGateway(true)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '慢任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      async: true,
    })
    assert.equal(r.status, 200)
    assert.equal(typeof r.body.sessionKey, 'string')
    assert.match(String(r.body.sessionKey), /^agent:coding-assistant:delegate:main:\d+:[0-9a-f]+$/)
    const still = await call(gw, 'handleDelegateWait', { jobId: r.body.jobId, waitMs: 30 })
    assert.equal(still.body.sessionKey, r.body.sessionKey)
    const second = await call(gw, 'handleDelegateTask', {
      goal: '并发续跑应 409',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      resumeSessionKey: r.body.sessionKey,
      async: true,
    })
    assert.equal(second.status, 409)
    gw._releaseHold()
  })

  it('wrong parent cannot resume; after complete, matching parent can', async () => {
    const gw = makeGateway(false)
    const first = await call(gw, 'handleDelegateTask', {
      goal: '快任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
    })
    assert.equal(first.status, 200)
    assert.equal(typeof first.body.sessionKey, 'string')
    assert.ok(Array.isArray(gw._retiredKeys) && gw._retiredKeys.includes(first.body.sessionKey))
    const stolen = await call(gw, 'handleDelegateTask', {
      goal: '偷钥匙',
      sourceAgent: 'main',
      parentSessionKey: 'agent:main:webchat:dm:other',
      resumeSessionKey: first.body.sessionKey,
    })
    assert.equal(stolen.status, 400)
    const patrol = await call(gw, 'handleDelegateTask', {
      goal: 'taskboard key',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      resumeSessionKey: 'agent:coding-assistant:taskboard:t:s:r',
    })
    assert.equal(patrol.status, 400)
    const again = await call(gw, 'handleDelegateTask', {
      goal: '复审',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      resumeSessionKey: first.body.sessionKey,
    })
    assert.equal(again.status, 200)
    assert.equal(again.body.sessionKey, first.body.sessionKey)
  })

  it('retireKeepResume throw keeps occupancy while hasLiveSession is still true', async () => {
    const gw = makeGateway(false)
    gw.sessions.hasLiveSession = (key: string) => key === gw._heldKey
    gw.sessions.retireKeepResume = async (key: string) => {
      gw._heldKey = key
      throw new Error('shutdown failed')
    }
    const first = await call(gw, 'handleDelegateTask', {
      goal: '快任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
    })
    assert.equal(first.status, 200)
    const again = await call(gw, 'handleDelegateTask', {
      goal: '复审',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      resumeSessionKey: first.body.sessionKey,
    })
    assert.equal(again.status, 409)
  })

  it('retireKeepResume throw still releases after the live session is gone', async () => {
    const gw = makeGateway(false)
    gw.sessions.retireKeepResume = async () => {
      throw new Error('shutdown failed')
    }
    const first = await call(gw, 'handleDelegateTask', {
      goal: '快任务',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
    })
    assert.equal(first.status, 200)
    const again = await call(gw, 'handleDelegateTask', {
      goal: '复审',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      resumeSessionKey: first.body.sessionKey,
    })
    assert.equal(again.status, 200)
    assert.equal(again.body.sessionKey, first.body.sessionKey)
  })
})

describe('handleDelegateTask model override', () => {
  it('dotted agentId 返回 JSON 400,指向 model 参数', async () => {
    const gw = makeGateway(false)
    const r = await call(
      gw,
      'handleDelegateTask',
      { goal: '测', sourceAgent: 'main', parentSessionKey: PARENT_KEY },
      'cursor-grok-4.6-high-fast',
    )
    assert.equal(r.status, 400)
    assert.match(String(r.body.error ?? r.body), /model/)
  })

  it('非法 model 返回 400', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '测',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      model: 'not a model',
    })
    assert.equal(r.status, 400)
    assert.match(String(r.body.error ?? r.body), /model 无效/)
  })

  it('合法 model 传到 getOrCreate 与 submit', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '测 MiniMax-M4',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      model: 'MiniMax-M4',
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(gw._created[0].model, 'MiniMax-M4')
    assert.equal(gw._created[0].agent.model, 'MiniMax-M4')
    assert.equal(gw._submitted[0].model, 'MiniMax-M4')
  })

  it('不传 model 时 flag-off 隐式选型真实绑定四大家族模型（旧 GLM 默认回落 deepseek-v4-flash）', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '普通',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
    })
    assert.equal(r.status, 200)
    assert.equal(gw._created[0].model, 'deepseek-v4-flash')
    assert.equal(gw._submitted[0].model, 'deepseek-v4-flash')
  })

  it('flag-off explicit unknown model returns 400 DELEGATE_MODEL_UNKNOWN', async () => {
    const gw = makeGateway(false)
    const r = await call(gw, 'handleDelegateTask', {
      goal: '测',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      model: 'definitely-not-a-model',
    })
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'DELEGATE_MODEL_UNKNOWN')
    assert.equal(gw._created, undefined)
  })

  it('async flag-off explicit unknown model rejects at entry (no job)', async () => {
    const gw = makeGateway(false)
    const start = await call(gw, 'handleDelegateTask', {
      goal: '测',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      model: 'definitely-not-a-model',
      async: true,
    })
    assert.equal(start.status, 400)
    assert.equal(start.body.code, 'DELEGATE_MODEL_UNKNOWN')
    assert.equal(start.body.jobId, undefined)
    assert.equal(gw._created, undefined)
  })

  it('flag-off explicit known slugs still spawn', async () => {
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('grok-build'))
    // Use static non-4-family slug `glm-5.3` (`glm-5.3-zai` retired with zai static provider in OCV5-1107 Phase 1).
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('glm-5.3'))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('MiniMax-M4'))
    const gw = makeGateway(false)
    // Probe CCB 4-family slugs here (xai/grok retired in OCV5-1090, replaced by MiniMax-M4).
    for (const model of ['deepseek-v4-flash', 'MiniMax-M4']) {
      gw._created = undefined
      gw._submitted = undefined
      const r = await call(gw, 'handleDelegateTask', {
        goal: '测',
        sourceAgent: 'main',
        parentSessionKey: PARENT_KEY,
        model,
      })
      assert.equal(r.status, 200, model)
      assert.equal(gw._created[0].model, model, model)
    }
    // Non-4-family explicit slug rejects 400 DELEGATE_MODEL_FAMILY_NOT_ALLOWED even when flag-off.
    gw._created = undefined
    const rejected = await call(gw, 'handleDelegateTask', {
      goal: '测',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      model: 'glm-5.3',
    })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED')
    assert.equal(rejected.body.failure_class, 'invalid_model')
    assert.equal(gw._created, undefined)
  })

  it('OCV5-897 B7: async explicit non-4-family model rejects 400 at entry (flag-off and flag-on) before job/slot/queue-429/resume', async () => {
    const prevAuth = process.env.OC_MODEL_AUTHORITY
    const prevSm = process.env.OC_DELEGATE_SM
    try {
      // Flag-off async with full queue (0 jobs created, 400 beats 429)
      process.env.OC_MODEL_AUTHORITY = '0'
      process.env.OC_DELEGATE_SM = '1'
      {
        const gw = makeGateway(false)
        let admitCreateCalls = 0
        gw._admitDelegateCreate = () => {
          admitCreateCalls += 1
          return { ok: false, httpStatus: 429, error: 'queue full' }
        }
        const token = issueDelegateContextToken({
          agentId: 'main',
          sessionKey: PARENT_KEY,
          depth: 0,
        })
        const r = await call(
          gw,
          'handleDelegateTask',
          { goal: 'bad family async flag-off', model: 'glm-5.3', async: true },
          'coding-assistant',
          { [DELEGATE_CONTEXT_HEADER]: token },
        )
        assert.equal(r.status, 400)
        assert.equal(r.body.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED')
        assert.equal(r.body.failure_class, 'invalid_model')
        assert.equal(r.body.jobId, undefined)
        assert.equal(admitCreateCalls, 0, '400 invalid model must reject before 429 queue/slot gate')
        assert.equal(gw._delegateJobs?.size ?? 0, 0, 'must create 0 async jobs')
        assert.equal(gw._created, undefined)
      }

      // Flag-on async with catalog projection: non-4-family -> 400, catalog unavailable -> 503
      process.env.OC_MODEL_AUTHORITY = '1'
      const catalogView = parseCatalogResponse({
        models: [
          {
            model_id: 'glm-5.2',
            display_name: 'glm-5.2',
            engine: 'ccb',
            provider_id: 'ark',
            context_window: 200_000,
            supported_efforts: ['high'],
            supports_vision: false,
            capability_zero: true,
            supports_thinking: true,
            default_effort: 'high',
          },
          {
            model_id: 'deepseek-v4-flash',
            display_name: 'deepseek-v4-flash',
            engine: 'ccb',
            provider_id: 'ark',
            context_window: 200_000,
            supported_efforts: ['high'],
            supports_vision: false,
            capability_zero: true,
            supports_thinking: true,
            default_effort: 'high',
          },
          {
            model_id: 'antigravity-gemini-4-neon',
            display_name: 'antigravity-gemini-4-neon',
            engine: 'antigravity',
            provider_id: 'antigravity',
            context_window: 200_000,
            supported_efforts: ['high'],
            supports_vision: true,
            capability_zero: false,
            supports_thinking: true,
            default_effort: 'high',
          },
        ],
        aliases: {},
        projection_revision: 'proj-1',
        security_epoch: '7',
      })
      _setModelCatalogClientForTests({
        getView: async () => catalogView,
        getRoutingView: async () => catalogView,
      } as unknown as ModelCatalogClient)
      {
        const gw = makeGateway(false)
        let admitCreateCalls = 0
        gw._admitDelegateCreate = () => {
          admitCreateCalls += 1
          return { ok: false, httpStatus: 429, error: 'queue full' }
        }
        const token = issueDelegateContextToken({
          agentId: 'main',
          sessionKey: PARENT_KEY,
          depth: 0,
        })
        const r = await call(
          gw,
          'handleDelegateTask',
          { goal: 'bad family async flag-on', model: 'glm-5.2', async: true },
          'coding-assistant',
          { [DELEGATE_CONTEXT_HEADER]: token },
        )
        assert.equal(r.status, 400)
        assert.equal(r.body.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED')
        assert.equal(r.body.failure_class, 'invalid_model')
        assert.equal(r.body.jobId, undefined)
        assert.equal(admitCreateCalls, 0)
        assert.equal(gw._delegateJobs?.size ?? 0, 0)
      }

      // Flag-on catalog unavailable -> 503 MODEL_CATALOG_UNAVAILABLE, 0 jobs
      _setModelCatalogClientForTests({
        getView: async () => {
          throw new ModelCatalogUnavailableError('catalog down')
        },
        getRoutingView: async () => {
          throw new ModelCatalogUnavailableError('catalog down')
        },
      } as unknown as ModelCatalogClient)
      {
        const gw = makeGateway(false)
        const token = issueDelegateContextToken({
          agentId: 'main',
          sessionKey: PARENT_KEY,
          depth: 0,
        })
        const r = await call(
          gw,
          'handleDelegateTask',
          { goal: 'catalog down async flag-on', model: 'deepseek-v4-flash', async: true },
          'coding-assistant',
          { [DELEGATE_CONTEXT_HEADER]: token },
        )
        assert.equal(r.status, 503)
        assert.equal(r.body.code, 'MODEL_CATALOG_UNAVAILABLE')
        assert.equal(r.body.jobId, undefined)
        assert.equal(gw._delegateJobs?.size ?? 0, 0)
      }
    } finally {
      _setModelCatalogClientForTests(null)
      if (prevAuth === undefined) delete process.env.OC_MODEL_AUTHORITY
      else process.env.OC_MODEL_AUTHORITY = prevAuth
      if (prevSm === undefined) delete process.env.OC_DELEGATE_SM
      else process.env.OC_DELEGATE_SM = prevSm
    }
  })

  it('signed context overrides forged sourceAgent/depth/parentSessionKey', async () => {
    resetDelegateContextKeyForTests()
    const gw = makeGateway(true)
    const token = issueDelegateContextToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 2,
    })
    const seen: any[] = []
    const orig = gw._runDelegateTask?.bind(gw)
    gw._runDelegateTask = async (input: any) => {
      seen.push(input)
      return { kind: 'ok', output: 'x', sessionKey: input.sessionKey }
    }
    const r = await call(
      gw,
      'handleDelegateTask',
      {
        goal: 'forged',
        sourceAgent: 'coding-assistant',
        parentSessionKey: 'forged-parent',
        async: true,
      },
      'coding-assistant',
      { [DELEGATE_CONTEXT_HEADER]: token, 'x-delegation-depth': '0' },
    )
    assert.equal(r.status, 200)
    assert.equal(typeof r.body.jobId, 'string')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].sourceAgent, 'main')
    assert.equal(seen[0].depth, 2)
    assert.equal(seen[0].parentSessionKey, PARENT_KEY)
    void orig
  })

  it('async without context is 401 even if the caller could present a bearer', async () => {
    const gw = makeGateway(true)
    let ran = 0
    gw._runDelegateTask = async () => {
      ran += 1
      return { kind: 'ok', output: 'x' }
    }
    const r = await call(
      gw,
      'handleDelegateTask',
      { goal: 'x', sourceAgent: 'main', parentSessionKey: PARENT_KEY, async: true },
      'coding-assistant',
      {},
      { autoContext: false },
    )
    assert.equal(r.status, 401)
    assert.match(String(r.body.error || r.body), /delegate context/)
    assert.equal(ran, 0)
  })

  it('invalid signed context is 401 and does not start a job', async () => {
    const gw = makeGateway(true)
    let ran = 0
    gw._runDelegateTask = async () => {
      ran += 1
      return { kind: 'ok', output: 'x' }
    }
    const r = await call(
      gw,
      'handleDelegateTask',
      { goal: 'x', sourceAgent: 'main', parentSessionKey: PARENT_KEY, async: true },
      'coding-assistant',
      { [DELEGATE_CONTEXT_HEADER]: 'not-a-token' },
    )
    assert.equal(r.status, 401)
    assert.equal(ran, 0)
  })

  it('callbackOnComplete still injects when _runDelegateTask rejects', async () => {
    const gw = makeGateway(false)
    const injected: Array<{ error?: string; jobId: string }> = []
    gw._runDelegateTask = async () => {
      throw new Error('mapped exec boom')
    }
    gw.injectSendToAgentCallback = async (args: { error?: string; jobId: string }) => {
      injected.push(args)
      return { kind: 'injected' }
    }
    const r = await call(gw, 'handleDelegateTask', {
      goal: '查萧山',
      sourceAgent: 'main',
      parentSessionKey: PARENT_KEY,
      async: true,
      callbackOnComplete: 'origin-inject',
      streamProgress: true,
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.status, 'running')
    for (let i = 0; i < 30 && injected.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(injected.length, 1)
    assert.match(String(injected[0]?.error), /boom/)
  })

  it('callbackOnComplete=none transitions to completed and fires onTerminal under sm=false without origin-inject or adoption', async () => {
    const prevSm = process.env.OC_DELEGATE_SM
    Reflect.deleteProperty(process.env, 'OC_DELEGATE_SM')
    try {
      const gw = makeGateway(false)
      const injected: unknown[] = []
      const persistedIntents: unknown[] = []
      const terminalSnaps: Array<{ id: string; state: string; callback: string; callbackState: string }> = []
      gw._persistSendToAgentIntent = async (intent: unknown) => { persistedIntents.push(intent) }
      gw.injectSendToAgentCallback = async (args: unknown) => {
        injected.push(args)
        return { kind: 'injected' }
      }
      gw._runDelegateTask = async () => ({ kind: 'completed', output: 'cluster node output', sessionKey: 'sk-child' })
      const { registerAssistantTerminalHook } = await import('../assistant/runtimeHooks.js')
      registerAssistantTerminalHook(gw, (job) => {
        terminalSnaps.push({
          id: job.id,
          state: job.state,
          callback: job.callback,
          callbackState: job.callbackState,
        })
      })
      const r = await call(gw, 'handleDelegateTask', {
        goal: '【常驻岗位·前沿雷达】巡检',
        sourceAgent: 'main',
        parentSessionKey: PARENT_KEY,
        async: true,
        callbackOnComplete: 'none',
      })
      assert.equal(r.status, 200)
      assert.equal(r.body.status, 'running')
      const jobId = String(r.body.jobId)
      for (let i = 0; i < 50 && terminalSnaps.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(terminalSnaps.length, 1)
      assert.equal(terminalSnaps[0]?.id, jobId)
      assert.equal(terminalSnaps[0]?.state, 'completed')
      assert.equal(terminalSnaps[0]?.callback, 'none')
      assert.equal(terminalSnaps[0]?.callbackState, 'skipped_silent')
      assert.equal(persistedIntents.length, 0)
      assert.equal(injected.length, 0)
      const adopted = gw._delegateJobs.adoptOrphanedStdoutWait(PARENT_KEY, { parentEngine: 'ccb' })
      assert.equal(adopted.length, 0)
    } finally {
      if (prevSm === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_SM')
      else process.env.OC_DELEGATE_SM = prevSm
    }
  })

  it('nested send_to_agent captures the root webchat before its parent session retires', async () => {
    const gw = makeGateway(false)
    const nestedKey = 'agent:main:delegate:main:1:nested'
    gw._activeSendToAgentCallbacks = new Map()
    gw._persistSendToAgentIntent = async () => {}
    gw.sessions.getByKey = (key: string) => key === nestedKey
      ? {
          sessionKey: nestedKey,
          channel: 'delegate',
          peerId: 'nested',
          agentId: 'main',
          userId: 'default',
          parentSessionKey: PARENT_KEY,
          progressRunId: 'dlg-first',
        }
      : key === PARENT_KEY
        ? {
            sessionKey: PARENT_KEY,
            channel: 'webchat',
            peerId: 'wsess-async-delegate',
            agentId: 'main',
            userId: 'default',
          }
        : undefined
    gw._runDelegateTask = async () => { throw new Error('nested done') }
    const injected: any[] = []
    gw.injectSendToAgentCallback = async (args: any) => {
      injected.push(args)
      return { kind: 'injected' }
    }
    const token = issueDelegateContextToken({ agentId: 'main', sessionKey: nestedKey, depth: 1 })
    const r = await call(
      gw,
      'handleDelegateTask',
      { goal: 'nested background', async: true, callbackOnComplete: 'origin-inject' },
      'coding-assistant',
      { [DELEGATE_CONTEXT_HEADER]: token, 'x-delegation-depth': '1' },
      { autoContext: false },
    )
    assert.equal(r.status, 200)
    for (let i = 0; i < 30 && injected.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(injected.length, 1)
    assert.equal(injected[0].parentSessionKey, PARENT_KEY)
    assert.equal(injected[0].userId, 'default')
  })

  it('callback dispatch is retryable while the gateway is shutting down', async () => {
    const gw = makeGateway(false)
    gw._shuttingDown = true
    gw._runtimeRecycleDrainUntil = 0
    const result = await gw.trySendToAgentCallbackDispatch({
      origin: {
        sessionKey: PARENT_KEY,
        agentId: 'main',
        channel: 'webchat',
        peerKind: 'dm',
        peerId: 'wsess-async-delegate',
      },
      userId: 'default',
      text: 'callback',
      clientMessageId: 'sta-cb-x',
      jobId: 'dlgjob-x',
    })
    assert.equal(result.kind, 'retryable_failure')
    assert.equal(result.code, 'NO_TRANSPORT')
  })
})

describe('605 delegate trace boundaries', () => {
  const parentTraceId = 'a'.repeat(32)
  const childTraceId = 'b'.repeat(32)
  const signed = () => ({ [DELEGATE_CONTEXT_HEADER]: issueDelegateContextToken({ agentId: 'main', sessionKey: PARENT_KEY, depth: 0, traceId: parentTraceId }) })

  async function mintBarrier() {
    let arrived!: () => void
    let release!: (status: number) => void
    let observed: any
    let readyTimeout: ReturnType<typeof setTimeout>
    const ready = new Promise<void>((resolve, reject) => {
      arrived = () => { clearTimeout(readyTimeout); resolve() }
      readyTimeout = setTimeout(() => reject(new Error('trace fixture did not receive mint request')), 4000)
    })
    const gate = new Promise<number>(resolve => { release = resolve })
    const server = createServer(async (req, res) => {
      if (req.url === '/internal/v3/marketplace/sync') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ identityCompat: { schema: 1, userId: '765', profiles: [] } }))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      observed = JSON.parse(Buffer.concat(chunks).toString())
      arrived()
      const status = await gate
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ traceId: childTraceId, parentTraceId: observed.parentTraceId }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as any).port}`
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'synthetic-proof-only'
    process.env.OC_USER_ID = '765'
    return { ready, release, observed: () => observed, close: async () => {
      clearTimeout(readyTimeout)
      release(503)
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    } }
  }
  async function drained(gw: any) {
    const deadline = Date.now() + 2000
    while (gw._activeDelegations !== 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(gw._activeDelegations, 0)
  }

  it('parent Stop during mint cannot create a child and does not consume queue budget', async () => {
    const gw = makeGateway()
    gw.sessions.getByKey = (key: string) => key === PARENT_KEY ? { sessionKey: PARENT_KEY, channel: 'webchat', agentId: 'main', _teamModeTurn: true } : undefined
    gw.sessions.interrupt = () => false
    const mint = await mintBarrier()
    try {
      const pending = call(gw, 'handleDelegateTask', { goal: 'stop during mint' }, 'coding-assistant', signed())
      await Promise.race([mint.ready, pending.then(() => { throw new Error('delegate returned before trace fixture') })])
      assert.equal(gw._delegateQueueWaiters?.size ?? 0, 0)
      assert.equal(gw._interruptDelegationsForParent(PARENT_KEY), true)
      mint.release(200)
      await pending
      assert.equal(gw._created?.length ?? 0, 0)
      assert.equal(gw._submitted?.length ?? 0, 0)
      await drained(gw)
    } finally { await mint.close() }
  })

  it('failed mint also rechecks async owner fence before spawn', async () => {
    process.env.OC_DELEGATE_SM = '1'
    const gw = makeGateway()
    const mint = await mintBarrier()
    try {
      const response = await call(gw, 'handleDelegateTask', { goal: 'lose fence', async: true }, 'coding-assistant', signed())
      await mint.ready
      const snap = gw._delegateJobs.snapshotOf(response.body.jobId)
      assert.equal(snap.parentTraceId, parentTraceId)
      const paused = gw._delegateJobs.pauseForCutover(snap.id, { claimToken: snap.claimToken, fencingEpoch: snap.fencingEpoch, generation: 1, checkpointKind: 'none' })
      assert.ok(paused)
      mint.release(503)
      await drained(gw)
      assert.equal(gw._created?.length ?? 0, 0)
      assert.equal(gw._submitted?.length ?? 0, 0)
    } finally { await mint.close() }
  })

  it('canonical child reaches submit while parent remains frozen before delayed body read', async () => {
    const gw = makeGateway()
    const submit = gw.sessions.submit
    let submittedTrace: unknown
    gw.sessions.submit = (...args: any[]) => { submittedTrace = args[6]; return submit(...args) }
    const headers = signed()
    const mint = await mintBarrier()
    try {
      const pending = call(gw, 'handleDelegateTask', { goal: 'canonical trace' }, 'coding-assistant', headers, { readBody: async () => {
        headers[DELEGATE_CONTEXT_HEADER] = issueDelegateContextToken({ agentId: 'main', sessionKey: PARENT_KEY, depth: 0, traceId: 'c'.repeat(32) })
        return JSON.stringify({ goal: 'canonical trace', parentTraceId: 'd'.repeat(32) })
      } })
      await Promise.race([mint.ready, pending.then(() => { throw new Error('delegate returned before trace fixture') })])
      assert.equal(mint.observed().parentTraceId, parentTraceId)
      mint.release(200)
      const result = await pending
      assert.equal(result.status, 200)
      assert.equal(submittedTrace, childTraceId)
    } finally { await mint.close() }
  })

  it('token expiring while body is read is still rejected before mint or spawn', async (t) => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const gw = makeGateway()
    const headers = { [DELEGATE_CONTEXT_HEADER]: issueDelegateContextToken({ agentId: 'main', sessionKey: PARENT_KEY, depth: 0, traceId: parentTraceId, ttlMs: 1000 }) }
    const response = await call(gw, 'handleDelegateTask', { goal: 'expired' }, 'coding-assistant', headers, { readBody: async () => { now += 1001; return JSON.stringify({ goal: 'expired' }) } })
    assert.equal(response.status, 401)
    assert.equal(gw._created?.length ?? 0, 0)
  })
})
