/**
 * Advisor consult route: admit/spawn/deliver/settle counts, fail-closed catalog,
 * no silent model swap, job+slot always created, settle_pending is not settled.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/advisorConsultRoute.test.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CONSULT_INVOCATION_HEADER } from '@openclaude/protocol'

import { AdvisorConfigStore } from '../advisorConfigStore.js'
import { AdvisorConsultStore } from '../advisorConsultStore.js'
import {
  DELEGATE_CONTEXT_HEADER,
  hashConsultTurnToken,
  inspectConsultTurnToken,
  issueConsultTurnToken,
  resetDelegateContextKeyForTests,
} from '../delegateContext.js'
import { createDelegateEngineBillingClient, type DelegateEngineBillingAdmission } from '../delegateEngineBilling.js'
import { DelegateJobStore } from '../delegateJobs.js'
import { _setModelCatalogClientForTests } from '../modelCatalogClient.js'
import { Gateway, PerTurnDelegationGuard } from '../server.js'
import { SessionManager } from '../sessionManager.js'

const PARENT_KEY = 'agent:main:webchat:dm:wsess-advisor-route'
const TURN_KEY = 'a'.repeat(64)
const REQUEST_ID = 'ab'.repeat(16)
const ENV_KEYS = [
  'OC_SELFHOST_ENGINE_LOCAL_TURNS',
  'OC_ADVISOR_OPEN_ENGINES',
  'OC_MODEL_AUTHORITY',
] as const
const ORIG_ENV: Record<string, string | undefined> = {}
for (const key of ENV_KEYS) ORIG_ENV[key] = process.env[key]

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (ORIG_ENV[key] === undefined) delete process.env[key]
    else process.env[key] = ORIG_ENV[key]
  }
}

/** Minimal gpt-6.3-astra/codex catalog; same shape as collaborationConfigHttp.test.ts. */
function advisorCatalogView() {
  const models = [
    {
      modelId: 'glm-5.2',
      displayName: 'GLM-5.2',
      engine: 'ccb' as const,
      providerId: 'ccb',
      contextWindow: 200000,
      supportedEfforts: ['high'],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6-Astra',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 200000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
  ]
  return {
    models,
    projectionRevision: '1',
    availabilityRevision: '1',
    securityEpoch: '1',
    canonicalize: (id: string) => id,
    aliasEntries: () => [],
    isRoutable: (id: string) => models.some((row) => row.modelId === id),
    resolve: (id: string) => models.find((row) => row.modelId === id) ?? null,
    engineOf: (id: string) => models.find((row) => row.modelId === id)?.engine ?? null,
  }
}

async function withAdvisorCatalog<T>(fn: (calls: { routing: number }) => Promise<T>): Promise<T> {
  const calls = { routing: 0 }
  _setModelCatalogClientForTests({
    getRoutingView: async () => {
      calls.routing += 1
      return advisorCatalogView()
    },
  } as never)
  try {
    return await fn(calls)
  } finally {
    _setModelCatalogClientForTests(null)
  }
}
afterEach(() => {
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  process.env.OC_ADVISOR_OPEN_ENGINES = 'codex'
  process.env.OC_MODEL_AUTHORITY = '0'
  _setModelCatalogClientForTests(null)
})
after(() => {
  restoreEnv()
  _setModelCatalogClientForTests(null)
  resetDelegateContextKeyForTests()
})
process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
process.env.OC_ADVISOR_OPEN_ENGINES = 'codex'
process.env.OC_MODEL_AUTHORITY = '0'

function makeBilling() {
  const admits: unknown[] = []
  const settles: unknown[] = []
  const abandons: string[] = []
  return {
    admits,
    settles,
    abandons,
    async admit(input: unknown): Promise<DelegateEngineBillingAdmission> {
      admits.push(input)
      return {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        route: { kind: 'official_oauth', groupId: '42' },
      }
    },
    async settle(billing: unknown) {
      settles.push(billing)
    },
    async abandon(requestId: string) {
      abandons.push(requestId)
    },
  }
}

// Stop at the requested lifecycle boundary, not after an assumed delay.
async function waitForConsultPoint(name: string, reached: () => boolean) {
  const until = Date.now() + 2_000
  while (!reached()) {
    assert.ok(Date.now() < until, `consult did not reach ${name}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

async function http(
  gw: any,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const url = new URL(path, 'http://127.0.0.1')
  const req: any = { method, headers }
  gw.readBody = async () => (body === undefined ? '' : JSON.stringify(body))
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
  if (path === '/api/agents/advisor/consult') {
    await gw.handleConsultAdvisor(req, res)
  } else if (path.startsWith('/api/collaboration-config')) {
    await gw.handleCollaborationConfig(req, res, url)
  } else if (path.startsWith('/api/agents/') && path.endsWith('/delegate')) {
    await gw.handleDelegateTask(req, res, 'advisor')
  } else {
    throw new Error(`unexpected path ${path}`)
  }
  return { status, body: raw ? JSON.parse(raw) : {} }
}

async function makeGateway(opts?: {
  emitBilling?: boolean
  settleError?: Error
  submitError?: Error
  hangSubmit?: boolean
  turnKey?: string
}): Promise<{ gw: any; billing: ReturnType<typeof makeBilling>; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'oc-adv-route-'))
  const billing = makeBilling()
  if (opts?.settleError) {
    billing.settle = async (frame: unknown) => {
      billing.settles.push(frame)
      throw opts.settleError
    }
  }
  const parent = {
    agentId: 'main',
    _collabModeTurn: 'advisor',
    _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
    _currentTurnKey: opts?.turnKey ?? TURN_KEY,
    _currentTurnUserText: 'fix the red test',
    _injectedTurnConstraints: 'keep the public API',
    sessionKey: PARENT_KEY,
    channel: 'webchat',
    peerId: 'wsess-advisor-route',
    userId: '3',
    providerTag: 'ccb',
    runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
  }
  const gw = Object.create(Gateway.prototype) as any
  gw._shuttingDown = false
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._runningDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  gw._readDelegateMemoryPressure = () => null
  gw._delegateEngineBilling = billing
  gw._advisorConsults = new AdvisorConsultStore(join(dir, 'advisor-consults.db'))
  gw._advisorConfig = new AdvisorConfigStore(join(dir, 'collaboration-config.json'))
  gw._delegateJobs = new DelegateJobStore({ ttlMs: 60_000 })
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  gw.getUserId = () => '3'
  gw._loadClientSession = async () => null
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
    agents: [{ id: 'main', provider: 'anthropic', model: 'glm-5.2' }],
  })
  gw.sessions = {
    getByKey: (key: string) => {
      if (key === PARENT_KEY) return parent
      if (String(key).startsWith('advisor:')) return { sessionKey: key, runner: {} }
      return undefined
    },
    destroySession: async () => {},
    getOrCreate: async () => {
      gw._spawnCount = (gw._spawnCount ?? 0) + 1
      return {
        agentId: 'advisor',
        currentTurnStatus: null,
        runner: { interrupt: () => {}, shutdown: () => {}, off: () => {}, on: () => {} },
      }
    },
    submit: async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
      _effort?: string | null,
      _model?: string,
      requestId?: string,
      _traceId?: string,
      _conversationMode?: string,
      submitOpts?: { codexRoute?: unknown },
    ) => {
      gw._lastSubmitRequestId = requestId
      gw._lastCodexRoute = submitOpts?.codexRoute ?? null
      gw._submitOnEvent = onEvent
      gw._submitCount = (gw._submitCount ?? 0) + 1
      if (opts?.submitError) throw opts.submitError
      if (opts?.hangSubmit) {
        await new Promise(() => {})
        return
      }
      if (opts?.emitBilling !== false) {
        onEvent({
          kind: 'codex_billing',
          requestId,
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          status: 'success',
          durationMs: 12,
          usage: { input_tokens: 8, output_tokens: 3 },
          delegateAgentId: 'advisor',
          parentSessionId: 'wsess-advisor-route',
        })
      }
      onEvent({ kind: 'block', block: { kind: 'text', text: 'check the assertion first' } })
    },
    interrupt: (key: string) => {
      gw._interrupted = key
      return true
    },
  }
  return { gw, billing, dir }
}

function consultHeaders(
  over: Record<string, string> = {},
  turnKey = TURN_KEY,
): Record<string, string> {
  const token = issueConsultTurnToken({
    agentId: 'main',
    sessionKey: PARENT_KEY,
    depth: 0,
    turnKey,
    turnIndex: 1,
    collabMode: 'advisor',
    configVersion: 'v1:advisor:gpt-6.3-astra',
  })
  return {
    [DELEGATE_CONTEXT_HEADER]: token,
    [CONSULT_INVOCATION_HEADER]: `cinv-test-${Math.random().toString(36).slice(2, 10)}`,
    ...over,
  }
}

describe('advisor consult route lifecycle', () => {
  it('admits, always creates a job+slot, spawns once, settles once', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders()
    const r = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'settled')
    assert.equal(r.body.advice, 'check the assertion first')
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.settles.length, 1)
    assert.equal(billing.abandons.length, 0)
    assert.equal(gw._spawnCount, 1)
    assert.equal(gw._lastSubmitRequestId, REQUEST_ID)
    assert.ok(r.body.jobId)
    const job = gw._delegateJobs.snapshotOf(r.body.jobId)
    assert.equal(job?.kind, 'advisor')
    assert.equal(gw._activeDelegations, 0)
    const rec = gw._advisorConsults.findById(r.body.consultId)
    assert.equal(rec.state, 'settled')
    assert.equal(rec.billingRequestId, REQUEST_ID)
  })

  it('refuses a stale advisor selection even if the parent turn key is unchanged', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders()
    gw.sessions.getByKey(PARENT_KEY)._advisorTurn = {
      advisorModel: 'other-model', configVersion: 'v1:advisor:other-model',
    }
    const result = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why?' }, headers)
    assert.equal(result.status, 409)
    assert.equal(billing.admits.length, 0)
    assert.equal(gw._spawnCount ?? 0, 0)
  })

  it('reuses the same invocation without a second admit', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-reuse-1' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    const second = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(second.body.reused, true)
    assert.equal(second.body.consultId, first.body.consultId)
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount, 1)
  })

  it('settle failure stays settle_pending and does not abandon', async () => {
    const { gw, billing } = await makeGateway({ settleError: new Error('master 503') })
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'settle_pending')
    assert.equal(billing.settles.length, 1)
    assert.equal(billing.abandons.length, 0)
    const rec = gw._advisorConsults.findById(r.body.consultId)
    assert.equal(rec.state, 'settle_pending')
    assert.equal(rec.billingRequestId, REQUEST_ID)
    assert.equal(gw._advisorConsults.listByState('settled').length, 0)
    assert.equal(gw._activeDelegations, 0)
  })

  it('missing billing frame fails closed and abandons once', async () => {
    const { gw, billing } = await makeGateway({ emitBilling: false })
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'failed')
    assert.equal(billing.settles.length, 0)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
    assert.equal(gw._advisorConsults.findById(r.body.consultId).state, 'failed')
  })

  it('parent Stop interrupts the in-flight advisor session', async () => {
    const { gw } = await makeGateway({ hangSubmit: true })
    let resume!: () => void
    gw.sessions.submit = async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
    ) => {
      gw._submitOnEvent = onEvent
      await new Promise<void>((resolve) => {
        resume = resolve
      })
      const err = Object.assign(new Error('stopped'), { errorCode: 'USER_CANCELLED' })
      onEvent({ kind: 'error', error: err.message, errorCode: 'USER_CANCELLED' })
      throw err
    }
    const pending = http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    await waitForConsultPoint('submit', () => typeof resume === 'function')
    assert.ok((gw._activeDelegationsByParent.get(PARENT_KEY)?.size ?? 0) >= 1)
    const interrupted = gw._interruptDelegationsForParent(PARENT_KEY)
    assert.equal(interrupted, true)
    assert.equal(String(gw._interrupted).startsWith('advisor:'), true)
    resume()
    const r = await pending
    assert.equal(r.status, 200)
    assert.equal(r.body.status, 'cancelled')
    assert.equal(gw._activeDelegations, 0)
  })

  it('rejects consult after the origin turn has ended', async () => {
    const { gw } = await makeGateway({ turnKey: 'b'.repeat(64) })
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    assert.equal(r.status, 409)
    assert.match(String(r.body.error), /原回合已结束/)
  })

  it('rejects /delegate to advisor', async () => {
    const { gw } = await makeGateway()
    const r = await http(gw, 'POST', '/api/agents/advisor/delegate', { goal: 'nope' })
    assert.equal(r.status, 403)
    assert.match(String(r.body.error), /consult_advisor/)
  })

  it('PUT advisor fails closed when catalog is unproven, without writing a model', async () => {
    const prevOpen = process.env.OC_ADVISOR_OPEN_ENGINES
    process.env.OC_ADVISOR_OPEN_ENGINES = ''
    try {
      await withAdvisorCatalog(async (calls) => {
        const { gw } = await makeGateway()
        const before = gw._advisorConfig.read()
        const listed = await http(gw, 'GET', '/api/collaboration-config', undefined)
        assert.equal(listed.status, 200, JSON.stringify(listed.body))
        assert.deepEqual(listed.body.advisorModels, [])
        assert.match(String(listed.body.advisorUnavailableReason), /尚未完成无工具证明/)
        assert.doesNotMatch(String(listed.body.advisorUnavailableReason ?? ''), /catalog unavailable/i)
        const r = await http(gw, 'PUT', '/api/collaboration-config', {
          mode: 'advisor',
          advisorModel: 'gpt-6.3-astra',
          expectedRev: 0,
          asDefault: true,
        })
        assert.equal(r.status, 400, JSON.stringify(r.body))
        assert.match(String(r.body.error), /尚未完成无工具证明/)
        assert.doesNotMatch(String(r.body.error), /catalog unavailable/i)
        assert.ok(calls.routing >= 1)
        assert.equal(gw._advisorConfig.read().rev, before.rev)
        assert.equal(gw._advisorConfig.read().defaultMode, 'solo')
        assert.equal(gw._advisorConfig.read().defaultAdvisorModel, null)
      })
    } finally {
      if (prevOpen === undefined) delete process.env.OC_ADVISOR_OPEN_ENGINES
      else process.env.OC_ADVISOR_OPEN_ENGINES = prevOpen
      _setModelCatalogClientForTests(null)
    }
  })

  it('PUT unknown advisor model does not silently swap to listed[0]', async () => {
    await withAdvisorCatalog(async (calls) => {
      const { gw } = await makeGateway()
      await gw._advisorConfig.markEngineProven('codex')
      const afterProven = gw._advisorConfig.read()
      const listed = await http(gw, 'GET', '/api/collaboration-config', undefined)
      assert.equal(listed.status, 200, JSON.stringify(listed.body))
      assert.deepEqual(
        listed.body.advisorModels.map((row: { id: string }) => row.id),
        ['gpt-6.3-astra'],
      )
      const r = await http(gw, 'PUT', '/api/collaboration-config', {
        mode: 'advisor',
        advisorModel: 'deepseek-v4-flash',
        expectedRev: afterProven.rev,
        asDefault: true,
      })
      assert.equal(r.status, 400, JSON.stringify(r.body))
      assert.match(String(r.body.error), /deepseek-v4-flash/)
      assert.match(String(r.body.error), /不在顾问允许模型白名单/)
      assert.doesNotMatch(String(r.body.error), /catalog unavailable/i)
      assert.doesNotMatch(String(r.body.error), /尚未完成无工具证明/)
      assert.ok(calls.routing >= 1)
      assert.equal(gw._advisorConfig.read().rev, afterProven.rev)
      assert.equal(gw._advisorConfig.read().defaultMode, 'solo')
      assert.equal(gw._advisorConfig.read().defaultAdvisorModel, null)
    })
  })

  it('selfhost default identity can GET collaboration-config', async () => {
    const { gw } = await makeGateway()
    gw.getUserId = () => 'default'
    const r = await http(gw, 'GET', '/api/collaboration-config', undefined)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.session.mode, 'solo')
  })

  it('GET/PUT unknown sessionId is not treated as owned', async () => {
    const { gw } = await makeGateway()
    const get = await http(gw, 'GET', '/api/collaboration-config?sessionId=missing-session', undefined)
    assert.equal(get.status, 404)
    const put = await http(gw, 'PUT', '/api/collaboration-config', {
      sessionId: 'missing-session',
      mode: 'solo',
      expectedRev: 0,
    })
    assert.equal(put.status, 404)
  })

  it('unauthenticated consult is 401, not a no-tools pass', async () => {
    const { gw } = await makeGateway()
    const r = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, {
      [CONSULT_INVOCATION_HEADER]: 'cinv-no-token',
    })
    assert.equal(r.status, 401)
  })

  it('missing invocation header without an in-flight consult does not admit', async () => {
    const { gw, billing } = await makeGateway()
    const token = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const r = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, {
      [DELEGATE_CONTEXT_HEADER]: token,
    })
    assert.equal(r.status, 409)
    assert.match(String(r.body.error), /再问一次/)
    assert.doesNotMatch(String(r.body.error), /tool_use|一期|CCB/)
    assert.equal(billing.admits.length, 0)
  })

  it('same invocation with a different question conflicts and does not admit twice', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-conflict-1' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    const second = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'a different question' },
      headers,
    )
    assert.equal(first.status, 200)
    assert.equal(second.status, 409)
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount, 1)
  })

  it('admission_unknown does not admit a second time', async () => {
    const { gw, billing } = await makeGateway()
    billing.admit = async (input: unknown) => {
      billing.admits.push(input)
      throw new Error('master down')
    }
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-unknown-1' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    const second = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.status, 503)
    assert.equal(first.body.state, 'admission_unknown')
    assert.equal(second.status, 503)
    assert.equal(second.body.reused, true)
    assert.equal(second.body.state, 'admission_unknown')
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount ?? 0, 0)
  })

  it('PUT advisor without a model does not fill gpt-6.3-astra', async () => {
    const { gw } = await makeGateway()
    const r = await http(gw, 'PUT', '/api/collaboration-config', {
      mode: 'advisor',
      expectedRev: 0,
      asDefault: true,
    })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(String(r.body.error), /advisorModel required/)
    assert.equal(gw._advisorConfig.read().defaultAdvisorModel, null)
    assert.equal(gw._advisorConfig.read().rev, 0)
  })

  it('PUT without sessionId and without asDefault does not write the user default', async () => {
    const { gw } = await makeGateway()
    const r = await http(gw, 'PUT', '/api/collaboration-config', {
      mode: 'solo',
      expectedRev: 0,
    })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(String(r.body.error), /asDefault or sessionId/)
    assert.equal(gw._advisorConfig.read().defaultMode, 'solo')
    assert.equal(gw._advisorConfig.read().rev, 0)
  })

  it('settled replay returns the original advice without a second admit', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-replay-1' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    const second = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.status, 200)
    assert.equal(first.body.advice, 'check the assertion first')
    assert.equal(second.status, 200)
    assert.equal(second.body.reused, true)
    assert.equal(second.body.advice, first.body.advice)
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.settles.length, 1)
    assert.equal(gw._spawnCount, 1)
  })

  it('real-route receipt recovers after HMAC rotation; invented signatures do not', async () => {
    const { gw, billing } = await makeGateway()
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-receipt-auth-1' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.advice, 'check the assertion first')
    const rec = gw._advisorConsults.findById(first.body.consultId)
    const originalToken = headers[DELEGATE_CONTEXT_HEADER]!
    assert.equal(rec.tokenReceipt, hashConsultTurnToken(originalToken))

    resetDelegateContextKeyForTests()
    gw.sessions.getByKey = () => undefined
    assert.equal(inspectConsultTurnToken(originalToken)?.hmacOk, false)

    const replayed = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      headers,
    )
    assert.equal(replayed.status, 200, JSON.stringify(replayed.body))
    assert.equal(replayed.body.advice, 'check the assertion first')
    assert.equal(replayed.body.reused, true)
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount, 1)

    const payloadB64 = originalToken.slice(0, originalToken.lastIndexOf('.'))
    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >
    const signatureOnly = `${payloadB64}.invented-signature`
    const sigGot = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      { ...headers, [DELEGATE_CONTEXT_HEADER]: signatureOnly },
    )
    assert.equal(sigGot.status, 401, JSON.stringify(sigGot.body))

    claims.exp = Date.now() + 3_600_000
    const expExtended = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.invented-signature`
    const expGot = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      { ...headers, [DELEGATE_CONTEXT_HEADER]: expExtended },
    )
    assert.equal(expGot.status, 401, JSON.stringify(expGot.body))

    const remint = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-receipt-auth-1' })
    assert.equal(inspectConsultTurnToken(remint[DELEGATE_CONTEXT_HEADER]!)?.hmacOk, true)
    const remintGot = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, remint)
    assert.equal(remintGot.status, 401, JSON.stringify(remintGot.body))

    gw.getUserId = () => '9'
    const otherUser = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      headers,
    )
    assert.equal(otherUser.status, 401, JSON.stringify(otherUser.body))
  })

  it('OCV5-935 P1-3: same-turn renewed v2 consult tokens carrying HMAC-signed receipt replay invocationId (200), while forged/cross-turn tokens return 401', async () => {
    const { gw, billing } = await makeGateway()
    const cfgVer = 'v1:advisor:gpt-6.3-astra'
    const initialToken = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: cfgVer,
    })
    const turnReceipt = hashConsultTurnToken(initialToken)

    // 1. Register consultation with initial v2 token
    const first = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check infinite turn receipt' },
      {
        [DELEGATE_CONTEXT_HEADER]: initialToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-v2-1',
      },
    )
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const rec = gw._advisorConsults.findById(first.body.consultId)
    assert.equal(rec.tokenReceipt, turnReceipt)

    // 2. Rotate same-turn v2 token twice (simulating >12h and >24h renewals) carrying `receipt: turnReceipt`
    for (const offsetHours of [12, 24]) {
      const rotatedToken = issueConsultTurnToken({
        agentId: 'main',
        sessionKey: PARENT_KEY,
        depth: 0,
        turnKey: TURN_KEY,
        turnIndex: 1,
        collabMode: 'advisor',
        configVersion: cfgVer,
        receipt: turnReceipt,
        now: Date.now() + offsetHours * 60_000,
      })
      assert.notEqual(hashConsultTurnToken(rotatedToken), turnReceipt)
      const replayed = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'check infinite turn receipt' },
        {
          [DELEGATE_CONTEXT_HEADER]: rotatedToken,
          [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-v2-1',
        },
      )
      assert.equal(replayed.status, 200, `offset ${offsetHours}h replay failed: ${JSON.stringify(replayed.body)}`)
      assert.equal(replayed.body.reused, true)
      assert.equal(replayed.body.advice, 'check the assertion first')
    }
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount, 1)

    // 3. Forged rotated payload with stolen `receipt` + bogus signature (`hmacOk = false`) MUST 401!
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 2,
        agentId: 'main',
        sessionKey: PARENT_KEY,
        depth: 0,
        iat: Date.now(),
        exp: Date.now() + 3_600_000,
        nonce: 'deadbeefdeadbeef',
        turnKey: TURN_KEY,
        turnIndex: 1,
        collabMode: 'advisor',
        configVersion: cfgVer,
        receipt: turnReceipt,
      }),
    ).toString('base64url')
    const forgedToken = `${forgedPayload}.forged-signature`
    assert.equal(inspectConsultTurnToken(forgedToken)?.hmacOk, false)
    const forgedRes = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check infinite turn receipt' },
      {
        [DELEGATE_CONTEXT_HEADER]: forgedToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-v2-1',
      },
    )
    assert.equal(forgedRes.status, 401, JSON.stringify(forgedRes.body))

    // 4. Signed token with wrong receipt MUST 401!
    const wrongReceiptToken = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: cfgVer,
      receipt: 'f'.repeat(64),
    })
    const wrongReceiptRes = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check infinite turn receipt' },
      {
        [DELEGATE_CONTEXT_HEADER]: wrongReceiptToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-v2-1',
      },
    )
    assert.equal(wrongReceiptRes.status, 401, JSON.stringify(wrongReceiptRes.body))

    // 5. Consultation first registered using a renewed Token_1 (`claims.receipt = hash(Token_0)`):
    //    - replays 200 with subsequent renewed Token_2 while HMAC key is live;
    //    - after Gateway key rotation/restart (`hmacOk = false`), replays 200 ONLY with exact Token_1,
    //      while Token_0 and Token_2 strictly return 401!
    const token0 = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: cfgVer,
    })
    const receipt0 = hashConsultTurnToken(token0)
    const token1 = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: cfgVer,
      receipt: receipt0,
      now: Date.now() + 13 * 3_600_000,
    })
    const token2 = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: cfgVer,
      receipt: receipt0,
      now: Date.now() + 18 * 3_600_000,
    })

    const regWithRotated = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'late consult after 13h renewal' },
      {
        [DELEGATE_CONTEXT_HEADER]: token1,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-late-reg',
      },
    )
    assert.equal(regWithRotated.status, 200, JSON.stringify(regWithRotated.body))

    const replayLiveWithToken2 = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'late consult after 13h renewal' },
      {
        [DELEGATE_CONTEXT_HEADER]: token2,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-late-reg',
      },
    )
    assert.equal(replayLiveWithToken2.status, 200, JSON.stringify(replayLiveWithToken2.body))
    assert.equal(replayLiveWithToken2.body.reused, true)

    // Rotate Gateway HMAC key (`hmacOk = false` post-restart):
    resetDelegateContextKeyForTests()
    gw.sessions.getByKey = () => undefined
    assert.equal(inspectConsultTurnToken(token1, Date.now() + 13 * 3_600_000)?.hmacOk, false)

    const replayAfterRestartExact = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'late consult after 13h renewal' },
      {
        [DELEGATE_CONTEXT_HEADER]: token1,
        [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-late-reg',
      },
    )
    assert.equal(replayAfterRestartExact.status, 200, JSON.stringify(replayAfterRestartExact.body))
    assert.equal(replayAfterRestartExact.body.reused, true)

    for (const nonRegisteringToken of [token0, token2]) {
      const deniedAfterRestart = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'late consult after 13h renewal' },
        {
          [DELEGATE_CONTEXT_HEADER]: nonRegisteringToken,
          [CONSULT_INVOCATION_HEADER]: 'cinv-rolling-late-reg',
        },
      )
      assert.equal(deniedAfterRestart.status, 401, JSON.stringify(deniedAfterRestart.body))
    }
  })

  it('in-flight replay waits for the original advice', async () => {
    const { gw, billing } = await makeGateway({ hangSubmit: true })
    gw._advisorConsultWaitMs = 2_000
    let resume!: () => void
    gw.sessions.submit = async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
    ) => {
      gw._lastSubmitRequestId = REQUEST_ID
      await new Promise<void>((resolve) => {
        resume = resolve
      })
      onEvent({
        kind: 'codex_billing',
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        status: 'success',
        durationMs: 12,
        usage: { input_tokens: 8, output_tokens: 3 },
        delegateAgentId: 'advisor',
        parentSessionId: 'wsess-advisor-route',
      })
      onEvent({ kind: 'block', block: { kind: 'text', text: 'waited advice' } })
    }
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-wait-1' })
    const firstP = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    await waitForConsultPoint('first submit', () => typeof resume === 'function')
    const wait = gw._delegateJobs.wait.bind(gw._delegateJobs)
    let waiting = false
    gw._delegateJobs.wait = (...args: unknown[]) => {
      waiting = true
      return wait(...args)
    }
    const secondP = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    await waitForConsultPoint('replay waiting on existing job', () => waiting)
    resume()
    const [first, second] = await Promise.all([firstP, secondP])
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(second.body.reused, true)
    assert.equal(second.body.advice, 'waited advice')
    assert.equal(billing.admits.length, 1)
    assert.equal(gw._spawnCount, 1)
  })

  it('queued consult aborted by parent Stop does not spawn', async () => {
    const { gw, billing } = await makeGateway()
    gw._activeDelegations = 99
    gw._delegateQueuePollMs = 10
    const pending = http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-queue-stop' }),
    )
    await waitForConsultPoint('queue', () => gw._delegateQueueWaiters?.size === 1)
    assert.equal(gw._spawnCount ?? 0, 0)
    const interrupted = gw._interruptDelegationsForParent(PARENT_KEY)
    assert.equal(interrupted, true)
    const r = await pending
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'cancelled')
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.abandons.length, 1)
    assert.equal(billing.settles.length, 0)
  })

  it('Stop after usage settles the original owner and does not abandon', async () => {
    const { gw, billing } = await makeGateway({ hangSubmit: true })
    let resume!: () => void
    gw.sessions.submit = async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
    ) => {
      onEvent({
        kind: 'codex_billing',
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        status: 'success',
        durationMs: 9,
        usage: { input_tokens: 4, output_tokens: 2 },
        delegateAgentId: 'advisor',
        parentSessionId: 'wsess-advisor-route',
      })
      await new Promise<void>((resolve) => {
        resume = resolve
      })
      const err = Object.assign(new Error('stopped'), { errorCode: 'USER_CANCELLED' })
      onEvent({ kind: 'error', error: err.message, errorCode: 'USER_CANCELLED' })
      throw err
    }
    const pending = http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    await waitForConsultPoint('usage before submit return', () => typeof resume === 'function')
    gw._interruptDelegationsForParent(PARENT_KEY)
    resume()
    const r = await pending
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'cancelled')
    assert.equal(billing.settles.length, 1)
    assert.equal(billing.abandons.length, 0)
  })

  it('source-agent miss after admit abandons and does not spawn', async () => {
    const { gw, billing } = await makeGateway()
    gw._getAgentsConfig = async () => ({ default: 'main', agents: [] })
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'failed')
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.abandons.length, 1)
    assert.equal(gw._spawnCount ?? 0, 0)
  })

  it('codex parent with a stable invocation consults without switching the main model', async () => {
    const { gw, billing } = await makeGateway()
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent.providerTag = 'codex'
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.advice, 'check the assertion first')
    assert.equal(billing.admits.length, 1)
    assert.equal(parent.providerTag, 'codex')
  })

  it('grok parent without an invocation header binds the single in-flight consult tool', async () => {
    const { gw, billing } = await makeGateway()
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent.providerTag = 'grok'
    parent.runner = {
      getPartialSnapshot: () => ({
        completedTools: [
          {
            toolName: 'mcp__openclaude-memory__consult_advisor',
            toolUseId: 'call_grok_consult_1',
            completed: false,
          },
        ],
      }),
    }
    const headers = consultHeaders()
    delete headers[CONSULT_INVOCATION_HEADER]
    const r = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.advice, 'check the assertion first')
    assert.equal(billing.admits.length, 1)
    const again = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(again.body.reused, true)
    assert.equal(billing.admits.length, 1)
  })
})

describe('M4c recovery contracts', () => {
  it('config load failure after admit releases billing ownership', async () => {
    const { gw, billing } = await makeGateway()
    gw._getAgentsConfig = async () => {
      throw new Error('injected config read failure')
    }
    let actual: unknown
    try {
      actual = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, consultHeaders())
    } catch (e) {
      actual = String(e)
    }
    try {
      assert.equal(billing.admits.length, 1)
      assert.equal(billing.abandons.length, 1, 'accepted request must be abandoned when no child spawned')
      assert.equal(gw._spawnCount ?? 0, 0)
      if (typeof actual === 'object' && actual && 'body' in actual) {
        assert.equal((actual as { body: { status?: string } }).body.status, 'failed')
      }
    } finally {
      gw._advisorConsults.close()
    }
  })

  it('persist failure after settled usage must never abandon that usage', async () => {
    const { gw, billing } = await makeGateway()
    const orig = gw._advisorConsults.update.bind(gw._advisorConsults)
    let injected = false
    gw._advisorConsults.update = (id: string, patch: { state?: string }) => {
      if (patch.state === 'settled' && !injected) {
        injected = true
        throw new Error('injected local write failure')
      }
      return orig(id, patch)
    }
    const actual = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders(),
    )
    try {
      assert.equal(billing.settles.length, 1)
      assert.equal(billing.abandons.length, 0, 'usage observed/settled must not go through abandon')
      assert.equal(actual.body.advice, 'check the assertion first')
      assert.notEqual(actual.body.status, 'failed')
    } finally {
      gw._advisorConsults.close()
    }
  })

  it('replay past one wait budget is pending not success running JSON, then same invocation recovers advice', async () => {
    const { gw, billing } = await makeGateway()
    gw._advisorConsultWaitMs = 60
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((r) => {
      entered = r
    })
    const gate = new Promise<void>((r) => {
      release = r
    })
    const orig = gw.sessions.submit
    gw.sessions.submit = async (...args: unknown[]) => {
      entered()
      await gate
      return orig(...args)
    }
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-over-wait' })
    const first = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    await started
    const pending = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(pending.status, 202, JSON.stringify(pending.body))
    assert.equal(pending.body.status, 'pending')
    assert.equal(pending.body.reused, true)
    assert.equal(pending.body.advice, undefined)
    assert.equal(pending.body.recoverable, true)
    release()
    const firstResult = await first
    const after = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    try {
      assert.equal(firstResult.body.advice, 'check the assertion first')
      assert.equal(after.body.advice, 'check the assertion first')
      assert.equal(after.body.reused, true)
      assert.equal(billing.admits.length, 1)
    } finally {
      gw._advisorConsults.close()
    }
  })

  it('GET/PUT let every main engine select advisor and still close an unknown engine', async () => {
    await withAdvisorCatalog(async () => {
      const { gw } = await makeGateway()
      const parent = gw.sessions.getByKey(PARENT_KEY)
      parent.providerTag = 'grok'
      const get = await http(gw, 'GET', '/api/collaboration-config?sessionId=wsess-advisor-route', undefined)
      assert.equal(get.status, 200, JSON.stringify(get.body))
      assert.equal(get.body.advisorConsultAllowed, true)
      assert.equal(get.body.parentEngine, 'grok')
      assert.deepEqual(get.body.advisorConsultParents, ['ccb', 'codex', 'grok', 'cursor', 'antigravity'])
      assert.doesNotMatch(String(get.body.advisorConsultParentReason), /一期|CCB|tool_use/)
      parent.providerTag = 'antigravity'
      const getAgy = await http(gw, 'GET', '/api/collaboration-config?sessionId=wsess-advisor-route', undefined)
      assert.equal(getAgy.status, 200, JSON.stringify(getAgy.body))
      assert.equal(getAgy.body.advisorConsultAllowed, true)
      assert.equal(getAgy.body.parentEngine, 'antigravity')
      parent.providerTag = 'grok'
      const put = await http(gw, 'PUT', '/api/collaboration-config', {
        sessionId: 'wsess-advisor-route',
        mode: 'advisor',
        advisorModel: 'gpt-6.3-astra',
        expectedRev: 0,
      })
      assert.equal(put.status, 200, JSON.stringify(put.body))
      assert.equal(put.body.session.mode, 'advisor')
      parent.providerTag = 'custom-engine'
      const denied = await http(gw, 'PUT', '/api/collaboration-config', {
        sessionId: 'wsess-advisor-route',
        mode: 'advisor',
        advisorModel: 'gpt-6.3-astra',
        expectedRev: put.body.rev,
      })
      assert.equal(denied.status, 409, JSON.stringify(denied.body))
      assert.match(String(denied.body.error), /不能开顾问/)
      assert.doesNotMatch(String(denied.body.error), /一期|tool_use|consult/)
    })
  })

  it('unknown explicit session parent engine fail-closes advisor PUT', async () => {
    const { gw } = await makeGateway()
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent.providerTag = ''
    const put = await http(gw, 'PUT', '/api/collaboration-config', {
      sessionId: 'wsess-advisor-route',
      mode: 'advisor',
      advisorModel: 'gpt-6.3-astra',
      expectedRev: 0,
    })
    assert.equal(put.status, 409, JSON.stringify(put.body))
    assert.match(String(put.body.error), /不能开顾问/)
    assert.doesNotMatch(String(put.body.error), /fail closed|一期|tool_use/)
  })

  it('SessionManager.interrupt drives consult cancelled without test-side resume', async () => {
    const { gw, billing } = await makeGateway()
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
    } as never)
    const waiters: Array<(err: Error) => void> = []
    const runner = {
      interrupt(): boolean {
        const err = Object.assign(new Error('stopped'), { errorCode: 'USER_CANCELLED' })
        for (const wait of waiters.splice(0)) wait(err)
        return true
      },
      shutdown: async () => {},
      off: () => {},
      on: () => {},
    }
    const origGetOrCreate = gw.sessions.getOrCreate
    const origGetByKey = gw.sessions.getByKey
    gw.sessions.getByKey = (key: string) => origGetByKey(key) ?? sm.getByKey(key)
    gw.sessions.getOrCreate = async (opts: { sessionKey: string }) => {
      const session = await origGetOrCreate()
      session.sessionKey = opts.sessionKey
      session.runner = runner
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(opts.sessionKey, session)
      return session
    }
    gw.sessions.interrupt = (key: string) => sm.interrupt(key)
    gw.sessions.submit = async (_session: unknown, _payload: string, onEvent: (e: unknown) => void) => {
      gw._submitCount = (gw._submitCount ?? 0) + 1
      await new Promise<void>((_resolve, reject) => {
        waiters.push((err) => {
          onEvent({ kind: 'error', error: err.message, errorCode: (err as { errorCode?: string }).errorCode })
          reject(err)
        })
      })
    }
    const pending = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, consultHeaders())
    await waitForConsultPoint('interrupt handler', () => waiters.length === 1)
    assert.equal(gw._interruptDelegationsForParent(PARENT_KEY), true)
    const r = await pending
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'cancelled')
    assert.equal(billing.abandons.length, 1)
    assert.equal(gw._submitCount, 1)
  })

  it('Stop during getOrCreate does not later submit', async () => {
    const { gw, billing } = await makeGateway()
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((r) => {
      entered = r
    })
    gw.sessions.getOrCreate = async () => {
      entered()
      await new Promise<void>((r) => {
        release = r
      })
      gw._spawnCount = (gw._spawnCount ?? 0) + 1
      return {
        agentId: 'advisor',
        currentTurnStatus: null,
        runner: { interrupt: () => {}, shutdown: () => {}, off: () => {}, on: () => {} },
      }
    }
    const pending = http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-create-stop' }),
    )
    await started
    gw._interruptDelegationsForParent(PARENT_KEY)
    release()
    const r = await pending
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.status, 'cancelled')
    assert.equal(gw._submitCount ?? 0, 0)
    assert.equal(billing.settles.length, 0)
    assert.equal(billing.abandons.length, 1)
  })

  it('queued Stop still yields 0 spawn after capacity is released', async () => {
    const { gw, billing } = await makeGateway()
    gw._activeDelegations = 99
    gw._delegateQueuePollMs = 10
    const pending = http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-queue-stop-2' }),
    )
    await waitForConsultPoint('queue', () => gw._delegateQueueWaiters?.size === 1)
    gw._interruptDelegationsForParent(PARENT_KEY)
    gw._activeDelegations = 0
    const r = await pending
    assert.equal(r.body.status, 'cancelled')
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(gw._submitCount ?? 0, 0)
    assert.equal(billing.settles.length, 0)
  })

  it('new store on the same sqlite file rereads settled advice', async () => {
    const { gw, dir } = await makeGateway()
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-newproc' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.body.status, 'settled')
    const dbPath = join(dir, 'advisor-consults.db')
    gw._advisorConsults.close()
    const fresh = new (await import('../advisorConsultStore.js')).AdvisorConsultStore(dbPath)
    try {
      const rec = fresh.findById(first.body.consultId)
      assert.equal(rec?.state, 'settled')
      assert.equal(rec?.advice, 'check the assertion first')
    } finally {
      fresh.close()
    }
  })

  it('admitted orphan with missing job is failed, not running or fake settled', async () => {
    const { gw } = await makeGateway()
    gw._advisorConsultWaitMs = 40
    const inserted = gw._advisorConsults.insertNew({
      consultId: 'advc-orphan-1',
      invocationId: 'cinv-orphan-1',
      userId: '3',
      sessionKey: PARENT_KEY,
      clientSessionId: 'wsess-advisor-route',
      originTurnKey: TURN_KEY,
      originTurnIndex: 1,
      configVersion: 'v1:advisor:gpt-6.3-astra',
      evidenceVersion: 'e'.repeat(64),
      advisorModel: 'gpt-6.3-astra',
      question: 'why red?',
      concern: '',
      snapshotJson: '{}',
      jobId: 'dlgjob-missing',
      billingRequestId: REQUEST_ID,
      state: 'admitted',
    })
    assert.equal(inserted.reused, false)
    const presented = await gw._presentExistingConsult({
      record: inserted.record,
      question: 'why red?',
      concern: '',
    })
    assert.equal(presented.status, 200)
    assert.equal(presented.body.status, 'failed')
    assert.notEqual(presented.body.status, 'settled')
    assert.equal(gw._advisorConsults.findById('advc-orphan-1').state, 'failed')
  })

  it('job failed is not mapped to settled', async () => {
    const { gw } = await makeGateway()
    gw._advisorConsultWaitMs = 80
    const created = gw._delegateJobs.create('advisor', {
      sessionKey: 'advisor:x',
      parentSessionKey: PARENT_KEY,
      kind: 'advisor',
      callback: 'stdout-wait',
      idempotencyKey: 'advc-jobfail',
    })
    assert.equal('jobId' in created, true)
    const jobId = (created as { jobId: string }).jobId
    const snap = gw._delegateJobs.snapshotOf(jobId)
    const failed = gw._delegateJobs.fail(jobId, {
      failureClass: 'child_error',
      detail: 'child died',
      httpStatus: 500,
      body: { ok: false, error: 'child died' },
      claimToken: snap?.claimToken,
      fencingEpoch: snap?.fencingEpoch,
    })
    assert.equal(failed, true)
    const view = gw._delegateJobs.get(jobId)
    assert.ok(view.status === 'failed' || (view.status === 'done' && view.httpStatus >= 400))
    const inserted = gw._advisorConsults.insertNew({
      consultId: 'advc-jobfail',
      invocationId: 'cinv-jobfail',
      userId: '3',
      sessionKey: PARENT_KEY,
      clientSessionId: 'wsess-advisor-route',
      originTurnKey: TURN_KEY,
      originTurnIndex: 1,
      configVersion: 'v1:advisor:gpt-6.3-astra',
      evidenceVersion: 'f'.repeat(64),
      advisorModel: 'gpt-6.3-astra',
      question: 'why red?',
      concern: '',
      snapshotJson: '{}',
      jobId,
      billingRequestId: REQUEST_ID,
      state: 'spawned',
    })
    const presented = await gw._presentExistingConsult({
      record: inserted.record,
      question: 'why red?',
      concern: '',
    })
    assert.equal(presented.body.status, 'failed')
    assert.notEqual(presented.body.status, 'settled')
  })

  it('settle_pending replay returns original advice and does not admit again', async () => {
    const { gw, billing } = await makeGateway({ settleError: new Error('master 503') })
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-settle-pending-replay' })
    const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(first.body.status, 'settle_pending')
    const second = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    assert.equal(second.body.reused, true)
    assert.equal(second.body.status, 'settle_pending')
    assert.equal(second.body.advice, 'check the assertion first')
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.settles.length, 1)
    assert.equal(billing.abandons.length, 0)
  })

  it('GET allowed follows current model catalog, not a stale live providerTag', async () => {
    const { gw } = await makeGateway()
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent.providerTag = 'codex'
    parent.model = 'glm-5.2'
    gw._catalogEngineForModel = async (modelId: string) => (modelId === 'glm-5.2' ? 'ccb' : undefined)
    const get = await http(gw, 'GET', '/api/collaboration-config?sessionId=wsess-advisor-route', undefined)
    assert.equal(get.status, 200, JSON.stringify(get.body))
    assert.equal(get.body.parentEngine, 'ccb')
    assert.equal(get.body.advisorConsultAllowed, true)
  })

  it('Stop then new turn: late old advice is not delivered; usage stays on original requestId', async () => {
    const { gw, billing } = await makeGateway()
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
    } as never)
    const waiters: Array<(err: Error) => void> = []
    let lateAdvice: ((text: string) => void) | undefined
    const runner = {
      interrupt(): boolean {
        const err = Object.assign(new Error('stopped'), { errorCode: 'USER_CANCELLED' })
        for (const wait of waiters.splice(0)) wait(err)
        return true
      },
      shutdown: async () => {},
      off: () => {},
      on: () => {},
    }
    const origGetOrCreate = gw.sessions.getOrCreate
    const origGetByKey = gw.sessions.getByKey
    gw.sessions.getByKey = (key: string) => origGetByKey(key) ?? sm.getByKey(key)
    gw.sessions.getOrCreate = async (opts: { sessionKey: string }) => {
      const session = await origGetOrCreate()
      session.sessionKey = opts.sessionKey
      session.runner = runner
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(opts.sessionKey, session)
      return session
    }
    gw.sessions.interrupt = (key: string) => sm.interrupt(key)
    let firstOnEvent: ((e: unknown) => void) | undefined
    gw.sessions.submit = async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
      _effort?: string | null,
      _model?: string,
      requestId?: string,
    ) => {
      gw._submitCount = (gw._submitCount ?? 0) + 1
      if (!firstOnEvent) {
        firstOnEvent = onEvent
        onEvent({
          kind: 'codex_billing',
          requestId,
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          status: 'success',
          durationMs: 9,
          usage: { input_tokens: 4, output_tokens: 2 },
          delegateAgentId: 'advisor',
          parentSessionId: 'wsess-advisor-route',
        })
        await new Promise<void>((_resolve, reject) => {
          lateAdvice = (text: string) => onEvent({ kind: 'block', block: { kind: 'text', text } })
          waiters.push((err) => {
            onEvent({ kind: 'error', error: err.message, errorCode: (err as { errorCode?: string }).errorCode })
            reject(err)
          })
        })
        return
      }
      onEvent({
        kind: 'codex_billing',
        requestId,
        engineSessionId: `oceng-${'c'.repeat(48)}`,
        status: 'success',
        durationMs: 4,
        usage: { input_tokens: 1, output_tokens: 1 },
        delegateAgentId: 'advisor',
        parentSessionId: 'wsess-advisor-route',
      })
      onEvent({ kind: 'block', block: { kind: 'text', text: 'second turn advice' } })
    }
    const firstHeaders = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-old-turn' })
    const pending = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, firstHeaders)
    await waitForConsultPoint('old turn pending', () => typeof lateAdvice === 'function' && waiters.length === 1)
    gw._interruptDelegationsForParent(PARENT_KEY)
    const first = await pending
    assert.equal(first.body.status, 'cancelled')
    assert.equal(billing.settles.length, 1)
    assert.equal((billing.settles[0] as { requestId: string }).requestId, REQUEST_ID)
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent._currentTurnKey = 'c'.repeat(64)
    const secondHeaders = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-new-turn' }, 'c'.repeat(64))
    const secondP = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'new turn?' }, secondHeaders)
    lateAdvice?.('old advice must not land')
    const second = await secondP
    assert.equal(second.body.advice, 'second turn advice')
    assert.notEqual(second.body.advice, 'old advice must not land')
    assert.equal(billing.settles.length, 2)
    assert.equal((billing.settles[0] as { requestId: string }).requestId, REQUEST_ID)
  })

  it('new process route replay returns settled advice without a second admit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-proc-'))
    const dbPath = join(dir, 'advisor-consults.db')
    const childPath = fileURLToPath(new URL('./advisorConsultRouteChild.ts', import.meta.url))
    const run = (mode: string, extra: Record<string, string> = {}) =>
      new Promise<any>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', childPath], {
          env: {
            ...process.env,
            OC_ADVISOR_CHILD_MODE: mode,
            OC_ADVISOR_DB: dbPath,
            OC_ADVISOR_INVOCATION: 'cinv-proc-replay',
            OC_ADVISOR_TOKEN_FILE: join(dir, 'consult.token'),
            ...extra,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (c) => {
          out += String(c)
        })
        child.stderr.on('data', (c) => {
          err += String(c)
        })
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(err || out || `exit ${code}`))
          else {
            const line = out
              .trim()
              .split('\n')
              .filter((row) => row.startsWith('{'))
              .pop()
            resolve(JSON.parse(line || '{}'))
          }
        })
      })
    const first = await run('consult')
    assert.equal(first.body.status, 'settled')
    assert.equal(first.body.advice, 'check the assertion first')
    assert.equal(first.admit, 1)
    const replay = await run('replay')
    assert.equal(replay.body.advice, 'check the assertion first')
    assert.equal(replay.body.reused, true)
    assert.equal(replay.admit, 0)
    assert.equal(replay.spawn, 0)
  })

  it('two process insertNew of same invocation different questions conflict at the route', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-conflict-'))
    const dbPath = join(dir, 'advisor-consults.db')
    const barrier = join(dir, 'go')
    new AdvisorConsultStore(dbPath).close()
    const childPath = fileURLToPath(new URL('./advisorConsultStoreChild.ts', import.meta.url))
    const base = {
      userId: '3',
      sessionKey: PARENT_KEY,
      clientSessionId: 'wsess-advisor-route',
      originTurnKey: TURN_KEY,
      originTurnIndex: 1,
      configVersion: 'v1:advisor:gpt-6.3-astra',
      evidenceVersion: 'e'.repeat(64),
      advisorModel: 'gpt-6.3-astra',
      concern: '',
      snapshotJson: '{}',
      jobId: null,
      billingRequestId: null,
      state: 'accepted',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const run = (record: Record<string, unknown>) => {
      let released!: () => void
      const sawReady = new Promise<void>((r) => {
        released = r
      })
      const result = new Promise<any>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', childPath], {
          env: {
            ...process.env,
            OC_ADVISOR_DB: dbPath,
            OC_ADVISOR_RECORD: JSON.stringify(record),
            OC_ADVISOR_BARRIER: barrier,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (c) => {
          out += String(c)
          if (out.includes('ready')) released()
        })
        child.stderr.on('data', (c) => {
          err += String(c)
        })
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(err || out || `exit ${code}`))
          else {
            const line = out
              .trim()
              .split('\n')
              .filter((row) => row.startsWith('{'))
              .pop()
            resolve(JSON.parse(line || '{}'))
          }
        })
      })
      return { sawReady, result }
    }
    const a = run({ ...base, consultId: 'advc-a', invocationId: 'cinv-conflict-proc', question: 'why red?' })
    const b = run({
      ...base,
      consultId: 'advc-b',
      invocationId: 'cinv-conflict-proc',
      question: 'a different question',
    })
    await Promise.all([a.sawReady, b.sawReady])
    writeFileSync(barrier, 'go')
    const [one, two] = await Promise.all([a.result, b.result])
    assert.equal(one.consultId, two.consultId)
    assert.deepEqual([one.reused, two.reused].sort(), [false, true])
    const { gw, billing } = await makeGateway()
    gw._advisorConsults.close()
    gw._advisorConsults = new AdvisorConsultStore(dbPath)
    // Both writers have exited. No job can settle the accepted row. Exercise
    // the real wait and stale-record recovery without a full production wait.
    gw._advisorConsultWaitMs = 60
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-conflict-proc' })
    const winnerQuestion = one.reused ? two.question : one.question
    const loserQuestion = winnerQuestion === 'why red?' ? 'a different question' : 'why red?'
    const ok = await http(gw, 'POST', '/api/agents/advisor/consult', { question: winnerQuestion }, headers)
    const conflict = await http(gw, 'POST', '/api/agents/advisor/consult', { question: loserQuestion }, headers)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.consultId, one.consultId)
    assert.equal(ok.body.reused, true)
    assert.equal(ok.body.status, 'failed')
    assert.equal(gw._advisorConsults.findById(one.consultId).state, 'failed')
    assert.equal(conflict.status, 409)
    assert.equal(billing.admits.length, 0)
    assert.equal(gw._spawnCount ?? 0, 0)
    gw._advisorConsults.close()
  })

  it('new process retryPending 2xx projects settle_pending to settled with original advice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-retry-'))
    const dbPath = join(dir, 'advisor-consults.db')
    const queuePath = join(dir, 'billing-queue.json')
    const childPath = fileURLToPath(new URL('./advisorConsultRouteChild.ts', import.meta.url))
    const run = (mode: string, extra: Record<string, string> = {}) =>
      new Promise<any>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', childPath], {
          env: {
            ...process.env,
            OC_ADVISOR_CHILD_MODE: mode,
            OC_ADVISOR_DB: dbPath,
            OC_ADVISOR_QUEUE: queuePath,
            OC_ADVISOR_INVOCATION: 'cinv-retry-settle',
            OC_ADVISOR_TOKEN_FILE: join(dir, 'consult.token'),
            ...extra,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (c) => {
          out += String(c)
        })
        child.stderr.on('data', (c) => {
          err += String(c)
        })
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(err || out || `exit ${code}`))
          else {
            const line = out
              .trim()
              .split('\n')
              .filter((row) => row.startsWith('{'))
              .pop()
            resolve(JSON.parse(line || '{}'))
          }
        })
      })
    const first = await run('settle-pending')
    assert.equal(first.body.status, 'settle_pending')
    assert.equal(first.body.advice, 'check the assertion first')
    const second = await run('retry-settle', { OC_ADVISOR_SETTLE_POSTS: '1' })
    assert.equal(second.consultState, 'settled')
    assert.equal(second.advice, 'check the assertion first')
    assert.equal(second.body.advice, 'check the assertion first')
    assert.equal(second.spawn, 0)
    assert.equal(second.settlePosts, 2)
  })
})

describe('OCV5-210 R1 E2/W1', () => {
  it('Stop during history: 0 admit/spawn and no next-turn model/task in snapshot', async () => {
    const { gw, billing } = await makeGateway()
    let release!: (value: { records: unknown[] }) => void
    gw._loadConsultHistoryTape = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-e2-hist' })
    const pending = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    await waitForConsultPoint('history load', () => typeof release === 'function')
    gw._interruptDelegationsForParent(PARENT_KEY)
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent._currentTurnKey = 'b'.repeat(64)
    parent._currentTurnUserText = 'task-B'
    parent._advisorTurn = { advisorModel: 'other-model', configVersion: 'v1:advisor:other-model' }
    release({ records: [] })
    const got = await pending
    assert.equal(got.status, 409, JSON.stringify(got.body))
    assert.equal(billing.admits.length, 0)
    assert.equal(gw._spawnCount ?? 0, 0)
    const rec = gw._advisorConsults.findByInvocation({
      userId: '3',
      originTurnKey: TURN_KEY,
      invocationId: 'cinv-e2-hist',
    })
    assert.equal(rec, undefined)
  })

  it('Stop during admit: 0 spawn and original owner abandon', async () => {
    const { gw, billing } = await makeGateway()
    let release!: (value: DelegateEngineBillingAdmission) => void
    billing.admit = async (input: unknown) => {
      billing.admits.push(input)
      return await new Promise((resolve) => {
        release = resolve
      })
    }
    const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-e2-admit' })
    const pending = http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
    await waitForConsultPoint('admission', () => typeof release === 'function')
    gw._interruptDelegationsForParent(PARENT_KEY)
    release({ requestId: REQUEST_ID, engineSessionId: `oceng-${'b'.repeat(48)}` })
    const got = await pending
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.abandons.length, 1)
    assert.equal(billing.abandons[0], REQUEST_ID)
    assert.ok(got.status === 409 || got.status === 503, JSON.stringify(got.body))
    const rec = gw._advisorConsults.findByInvocation({
      userId: '3',
      originTurnKey: TURN_KEY,
      invocationId: 'cinv-e2-admit',
    })
    assert.ok(rec)
    assert.ok(rec.state === 'cancelled' || rec.state === 'admission_unknown', rec.state)
  })

  it('warm live old model does not override saved CCB selection', async () => {
    const { gw } = await makeGateway()
    const parent = gw.sessions.getByKey(PARENT_KEY)
    parent.providerTag = 'codex'
    parent.model = 'old-codex'
    gw._loadClientSession = async () => ({ agentId: 'main', modelId: 'glm-5.2' })
    gw._catalogEngineForModel = async (modelId: string) =>
      modelId === 'glm-5.2' ? 'ccb' : modelId === 'old-codex' ? 'codex' : undefined
    const get = await http(gw, 'GET', '/api/collaboration-config?sessionId=wsess-advisor-route', undefined)
    assert.equal(get.status, 200, JSON.stringify(get.body))
    assert.equal(get.body.parentEngine, 'ccb')
    assert.equal(get.body.advisorConsultAllowed, true)
  })
})

describe('OCV5-210 M7 settlement authority', () => {
  it('failed settle plus one pending-state write failure must not become settled', async () => {
    const { gw, dir } = await makeGateway()
    let posts = 0
    let faults = 0
    const queuePath = join(dir, 'billing.json')
    const client = createDelegateEngineBillingClient({
      startupRecovery: false,
      queuePath,
      retryMs: 60_000,
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:9',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-fixture',
      },
      fetcher: (async () => {
        posts += 1
        return {
          statusCode: 500,
          body: (async function* () {
            yield Buffer.from('{"error":{"code":"MASTER_DOWN"}}')
          })(),
        }
      }) as never,
    })
    gw._delegateEngineBilling.settle = client.settle.bind(client)
    const update = gw._advisorConsults.update.bind(gw._advisorConsults)
    gw._advisorConsults.update = ((id: string, patch: { state?: string }) => {
      if (patch.state === 'settle_pending' && faults === 0) {
        faults += 1
        throw new Error('SQLITE_BUSY')
      }
      return update(id, patch as Parameters<typeof update>[1])
    }) as typeof update
    try {
      const response = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-e3-no-2xx' }),
      )
      const row = gw._advisorConsults.findById(response.body.consultId)
      const queue = JSON.parse(await readFile(queuePath, 'utf8')) as {
        pending: unknown[]
        settledReceipts?: unknown[]
      }
      assert.equal(posts, 1)
      assert.equal(faults, 1)
      assert.equal(queue.pending.length, 1)
      assert.equal(queue.settledReceipts?.length ?? 0, 0)
      assert.notEqual(row.state, 'settled')
      assert.notEqual(response.body.status, 'settled')
    } finally {
      gw._advisorConsults.close()
    }
  })

  it('config read failure releases early registration; same invocation is not stuck pending', async () => {
    const { gw, dir, billing } = await makeGateway()
    const good = gw._advisorConfig.read()
    const sameHeaders = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-w5-cleanup' })
    writeFileSync(join(dir, 'collaboration-config.json'), '{broken')
    const first = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      sameHeaders,
    )
    assert.ok(first.status >= 500, JSON.stringify(first.body))
    writeFileSync(join(dir, 'collaboration-config.json'), JSON.stringify(good))
    gw._advisorConsultWaitMs = 10
    const replay = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      sameHeaders,
    )
    assert.equal(billing.admits.length, 0)
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(gw._advisorConsultAborts?.size ?? 0, 0)
    assert.equal(gw._activeDelegationsByParent.get(PARENT_KEY)?.size ?? 0, 0)
    assert.notEqual(replay.status, 202)
    const rec = gw._advisorConsults.findByInvocation({
      userId: '3',
      originTurnKey: TURN_KEY,
      invocationId: 'cinv-w5-cleanup',
    })
    assert.ok(rec)
    assert.equal(rec.state, 'failed')
    assert.equal(rec.billingRequestId, null)
    gw._advisorConsults.close()
  })
})

describe('OCV5-210 M15 advisor master route', () => {
  it('a3c-shaped admit without route abandons once and never spawns', async () => {
    const { gw, billing } = await makeGateway()
    billing.admit = async (input: unknown) => {
      billing.admits.push(input)
      return { requestId: REQUEST_ID, engineSessionId: `oceng-${'b'.repeat(48)}` }
    }
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-m15-missing' }),
    )
    assert.equal(r.status, 503, JSON.stringify(r.body))
    assert.equal(r.body.state, 'failed')
    assert.equal(r.body.requestId, REQUEST_ID)
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
    assert.equal(billing.settles.length, 0)
    assert.equal(gw._advisorConsults.findById(r.body.consultId).state, 'failed')
  })

  it('unknown kind and forged baseUrl reject without spawn', async () => {
    for (const route of [
      { kind: 'official_oauth', extra: 1 },
      { kind: 'api_relay', token: 'a'.repeat(64), modelProvider: 'api111', baseUrl: 'http://evil.example/x' },
      { kind: 'mystery' },
      { kind: 'unavailable', reason: 'no group' },
    ]) {
      const { gw, billing } = await makeGateway()
      billing.admit = async (input: unknown) => {
        billing.admits.push(input)
        return { requestId: REQUEST_ID, engineSessionId: `oceng-${'b'.repeat(48)}`, route }
      }
      const r = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: `cinv-m15-bad-${route.kind}` }),
      )
      assert.equal(r.status, 503, JSON.stringify({ route, body: r.body }))
      assert.equal(gw._spawnCount ?? 0, 0, JSON.stringify(route))
      assert.deepEqual(billing.abandons, [REQUEST_ID])
    }
  })

  it('master official_oauth becomes this gateway port loopback on submit', async () => {
    const { gw, billing } = await makeGateway()
    gw.deps.config.gateway.port = 19101
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-m15-official' }),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(gw._spawnCount, 1)
    assert.equal(billing.abandons.length, 0)
    const route = gw._lastCodexRoute as { baseUrl?: string; modelProvider?: string }
    assert.equal(route.modelProvider, 'oc_chatgpt_official')
    assert.equal(
      route.baseUrl,
      'http://127.0.0.1:19101/internal/v3/codex-relay/backend-api/codex',
    )
  })

  it('official group mismatch does not spawn and abandons the original requestId once', async () => {
    const { gw, billing } = await makeGateway()
    billing.admit = async (input: unknown) => {
      billing.admits.push(input)
      return {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        route: { kind: 'unavailable', reason: 'bound_account_group_mismatch' },
      }
    }
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-m16-mismatch' }),
    )
    assert.equal(r.status, 503, JSON.stringify(r.body))
    assert.equal(r.body.state, 'failed')
    assert.equal(r.body.requestId, REQUEST_ID)
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(billing.admits.length, 1)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
    assert.equal(billing.settles.length, 0)
  })

  it('master api_relay token is rebound to this gateway port', async () => {
    const token = 'ab'.repeat(32)
    const { gw, billing } = await makeGateway()
    gw.deps.config.gateway.port = 19107
    billing.admit = async (input: unknown) => {
      billing.admits.push(input)
      return {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        route: { kind: 'api_relay', token, modelProvider: 'api111', preferredAuthMethod: 'apikey' },
      }
    }
    const r = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-m15-relay' }),
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const route = gw._lastCodexRoute as { baseUrl?: string; modelProvider?: string }
    assert.equal(route.modelProvider, 'api111')
    assert.equal(
      route.baseUrl,
      `http://127.0.0.1:19107/internal/v3/codex-relay/route/${token}`,
    )
  })

  it('non-main top-level expert can invoke consult_advisor; hidden system roles and nested delegates are 409 rejected', async () => {
    const { gw } = await makeGateway()
    const expertSessionKey = 'agent:coding-assistant:webchat:dm:wsess-expert-advisor'
    const expertParent = {
      agentId: 'coding-assistant',
      _collabModeTurn: 'advisor',
      _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
      _currentTurnKey: TURN_KEY,
      _currentTurnUserText: 'debug the race condition',
      _injectedTurnConstraints: '',
      sessionKey: expertSessionKey,
      channel: 'webchat',
      peerId: 'wsess-expert-advisor',
      userId: '3',
      providerTag: 'ccb',
      runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
    }
    const delegateSessionKey = 'agent:coding-assistant:delegate:sub-1'
    const delegateParent = {
      ...expertParent,
      sessionKey: delegateSessionKey,
      parentSessionKey: expertSessionKey,
    }
    const hiddenSessionKey = 'agent:hidden-reviewer:webchat:dm:wsess-hidden'
    const hiddenParent = {
      ...expertParent,
      agentId: 'hidden-reviewer',
      sessionKey: hiddenSessionKey,
    }
    const origGetByKey = gw.sessions.getByKey
    gw.sessions.getByKey = (key: string) => {
      if (key === expertSessionKey) return expertParent
      if (key === delegateSessionKey) return delegateParent
      if (key === hiddenSessionKey) return hiddenParent
      return origGetByKey(key)
    }

    const expertToken = issueConsultTurnToken({
      agentId: 'coding-assistant',
      sessionKey: expertSessionKey,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const okExpert = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check concurrency?' },
      {
        [DELEGATE_CONTEXT_HEADER]: expertToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-expert-ok-1',
      },
    )
    assert.equal(okExpert.status, 200, JSON.stringify(okExpert.body))

    const nestedDepthToken = issueConsultTurnToken({
      agentId: 'coding-assistant',
      sessionKey: expertSessionKey,
      depth: 1,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const deniedDepth = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'nested depth?' },
      {
        [DELEGATE_CONTEXT_HEADER]: nestedDepthToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-nested-depth',
      },
    )
    assert.equal(deniedDepth.status, 409, JSON.stringify(deniedDepth.body))

    const delegateToken = issueConsultTurnToken({
      agentId: 'coding-assistant',
      sessionKey: delegateSessionKey,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const deniedDelegate = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'delegate session?' },
      {
        [DELEGATE_CONTEXT_HEADER]: delegateToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-delegate-session',
      },
    )
    assert.equal(deniedDelegate.status, 409, JSON.stringify(deniedDelegate.body))

    const hiddenToken = issueConsultTurnToken({
      agentId: 'hidden-reviewer',
      sessionKey: hiddenSessionKey,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const deniedHidden = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'hidden role?' },
      {
        [DELEGATE_CONTEXT_HEADER]: hiddenToken,
        [CONSULT_INVOCATION_HEADER]: 'cinv-hidden-role',
      },
    )
    assert.equal(deniedHidden.status, 409, JSON.stringify(deniedHidden.body))
  })
})
