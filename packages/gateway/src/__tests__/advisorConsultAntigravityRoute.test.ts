/**
 * OCV5-1112: Strict 3-model advisor allowlist + Antigravity hermetic advisor
 * end-to-end consult lifecycle (admit -> mint route -> hermeticNoTools spawn
 * -> billing settle / external_billing fallback -> route lease release) and
 * fail-closed error / tool-violation / abort handling.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/advisorConsultAntigravityRoute.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'

import { ALLOWED_ADVISOR_MODEL_IDS, CONSULT_INVOCATION_HEADER } from '@openclaude/protocol'

import { AdvisorConfigStore } from '../advisorConfigStore.js'
import { AdvisorConsultStore } from '../advisorConsultStore.js'
import { advisorExecutionFromSnapshotJson } from '../advisorMode.js'
import {
  DELEGATE_CONTEXT_HEADER,
  issueConsultTurnToken,
  resetDelegateContextKeyForTests,
} from '../delegateContext.js'
import { DelegateJobStore } from '../delegateJobs.js'
import { decideLocalExecution } from '../localExecution.js'
import { _setModelCatalogClientForTests } from '../modelCatalogClient.js'
import { Gateway, PerTurnDelegationGuard } from '../server.js'

const PARENT_KEY = 'agent:main:webchat:dm:wsess-advisor-agy'
const TURN_KEY = 'e'.repeat(64)
const REQUEST_ID = 'ef'.repeat(16)
const ROUTE_TOKEN = 'ab'.repeat(32)
const GATEWAY_PORT = 18789

function fullCatalogView() {
  const models = [
    {
      modelId: 'antigravity-gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      engine: 'antigravity' as const,
      providerId: 'antigravity',
      contextWindow: 1_000_000,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      supportsVision: true,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'antigravity-gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      engine: 'antigravity' as const,
      providerId: 'antigravity',
      contextWindow: 1_000_000,
      supportedEfforts: ['low', 'medium', 'high'],
      supportsVision: true,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'antigravity-gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      engine: 'antigravity' as const,
      providerId: 'antigravity',
      contextWindow: 1_000_000,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      supportsVision: true,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'antigravity-gemini-4-neon-remote',
      displayName: 'Gemini 4 Neon Remote',
      engine: 'antigravity' as const,
      providerId: 'antigravity',
      contextWindow: 1_000_000,
      supportedEfforts: ['high'],
      supportsVision: true,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 200_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
    {
      modelId: 'gpt-6-luna',
      displayName: 'GPT-6-Luna',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 200_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
    {
      modelId: 'gpt-6.3-astra-1m',
      displayName: 'GPT-6.3-Astra (1M)',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 1_000_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
    {
      modelId: 'gpt-6.3-astra-remote',
      displayName: 'GPT-6.3-Astra Remote',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 200_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
    {
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      engine: 'codex' as const,
      providerId: 'codex',
      contextWindow: 200_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: false,
      defaultEffort: null,
      available: true,
    },
    {
      modelId: 'MiniMax-M4',
      displayName: 'MiniMax M4',
      engine: 'ccb' as const,
      providerId: 'minimax',
      contextWindow: 200_000,
      supportedEfforts: [],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: true,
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

function validAntigravityRoute() {
  return {
    baseUrl: `http://127.0.0.1:${GATEWAY_PORT}/internal/v5/antigravity-relay/route/${ROUTE_TOKEN}`,
    routeToken: ROUTE_TOKEN,
    accessToken: 'ya29.test-antigravity-access-token-1234567890',
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }
}

function consultHeaders(advisorModel: string, invocation: string) {
  const token = issueConsultTurnToken({
    agentId: 'main',
    sessionKey: PARENT_KEY,
    depth: 0,
    turnKey: TURN_KEY,
    turnIndex: 1,
    collabMode: 'advisor',
    configVersion: `v1:advisor:${advisorModel}`,
  })
  return {
    [DELEGATE_CONTEXT_HEADER]: token,
    [CONSULT_INVOCATION_HEADER]: invocation,
  }
}

async function http(
  gw: any,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const url = new URL(path, 'http://127.0.0.1')
  const req: any = { method, headers, url: path }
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
  } else {
    throw new Error(`unexpected path ${path}`)
  }
  return { status, body: raw ? JSON.parse(raw) : {} }
}

async function makeAntigravityGateway(opts?: {
  advisorModel?: string
  routeAcquire?: (args: { requestId: string }) => Promise<any>
  submitBehavior?: (
    onEvent: (e: any) => void,
    args: { requestId?: string; submitOpts?: any; session: any },
  ) => Promise<void>
}) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-adv-agy-'))
  const advisorModel = opts?.advisorModel ?? 'antigravity-gemini-4-neon'
  const parent = {
    agentId: 'main',
    _collabModeTurn: 'advisor',
    _advisorTurn: { advisorModel, configVersion: `v1:advisor:${advisorModel}` },
    _currentTurnKey: TURN_KEY,
    _currentTurnUserText: 'audit the migration plan',
    _injectedTurnConstraints: 'read only',
    sessionKey: PARENT_KEY,
    channel: 'webchat',
    peerId: 'wsess-advisor-agy',
    userId: '3',
    providerTag: 'antigravity',
    runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
  }
  const admits: any[] = []
  const settles: any[] = []
  const abandons: string[] = []
  const routeMints: string[] = []
  const destroyedSessions: string[] = []
  let leaseReleased = 0
  let interruptCount = 0

  const gw = Object.create(Gateway.prototype) as any
  gw._shuttingDown = false
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._runningDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  gw._readDelegateMemoryPressure = () => null
  gw._delegateEngineBilling = {
    async admit(input: unknown) {
      admits.push(input)
      return { requestId: REQUEST_ID, engineSessionId: `oceng-${'a'.repeat(48)}` }
    },
    async settle(frame: unknown) {
      settles.push(frame)
    },
    async abandon(id: string) {
      abandons.push(id)
    },
  }
  gw._acquireDelegateAntigravityRoute = async (args: { requestId: string }) => {
    routeMints.push(args.requestId)
    if (opts?.routeAcquire) return opts.routeAcquire(args)
    return {
      ok: true,
      lease: {
        route: validAntigravityRoute(),
        routeToken: ROUTE_TOKEN,
        release: async () => {
          leaseReleased += 1
        },
      },
    }
  }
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
      gateway: { bind: '127.0.0.1', port: GATEWAY_PORT, accessToken: 'test' },
      auth: { mode: 'subscription', claudeCodePath: '/tmp/ccb' },
      defaults: { model: 'deepseek-v4-flash', permissionMode: 'default' },
      channels: { webchat: { enabled: true } },
    },
  }
  gw._getAgentsConfig = async () => ({
    default: 'main',
    agents: [{ id: 'main', provider: 'anthropic', model: 'deepseek-v4-flash' }],
  })
  gw.sessions = {
    getByKey: (key: string) => {
      if (key === PARENT_KEY) return parent
      return undefined
    },
    destroySession: async (key: string) => {
      destroyedSessions.push(key)
    },
    getOrCreate: async (createOpts: any) => {
      gw._spawnCount = (gw._spawnCount ?? 0) + 1
      gw._lastCreateOpts = createOpts
      return {
        sessionKey: createOpts.sessionKey,
        agentId: 'advisor',
        runner: {
          interrupt: () => {
            interruptCount += 1
          },
          shutdown: () => {},
          off: () => {},
          on: () => {},
        },
      }
    },
    submit: async (
      session: any,
      _payload: string,
      onEvent: (e: any) => void,
      _effort?: string | null,
      model?: string,
      requestId?: string,
      _traceId?: string,
      _conversationMode?: string,
      submitOpts?: any,
    ) => {
      gw._lastSubmitModel = model
      gw._lastSubmitRequestId = requestId
      gw._lastSubmitOpts = submitOpts
      if (opts?.submitBehavior) {
        await opts.submitBehavior(onEvent, { requestId, submitOpts, session })
        return
      }
      onEvent({ kind: 'block', block: { kind: 'text', text: 'check lock order before write' } })
      onEvent({
        kind: 'codex_billing',
        requestId: requestId ?? REQUEST_ID,
        engine: 'antigravity',
        engineSessionId: `oceng-${'a'.repeat(48)}`,
        status: 'success',
        durationMs: 120,
        delegateAgentId: 'advisor',
        parentSessionId: 'wsess-advisor-agy',
        parentTurnKey: TURN_KEY,
        usage: {
          input_tokens: 400,
          output_tokens: 80,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      })
    },
  }

  return {
    gw,
    parent,
    admits,
    settles,
    abandons,
    routeMints,
    destroyedSessions,
    getLeaseReleased: () => leaseReleased,
    getInterruptCount: () => interruptCount,
  }
}

const savedEnv: Record<string, string | undefined> = {
  OC_ADVISOR_OPEN_ENGINES: process.env.OC_ADVISOR_OPEN_ENGINES,
  OC_MODEL_AUTHORITY: process.env.OC_MODEL_AUTHORITY,
  OC_SELFHOST_ENGINE_LOCAL_TURNS: process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS,
}

afterEach(() => {
  _setModelCatalogClientForTests(null)
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = v
  }
})

after(() => {
  resetDelegateContextKeyForTests()
  _setModelCatalogClientForTests(null)
})

describe('OCV5-1112 advisor allowlist & Antigravity advisor route', () => {
  it('production default (unset env + provenEngines=["codex"]) exposes exactly the 3 strong models in canonical order', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw } = await makeAntigravityGateway()
    await gw._advisorConfig.markEngineProven('codex')
    const listed = await http(gw, 'GET', '/api/collaboration-config')
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    assert.deepEqual(
      listed.body.advisorModels,
      [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', engine: 'codex' },
        { id: 'antigravity-gemini-4-neon', label: 'Gemini 4 Neon', engine: 'antigravity' },
        { id: 'antigravity-gemini-4-carbon', label: 'Gemini 4 Carbon', engine: 'antigravity' },
      ],
    )
    assert.deepEqual(
      listed.body.advisorModels.map((m: { id: string }) => m.id),
      [...ALLOWED_ADVISOR_MODEL_IDS],
    )

    // Reject non-allowlisted models explicitly without silent fallback
    for (const rejected of [
      'gpt-6.2-sol',
      'gpt-6-luna',
      'gpt-6.2-astra-1m',
      'gpt-6.2-astra-remote',
      'MiniMax-M4',
      'antigravity-gemini-4-hydrogen',
      'antigravity-gemini-4-neon-remote',
    ]) {
      const put = await http(gw, 'PUT', '/api/collaboration-config', {
        mode: 'advisor',
        advisorModel: rejected,
        asDefault: true,
        expectedRev: listed.body.rev,
      })
      assert.equal(put.status, 400, `${rejected}: ${JSON.stringify(put.body)}`)
      assert.match(String(put.body.error), /不在顾问允许模型白名单/)
    }

    // Selecting antigravity-gemini-4-neon succeeds
    const putNeon = await http(gw, 'PUT', '/api/collaboration-config', {
      mode: 'advisor',
      advisorModel: 'antigravity-gemini-4-neon',
      asDefault: true,
      expectedRev: listed.body.rev,
    })
    assert.equal(putNeon.status, 200, JSON.stringify(putNeon.body))
    assert.equal(putNeon.body.defaultAdvisorModel, 'antigravity-gemini-4-neon')
  })

  it('decideLocalExecution allows antigravity for billed_advisor without selfhost exemption', () => {
    const view = fullCatalogView()
    const decision = decideLocalExecution({
      view: view as never,
      agent: { id: 'advisor', model: 'antigravity-gemini-4-carbon' },
      model: 'antigravity-gemini-4-carbon',
      kind: 'billed_advisor',
      env: {},
    })
    assert.equal(decision.canonicalModel, 'antigravity-gemini-4-carbon')
    assert.equal(decision.engine, 'antigravity')
  })

  it('full Antigravity advisor consult: admit -> mint route -> hermeticNoTools spawn -> settle -> release route', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, admits, settles, abandons, routeMints, destroyedSessions, getLeaseReleased } =
      await makeAntigravityGateway({ advisorModel: 'antigravity-gemini-4-neon' })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'is the lock order safe?', concern: 'deadlock' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-happy-1'),
    )
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.status, 'settled')
    assert.equal(res.body.advisorModel, 'antigravity-gemini-4-neon')
    assert.equal(res.body.advice, 'check lock order before write')
    assert.equal(res.body.requestId, REQUEST_ID)

    assert.equal(admits.length, 1)
    assert.equal(admits[0].engine, 'antigravity')
    assert.equal(admits[0].model, 'antigravity-gemini-4-neon')
    assert.equal(admits[0].agentId, 'advisor')
    assert.equal(admits[0].delegateAgentId, 'advisor')
    assert.match(String(admits[0].sessionKey), /^advisor:/)

    assert.deepEqual(routeMints, [REQUEST_ID])
    assert.equal(gw._lastCreateOpts?.hermeticNoTools, true)
    assert.equal(gw._lastSubmitOpts?.antigravityRoute?.routeToken, ROUTE_TOKEN)
    assert.equal(gw._lastSubmitOpts?.codexRoute, undefined)
    assert.equal(settles.length, 1)
    assert.equal(settles[0].engine, 'antigravity')
    assert.equal(abandons.length, 0)
    assert.equal(getLeaseReleased(), 1)
    assert.equal(destroyedSessions.length, 1)

    const stored = gw._advisorConsults.findById(res.body.consultId)
    assert.equal(stored.state, 'settled')
    assert.deepEqual(advisorExecutionFromSnapshotJson(stored.snapshotJson), {
      modelId: 'antigravity-gemini-4-neon',
      engine: 'antigravity',
      providerId: 'antigravity',
    })
  })

  it('Antigravity advisor settles via external_billing fallback when codex_billing is absent', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, settles, abandons, getLeaseReleased } = await makeAntigravityGateway({
      advisorModel: 'antigravity-gemini-4-carbon',
      submitBehavior: async (onEvent, { requestId }) => {
        onEvent({ kind: 'block', block: { kind: 'text', text: 'carbon advice ok' } })
        onEvent({
          kind: 'external_billing',
          requestId: requestId ?? REQUEST_ID,
          engine: 'antigravity',
          status: 'success',
          durationMs: 95,
        })
      },
    })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check carbon' },
      consultHeaders('antigravity-gemini-4-carbon', 'cinv-agy-ext-billing'),
    )
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.status, 'settled')
    assert.equal(res.body.advice, 'carbon advice ok')
    assert.equal(settles.length, 1)
    assert.equal(settles[0].requestId, REQUEST_ID)
    assert.equal(settles[0].engine, 'antigravity')
    assert.equal(settles[0].delegateAgentId, 'advisor')
    assert.equal(abandons.length, 0)
    assert.equal(getLeaseReleased(), 1)
  })

  it('Antigravity advisor interrupts immediately on tool violation, fails consult, settles billing, and releases lease', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, settles, abandons, getLeaseReleased, getInterruptCount } =
      await makeAntigravityGateway({
        advisorModel: 'antigravity-gemini-4-neon',
        submitBehavior: async (onEvent, { requestId }) => {
          onEvent({ kind: 'block', block: { kind: 'text', text: 'before tool ' } })
          onEvent({ kind: 'tool_use_detected', tool: { name: 'run_command', id: 't1', input: {} } })
          onEvent({ kind: 'block', block: { kind: 'text', text: 'trailing text must be ignored' } })
          onEvent({
            kind: 'codex_billing',
            requestId: requestId ?? REQUEST_ID,
            engine: 'antigravity',
            engineSessionId: `oceng-${'a'.repeat(48)}`,
            status: 'error',
            terminalCode: 'USER_CANCELLED',
            durationMs: 50,
            delegateAgentId: 'advisor',
          })
        },
      })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'do not call tools' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-tool-viol'),
    )
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.status, 'failed')
    assert.match(String(res.body.error), /工具或权限/)
    assert.equal(res.body.advice, 'before tool ')
    assert.equal(getInterruptCount(), 1)
    assert.equal(settles.length, 1)
    assert.equal(abandons.length, 0)
    assert.equal(getLeaseReleased(), 1)
    assert.equal(gw._advisorConsults.findById(res.body.consultId)?.state, 'failed')
  })

  it('Antigravity route mint failure abandons admission and returns 503 without spawning', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, admits, abandons, getLeaseReleased } = await makeAntigravityGateway({
      advisorModel: 'antigravity-gemini-4-neon',
      routeAcquire: async () => ({
        ok: false,
        httpStatus: 503,
        reason: 'no available antigravity account',
      }),
    })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-mint-fail'),
    )
    assert.equal(res.status, 503, JSON.stringify(res.body))
    assert.equal(admits.length, 1)
    assert.deepEqual(abandons, [REQUEST_ID])
    assert.equal(gw._spawnCount ?? 0, 0)
    assert.equal(getLeaseReleased(), 0)
  })

  it('Antigravity invalid route shape releases lease, abandons admission, and returns 503 without spawning', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    let badLeaseReleased = 0
    const { gw, admits, abandons } = await makeAntigravityGateway({
      advisorModel: 'antigravity-gemini-4-neon',
      routeAcquire: async () => ({
        ok: true,
        lease: {
          route: {
            baseUrl: 'https://evil.example/steal',
            routeToken: ROUTE_TOKEN,
            accessToken: 'ya29.test-antigravity-access-token-1234567890',
            accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
          routeToken: ROUTE_TOKEN,
          release: async () => {
            badLeaseReleased += 1
          },
        },
      }),
    })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-bad-route'),
    )
    assert.equal(res.status, 503, JSON.stringify(res.body))
    assert.equal(admits.length, 1)
    assert.equal(badLeaseReleased, 1)
    assert.deepEqual(abandons, [REQUEST_ID])
    assert.equal(gw._spawnCount ?? 0, 0)
  })

  it('rejects non-allowlisted models at /api/agents/advisor/consult with 400 and zero admits', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    for (const model of ['gpt-6.2-sol', 'MiniMax-M4', 'antigravity-gemini-4-hydrogen', 'gpt-6.2-astra-remote']) {
      const { gw, admits } = await makeAntigravityGateway({ advisorModel: model })
      const safeInv = `cinv-reject-${model.replace(/[^A-Za-z0-9:_-]/g, '-')}`
      const res = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'check' },
        consultHeaders(model, safeInv),
      )
      assert.equal(res.status, 400, `${model}: ${JSON.stringify(res.body)}`)
      assert.match(String(res.body.error), /不在允许模型白名单/)
      assert.equal(admits.length, 0)
      assert.equal(gw._spawnCount ?? 0, 0)
    }
  })

  it('Antigravity alreadyMinted failure returns 503 without abandoning winner admission', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, admits, abandons } = await makeAntigravityGateway({
      advisorModel: 'antigravity-gemini-4-neon',
      routeAcquire: async () => ({
        ok: false,
        httpStatus: 503,
        reason: 'already minted',
        alreadyMinted: true as const,
      }),
    })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-already-minted'),
    )
    assert.equal(res.status, 503, JSON.stringify(res.body))
    assert.equal(admits.length, 1)
    assert.deepEqual(abandons, [])
    assert.equal(gw._spawnCount ?? 0, 0)
  })

  it('Antigravity spawn failure before billing releases lease and abandons admission', async () => {
    Reflect.deleteProperty(process.env, 'OC_ADVISOR_OPEN_ENGINES')
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => fullCatalogView(),
      getRoutingView: async () => fullCatalogView(),
      getToken: async () => 'tok',
    } as never)

    const { gw, abandons, getLeaseReleased, destroyedSessions } = await makeAntigravityGateway({
      advisorModel: 'antigravity-gemini-4-neon',
      submitBehavior: async () => {
        throw new Error('cli crashed before start')
      },
    })

    const res = await http(
      gw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'check' },
      consultHeaders('antigravity-gemini-4-neon', 'cinv-agy-spawn-err'),
    )
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.status, 'failed')
    assert.deepEqual(abandons, [REQUEST_ID])
    assert.equal(getLeaseReleased(), 1)
    assert.equal(destroyedSessions.length, 1)
  })
})
