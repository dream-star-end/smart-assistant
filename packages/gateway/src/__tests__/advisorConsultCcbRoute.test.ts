/**
 * CCB advisor consult: no engine-reported admit, completed ≠ settled.
 * Run: npx tsx --test packages/gateway/src/__tests__/advisorConsultCcbRoute.test.ts
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'

import { CONSULT_INVOCATION_HEADER } from '@openclaude/protocol'

import { AdvisorConfigStore } from '../advisorConfigStore.js'
import { AdvisorConsultStore } from '../advisorConsultStore.js'
import {
  DELEGATE_CONTEXT_HEADER,
  issueConsultTurnToken,
  resetDelegateContextKeyForTests,
} from '../delegateContext.js'
import { DelegateJobStore } from '../delegateJobs.js'
import { _setModelCatalogClientForTests } from '../modelCatalogClient.js'
import { Gateway, PerTurnDelegationGuard } from '../server.js'

import { SessionManager } from '../sessionManager.js'
import { SubprocessRunner, __setCcbSpawnForTests } from '../subprocessRunner.js'
import { CCB_ADVISOR_PROFILE_VERSION } from '../advisorMode.js'

const PARENT_KEY = 'agent:main:webchat:dm:wsess-advisor-ccb'
const TURN_KEY = 'c'.repeat(64)

process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
process.env.OC_ADVISOR_OPEN_ENGINES = 'codex'
process.env.OC_MODEL_AUTHORITY = '1'

function ccbCatalogView() {
  const models = [
    {
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra (CCB)',
      engine: 'ccb' as const,
      providerId: 'openai',
      contextWindow: 200000,
      supportedEfforts: ['high'],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'MiniMax-M3',
      displayName: 'MiniMax M3',
      engine: 'ccb' as const,
      providerId: 'minimax',
      contextWindow: 200000,
      supportedEfforts: ['high'],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
      available: true,
    },
    {
      modelId: 'glm-5.3-zai',
      displayName: 'GLM',
      engine: 'ccb' as const,
      providerId: 'zai',
      contextWindow: 200000,
      supportedEfforts: ['high'],
      supportsVision: false,
      capabilityZero: false,
      supportsThinking: true,
      defaultEffort: 'high',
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

async function withCcbCatalog<T>(fn: () => Promise<T>): Promise<T> {
  _setModelCatalogClientForTests({
    configured: true,
    getView: async () => ccbCatalogView(),
    getRoutingView: async () => ccbCatalogView(),
    getToken: async () => 'local-catalog-token',
  } as never)
  try {
    return await fn()
  } finally {
    _setModelCatalogClientForTests(null)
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

async function makeCcbGateway(opts?: { advisorModel?: string; emitTool?: boolean; emptyAdvice?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-adv-ccb-'))
  const advisorModel = opts?.advisorModel ?? 'gpt-6.3-astra'
  const parent = {
    agentId: 'main',
    _collabModeTurn: 'advisor',
    _advisorTurn: { advisorModel, configVersion: `v1:advisor:${advisorModel}` },
    _currentTurnKey: TURN_KEY,
    _currentTurnUserText: 'fix the red test',
    _injectedTurnConstraints: 'keep the public API',
    sessionKey: PARENT_KEY,
    channel: 'webchat',
    peerId: 'wsess-advisor-ccb',
    userId: '3',
    providerTag: 'ccb',
    runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
  }
  const admits: unknown[] = []
  const settles: unknown[] = []
  const abandons: string[] = []
  const gw = Object.create(Gateway.prototype) as any
  gw._shuttingDown = false
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._runningDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  gw._readDelegateMemoryPressure = () => null
  gw._delegateEngineBilling = {
    admits,
    settles,
    abandons,
    async admit(input: unknown) {
      admits.push(input)
      return { requestId: 'ab'.repeat(16), engineSessionId: `oceng-${'b'.repeat(48)}` }
    },
    async settle(frame: unknown) {
      settles.push(frame)
    },
    async abandon(id: string) {
      abandons.push(id)
    },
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
    getOrCreate: async (createOpts: { advisorExecutionLock?: unknown; hermeticNoTools?: boolean }) => {
      gw._spawnCount = (gw._spawnCount ?? 0) + 1
      gw._lastCreateOpts = createOpts
      return {
        agentId: 'advisor',
        currentTurnStatus: null,
        runner: {
          interrupt: () => {
            gw._interruptCount = (gw._interruptCount ?? 0) + 1
          },
          shutdown: () => {},
          off: () => {},
          on: () => {},
        },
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
      submitOpts?: { automaticRetryState?: { max?: number; attempt?: number } },
    ) => {
      gw._lastSubmitRequestId = requestId
      gw._lastSubmitOpts = submitOpts
      gw._submitCount = (gw._submitCount ?? 0) + 1
      if (opts?.emitTool) {
        onEvent({ kind: 'tool_use_detected', tool: { name: 'Bash', id: 't1', input: {} } })
      }
      if (!opts?.emptyAdvice) {
        onEvent({ kind: 'block', block: { kind: 'text', text: 'check the assertion first' } })
      }
    },
  }
  return { gw, admits, settles, abandons, dir }
}

function consultHeaders(over: Record<string, string> = {}, advisorModel = 'gpt-6.3-astra') {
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
    [CONSULT_INVOCATION_HEADER]: `cinv-ccb-${Math.random().toString(36).slice(2, 10)}`,
    ...over,
  }
}

describe('CCB advisor consult route', () => {
  afterEach(() => {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    process.env.OC_ADVISOR_OPEN_ENGINES = 'codex'
    process.env.OC_MODEL_AUTHORITY = '1'
    _setModelCatalogClientForTests(null)
  })
  after(() => {
    resetDelegateContextKeyForTests()
    _setModelCatalogClientForTests(null)
  })

  it('unproven CCB model is red; proven allowlisted CCB completes with 0 admit and non-allowlisted MiniMax/GLM stay rejected', async () => {
    await withCcbCatalog(async () => {
      const { gw, admits, settles, abandons } = await makeCcbGateway()
      const red = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders(),
      )
      assert.equal(red.status, 503, JSON.stringify(red.body))
      assert.equal(admits.length, 0)
      await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'openai' })
      await gw._advisorConfig.markProvenCcbModel({ modelId: 'MiniMax-M3', providerId: 'minimax' })
      const listed = await http(gw, 'GET', '/api/collaboration-config')
      assert.equal(listed.status, 200)
      assert.deepEqual(
        listed.body.advisorModels.map((row: { id: string }) => row.id),
        ['gpt-6.3-astra'],
      )
      assert.equal(
        listed.body.advisorModels.some((row: { id: string }) => row.id === 'MiniMax-M3' || row.id === 'glm-5.3-zai'),
        false,
      )
      const green = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-green' }),
      )
      assert.equal(green.status, 200, JSON.stringify(green.body))
      assert.equal(green.body.status, 'completed')
      assert.equal(green.body.billingMode, 'proxy')
      assert.equal(green.body.advice, 'check the assertion first')
      assert.equal(green.body.requestId, undefined)
      assert.equal(admits.length, 0)
      assert.equal(settles.length, 0)
      assert.equal(abandons.length, 0)
      assert.equal(gw._lastSubmitRequestId, undefined)
      assert.equal(gw._lastSubmitOpts?.automaticRetryState?.max, 0)
      assert.equal(gw._lastCreateOpts?.hermeticNoTools, true)
      assert.equal(gw._lastCreateOpts?.advisorExecutionLock?.providerId, 'openai')
      const rec = gw._advisorConsults.findById(green.body.consultId)
      assert.equal(rec.state, 'completed')
      assert.equal(rec.billingRequestId, null)
      const glmParent = await makeCcbGateway({ advisorModel: 'glm-5.3-zai' })
      glmParent.gw._advisorConfig = gw._advisorConfig
      const glm = await http(
        glmParent.gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-glm' }, 'glm-5.3-zai'),
      )
      assert.equal(glm.status, 400, JSON.stringify(glm.body))
      assert.match(String(glm.body.error), /不在允许模型白名单/)
    })
  })

  it('empty advice and tool events cannot complete; same invocation does not respawn', async () => {
    await withCcbCatalog(async () => {
      const empty = await makeCcbGateway({ emptyAdvice: true })
      await empty.gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'openai' })
      const failed = await http(
        empty.gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-empty' }),
      )
      assert.equal(failed.body.status, 'failed')
      const tools = await makeCcbGateway({ emitTool: true })
      await tools.gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'openai' })
      const toolFail = await http(
        tools.gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-tool' }),
      )
      assert.equal(toolFail.body.status, 'failed')
      const { gw } = await makeCcbGateway()
      await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'openai' })
      const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-reuse' })
      const first = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
      const second = await http(gw, 'POST', '/api/agents/advisor/consult', { question: 'why red?' }, headers)
      assert.equal(first.body.status, 'completed')
      assert.equal(second.body.reused, true)
      assert.equal(second.body.consultId, first.body.consultId)
      assert.equal(gw._spawnCount, 1)
    })
  })

  it('catalog outage fails closed on authority; non-allowlisted models are rejected; baked Codex works off authority', async () => {
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => {
        throw new Error('catalog down')
      },
      getRoutingView: async () => {
        throw new Error('catalog down')
      },
      getToken: async () => {
        throw new Error('catalog down')
      },
    } as never)
    const hit = { authority: 0, spawn: 0, interrupt: 0 }
    const runOutage = async (authority: '0' | '1', advisorModel: string) => {
      process.env.OC_MODEL_AUTHORITY = authority
      const { gw, admits } = await makeCcbGateway({ advisorModel })
      await gw._advisorConfig.markEngineProven('codex')
      const r = await http(
        gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        consultHeaders({ [CONSULT_INVOCATION_HEADER]: `cinv-outage-${authority}-${advisorModel.replace(/[^A-Za-z0-9:_-]/g, '-')}` }, advisorModel),
      )
      hit.authority += Number(authority)
      hit.spawn += gw._spawnCount ?? 0
      hit.interrupt += gw._interruptCount ?? 0
      return { r, admits, spawn: gw._spawnCount ?? 0 }
    }
    const a1 = await runOutage('1', 'gpt-6.3-astra')
    assert.equal(a1.r.status, 503, JSON.stringify(a1.r.body))
    assert.match(String(a1.r.body.error), /catalog unavailable/)
    assert.equal(a1.admits.length, 0)
    assert.equal(a1.spawn, 0)
    const nonAllowlisted = await runOutage('0', 'MiniMax-M3')
    assert.equal(nonAllowlisted.r.status, 400, JSON.stringify(nonAllowlisted.r.body))
    assert.match(String(nonAllowlisted.r.body.error), /不在允许模型白名单/)
    assert.equal(nonAllowlisted.admits.length, 0)
    assert.equal(nonAllowlisted.spawn, 0)
    const unknown = await runOutage('0', 'not-a-real-model')
    assert.equal(unknown.r.status, 400, JSON.stringify(unknown.r.body))
    assert.equal(unknown.admits.length, 0)
    assert.equal(unknown.spawn, 0)
    process.env.OC_MODEL_AUTHORITY = '0'
    const { gw: codexGw, admits: codexAdmits } = await makeCcbGateway({ advisorModel: 'gpt-6.3-astra' })
    await codexGw._advisorConfig.markEngineProven('codex')
    const baked = await http(
      codexGw,
      'POST',
      '/api/agents/advisor/consult',
      { question: 'why red?' },
      consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-outage-codex' }, 'gpt-6.3-astra'),
    )
    assert.equal(codexAdmits.length, 1, JSON.stringify({ baked: baked.body, admits: codexAdmits }))
    assert.equal((codexAdmits[0] as { engine?: string; model?: string }).engine, 'codex')
    assert.equal((codexAdmits[0] as { engine?: string; model?: string }).model, 'gpt-6.3-astra')
    assert.ok(hit.spawn === 0)
  })

  it('first tool event interrupts immediately and trailing text cannot complete', async () => {
    await withCcbCatalog(async () => {
      const tools = await makeCcbGateway({ emitTool: true })
      await tools.gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'openai' })
      const headers = consultHeaders({ [CONSULT_INVOCATION_HEADER]: 'cinv-ccb-tool-interrupt' })
      const toolFail = await http(
        tools.gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        headers,
      )
      assert.equal(toolFail.body.status, 'failed', JSON.stringify(toolFail.body))
      assert.match(String(toolFail.body.error), /工具或权限/)
      assert.equal(tools.gw._interruptCount, 1)
      assert.equal(toolFail.body.status === 'cancelled', false)
      const replay = await http(
        tools.gw,
        'POST',
        '/api/agents/advisor/consult',
        { question: 'why red?' },
        headers,
      )
      assert.equal(replay.body.status, 'failed', JSON.stringify(replay.body))
      assert.equal(replay.body.consultId, toolFail.body.consultId)
      assert.equal(tools.gw._spawnCount, 1)
    })
  })

  it('CLI runToolUse rejects advisor hermetic before tool lookup', () => {
    const src = readFileSync(
      new URL('../../../../claude-code-best/src/services/tools/toolExecution.ts', import.meta.url),
      'utf8',
    )
    const fn = src.indexOf('export async function* runToolUse')
    const lookup = src.indexOf('findToolByName', fn)
    const hermetic = src.indexOf('isOpenClaudeAdvisorHermetic', fn)
    assert.ok(fn >= 0)
    assert.ok(hermetic > fn)
    assert.ok(hermetic < lookup)
    assert.match(src.slice(fn, lookup), /abortController\.abort/)
  })
})

// handleConsultAdvisor → SessionManager.submit → real CcbAdapter/SubprocessRunner.
// Fake CCB stdio only; zero model / live token.
describe('handleConsultAdvisor real CCB runner spawn', () => {
  const PARENT_KEY = 'agent:main:webchat:dm:wsess-advisor-ccb-spawn'
  const TURN_KEY = 'd'.repeat(64)
  const CCB_BIN = join(process.cwd(), 'claude-code-best')

  afterEach(() => {
    __setCcbSpawnForTests(null)
    _setModelCatalogClientForTests(null)
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    process.env.OC_ADVISOR_OPEN_ENGINES = 'codex'
    process.env.OC_MODEL_AUTHORITY = '1'
  })
  after(() => {
    resetDelegateContextKeyForTests()
    __setCcbSpawnForTests(null)
    _setModelCatalogClientForTests(null)
  })

  function ccbCatalogView() {
    const models = [
      {
        modelId: 'gpt-6.3-astra',
        displayName: 'MiniMax M3',
        engine: 'ccb' as const,
        providerId: 'minimax',
        contextWindow: 200000,
        supportedEfforts: ['high'],
        supportsVision: false,
        capabilityZero: false,
        supportsThinking: true,
        defaultEffort: 'high',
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

  type FakeMode = 'ok' | 'tool' | 'error429' | 'phantom'
  class FakeCcbProc extends EventEmitter {
    killed = false
    pid = 4242
    interrupted = false
    interruptCount = 0
    stdinLines: string[] = []
    userCount = 0
    delayed: ReturnType<typeof setTimeout> | null = null
    stdout: EventEmitter & { setEncoding: () => unknown }
    stderr: EventEmitter & { setEncoding: () => unknown }
    stdin: EventEmitter & { write: (line: string, cb?: (err?: Error | null) => void) => boolean }
    constructor(private mode: FakeMode = 'ok') {
      super()
      this.stdout = Object.assign(new EventEmitter(), { setEncoding() { return this } })
      this.stderr = Object.assign(new EventEmitter(), { setEncoding() { return this } })
      const self = this
      this.stdin = Object.assign(new EventEmitter(), {
        write: (line: string, cb?: (err?: Error | null) => void) => {
          self.stdinLines.push(String(line))
          if (cb) setImmediate(() => cb())
          const text = String(line)
          if (text.includes('"subtype":"interrupt"')) {
            self.interrupt()
            return true
          }
          if (text.includes('"type":"user"')) {
            self.userCount += 1
            setImmediate(() => self.emitTurn())
          }
          return true
        },
      })
    }
    interrupt(): boolean {
      this.interruptCount += 1
      this.interrupted = true
      if (this.delayed) {
        clearTimeout(this.delayed)
        this.delayed = null
      }
      setImmediate(() => {
        this.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'result',
            result: 'interrupted',
            is_error: true,
            stop_reason: 'stop_sequence',
          })}\n`,
        )
        this.emit('exit', 0, null)
        this.emit('close', 0, null)
      })
      return true
    }
    emitTurn(): void {
      if (this.interrupted) return
      if (this.mode === 'phantom') {
        this.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'result',
            result: '',
            is_error: true,
            stop_reason: 'stop_sequence',
          })}\n`,
        )
        this.emit('exit', 1, null)
        this.emit('close', 1, null)
        return
      }
      if (this.mode === 'error429') {
        this.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'result',
            result: 'API Error: 429 synthetic',
            is_error: true,
            stop_reason: 'stop_sequence',
          })}\n`,
        )
        return
      }
      if (this.mode === 'tool') {
        this.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'assistant',
            message: {
              id: 'msg_tool',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_a4', name: 'Bash', input: { command: 'true' } }],
            },
          })}\n`,
        )
        this.delayed = setTimeout(() => {
          if (this.interrupted) return
          this.stdout.emit(
            'data',
            `${JSON.stringify({
              type: 'stream_event',
              event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'should-not-complete' } },
            })}\n`,
          )
          this.stdout.emit(
            'data',
            `${JSON.stringify({
              type: 'result',
              result: 'should-not-complete',
              is_error: false,
              stop_reason: 'end_turn',
            })}\n`,
          )
        }, 30)
        return
      }
      this.stdout.emit(
        'data',
        `${JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'use the failing assertion' } },
        })}\n`,
      )
      this.stdout.emit(
        'data',
        `${JSON.stringify({
          type: 'result',
          result: 'use the failing assertion',
          total_cost_usd: 0.01,
          usage: { input_tokens: 2, output_tokens: 4 },
          is_error: false,
          stop_reason: 'end_turn',
        })}\n`,
      )
    }
    kill(): void {
      this.killed = true
      if (this.delayed) {
        clearTimeout(this.delayed)
        this.delayed = null
      }
      setImmediate(() => {
        this.emit('exit', 0, null)
        this.emit('close', 0, null)
      })
    }
  }

  async function consult(gw: any, invocation: string) {
    const token = issueConsultTurnToken({
      agentId: 'main',
      sessionKey: PARENT_KEY,
      depth: 0,
      turnKey: TURN_KEY,
      turnIndex: 1,
      collabMode: 'advisor',
      configVersion: 'v1:advisor:gpt-6.3-astra',
    })
    const req: any = {
      method: 'POST',
      headers: {
        [DELEGATE_CONTEXT_HEADER]: token,
        [CONSULT_INVOCATION_HEADER]: invocation,
      },
    }
    gw.readBody = async () => JSON.stringify({ question: 'why red?' })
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
    await gw.handleConsultAdvisor(req, res)
    return { status, body: raw ? JSON.parse(raw) : {} }
  }

  it('assembles hermetic advisor argv/env and returns completed without admit', async () => {
    mkdirSync(CCB_BIN, { recursive: true })
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-ccb-spawn-'))
    const spawnCalls: Array<{ args: string[]; env: Record<string, string | undefined> }> = []
    __setCcbSpawnForTests((opts) => {
      spawnCalls.push({ args: opts.args, env: opts.env as Record<string, string | undefined> })
      return new FakeCcbProc() as never
    })
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ccbCatalogView(),
      getRoutingView: async () => ccbCatalogView(),
      getToken: async () => 'local-catalog-token',
    } as never)

    const parent = {
      agentId: 'main',
      _collabModeTurn: 'advisor',
      _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
      _currentTurnKey: TURN_KEY,
      _currentTurnUserText: 'fix the red test',
      _injectedTurnConstraints: '',
      sessionKey: PARENT_KEY,
      channel: 'webchat',
      peerId: 'wsess-advisor-ccb-spawn',
      userId: '3',
      providerTag: 'ccb',
      runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
    }
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 19102, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
      sessions: { dbPath: join(dir, 'sessions.db') },
      defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
      terminal: { type: 'local' },
    } as never)
    ;(sm as unknown as { _saveResumeMap: () => void })._saveResumeMap = () => {}

    const gw = Object.create(Gateway.prototype) as any
    gw._shuttingDown = false
    gw._activeDelegations = 0
    gw._activeDelegationsByParent = new Map()
    gw._runningDelegationsByParent = new Map()
    gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
    gw._readDelegateMemoryPressure = () => null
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
        gateway: { bind: '127.0.0.1', port: 19102, accessToken: 'test' },
        auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
        defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
        channels: { webchat: { enabled: true } },
        terminal: { type: 'local' },
      },
    }
    gw._getAgentsConfig = async () => ({
      default: 'main',
      agents: [{ id: 'main', provider: 'anthropic', model: 'gpt-6.3-astra' }],
    })
    const admits: unknown[] = []
    gw._delegateEngineBilling = {
      async admit(input: unknown) {
        admits.push(input)
        throw new Error('CCB consult must not admit')
      },
      async settle() {
        throw new Error('CCB consult must not settle')
      },
      async abandon() {
        throw new Error('CCB consult must not abandon')
      },
    }
    gw.sessions = sm
    const origGetByKey = sm.getByKey.bind(sm)
    sm.getByKey = ((key: string) => (key === PARENT_KEY ? parent : origGetByKey(key))) as typeof sm.getByKey

    await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'minimax' })
    const ok = await consult(gw, 'cinv-ccb-spawn-ok')
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.status, 'completed', JSON.stringify(ok.body))
    assert.equal(ok.body.billingMode, 'proxy')
    assert.match(String(ok.body.advice ?? ''), /failing assertion/)
    assert.equal(admits.length, 0)
    assert.ok(spawnCalls.length >= 1, `spawnCalls=${spawnCalls.length}`)
    const last = spawnCalls[spawnCalls.length - 1]
    assert.ok(last.args.includes('--bare'))
    assert.ok(last.args.includes('--strict-mcp-config'))
    assert.equal(last.args.includes('--resume'), false)
    assert.equal(last.args.includes('--permission-prompt-tool'), false)
    const toolsAt = last.args.indexOf('--tools')
    assert.ok(toolsAt >= 0)
    assert.equal(last.args[toolsAt + 1], '')
    assert.equal(last.env.OPENCLAUDE_CCB_ADVISOR_HERMETIC, '1')
    assert.equal(last.env.CLAUDE_CODE_UNATTENDED_RETRY, '0')
    assert.equal(last.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, '1')
    assert.ok(String(last.env.HOME ?? '').includes('home'))
    assert.ok(String(last.env.CLAUDE_CONFIG_DIR ?? '').includes('claude-config'))
    assert.notEqual(last.env.HOME, process.env.HOME)
    const extra = last.env.CLAUDE_CODE_EXTRA_METADATA ?? ''
    assert.match(extra, /advisor/)
    assert.match(extra, /oc_parent_turn_key/)
  })

  it('tool_use interrupts the real runner and does not complete', async () => {
    mkdirSync(CCB_BIN, { recursive: true })
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-ccb-spawn-tool-'))
    let proc: FakeCcbProc | null = null
    __setCcbSpawnForTests(() => {
      proc = new FakeCcbProc('tool')
      return proc as never
    })
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ccbCatalogView(),
      getRoutingView: async () => ccbCatalogView(),
      getToken: async () => 'local-catalog-token',
    } as never)
    const parent = {
      agentId: 'main',
      _collabModeTurn: 'advisor',
      _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
      _currentTurnKey: TURN_KEY,
      _currentTurnUserText: 'fix the red test',
      _injectedTurnConstraints: '',
      sessionKey: PARENT_KEY,
      channel: 'webchat',
      peerId: 'wsess-advisor-ccb-spawn',
      userId: '3',
      providerTag: 'ccb',
      runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
    }
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 19103, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
      sessions: { dbPath: join(dir, 'sessions.db') },
      defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
      terminal: { type: 'local' },
    } as never)
    ;(sm as unknown as { _saveResumeMap: () => void })._saveResumeMap = () => {}
    const gw = Object.create(Gateway.prototype) as any
    gw._shuttingDown = false
    gw._activeDelegations = 0
    gw._activeDelegationsByParent = new Map()
    gw._runningDelegationsByParent = new Map()
    gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
    gw._readDelegateMemoryPressure = () => null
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
        gateway: { bind: '127.0.0.1', port: 19103, accessToken: 'test' },
        auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
        defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
        channels: { webchat: { enabled: true } },
        terminal: { type: 'local' },
      },
    }
    gw._getAgentsConfig = async () => ({
      default: 'main',
      agents: [{ id: 'main', provider: 'anthropic', model: 'gpt-6.3-astra' }],
    })
    gw._delegateEngineBilling = {
      async admit() { throw new Error('CCB consult must not admit') },
      async settle() { throw new Error('CCB consult must not settle') },
      async abandon() { throw new Error('CCB consult must not abandon') },
    }
    gw.sessions = sm
    const origGetByKey = sm.getByKey.bind(sm)
    sm.getByKey = ((key: string) => (key === PARENT_KEY ? parent : origGetByKey(key))) as typeof sm.getByKey
    await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'minimax' })
    const ok = await consult(gw, 'cinv-ccb-spawn-tool')
    assert.equal(ok.body.status, 'failed', JSON.stringify(ok.body))
    assert.match(String(ok.body.error ?? ''), /工具或权限/)
    assert.ok(proc)
    assert.ok((proc as FakeCcbProc).interruptCount >= 1)
    assert.equal((proc as FakeCcbProc).userCount, 1)
  })

  it('gateway F: first failure is 1 user input and no automatic second submit', async () => {
    mkdirSync(CCB_BIN, { recursive: true })
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-ccb-spawn-f-'))
    const procs: FakeCcbProc[] = []
    __setCcbSpawnForTests(() => {
      const proc = new FakeCcbProc('error429')
      procs.push(proc)
      return proc as never
    })
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ccbCatalogView(),
      getRoutingView: async () => ccbCatalogView(),
      getToken: async () => 'local-catalog-token',
    } as never)
    const parent = {
      agentId: 'main',
      _collabModeTurn: 'advisor',
      _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
      _currentTurnKey: TURN_KEY,
      _currentTurnUserText: 'fix the red test',
      _injectedTurnConstraints: '',
      sessionKey: PARENT_KEY,
      channel: 'webchat',
      peerId: 'wsess-advisor-ccb-spawn',
      userId: '3',
      providerTag: 'ccb',
      runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
    }
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 19104, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
      sessions: { dbPath: join(dir, 'sessions.db') },
      defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
      terminal: { type: 'local' },
    } as never)
    ;(sm as unknown as { _saveResumeMap: () => void })._saveResumeMap = () => {}
    const gw = Object.create(Gateway.prototype) as any
    gw._shuttingDown = false
    gw._activeDelegations = 0
    gw._activeDelegationsByParent = new Map()
    gw._runningDelegationsByParent = new Map()
    gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
    gw._readDelegateMemoryPressure = () => null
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
        gateway: { bind: '127.0.0.1', port: 19104, accessToken: 'test' },
        auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
        defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
        channels: { webchat: { enabled: true } },
        terminal: { type: 'local' },
      },
    }
    gw._getAgentsConfig = async () => ({
      default: 'main',
      agents: [{ id: 'main', provider: 'anthropic', model: 'gpt-6.3-astra' }],
    })
    gw._delegateEngineBilling = {
      async admit() { throw new Error('CCB consult must not admit') },
      async settle() { throw new Error('CCB consult must not settle') },
      async abandon() { throw new Error('CCB consult must not abandon') },
    }
    gw.sessions = sm
    const origGetByKey = sm.getByKey.bind(sm)
    sm.getByKey = ((key: string) => (key === PARENT_KEY ? parent : origGetByKey(key))) as typeof sm.getByKey
    await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'minimax' })
    const ok = await consult(gw, 'cinv-ccb-spawn-f429')
    assert.equal(ok.body.status, 'failed', JSON.stringify(ok.body))
    assert.equal(procs.length, 1, 'no automatic respawn')
    assert.equal(procs[0]!.userCount, 1)
  })

  it('gateway F phantom: 1 user input, 0 model result, no respawn', async () => {
    mkdirSync(CCB_BIN, { recursive: true })
    const dir = await mkdtemp(join(tmpdir(), 'oc-adv-ccb-spawn-ph-'))
    const procs: FakeCcbProc[] = []
    __setCcbSpawnForTests(() => {
      const proc = new FakeCcbProc('phantom')
      procs.push(proc)
      return proc as never
    })
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ccbCatalogView(),
      getRoutingView: async () => ccbCatalogView(),
      getToken: async () => 'local-catalog-token',
    } as never)
    const parent = {
      agentId: 'main',
      _collabModeTurn: 'advisor',
      _advisorTurn: { advisorModel: 'gpt-6.3-astra', configVersion: 'v1:advisor:gpt-6.3-astra' },
      _currentTurnKey: TURN_KEY,
      _currentTurnUserText: 'fix the red test',
      _injectedTurnConstraints: '',
      sessionKey: PARENT_KEY,
      channel: 'webchat',
      peerId: 'wsess-advisor-ccb-spawn',
      userId: '3',
      providerTag: 'ccb',
      runner: { getPartialSnapshot: () => ({ completedTools: [] }) },
    }
    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 19105, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
      sessions: { dbPath: join(dir, 'sessions.db') },
      defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
      terminal: { type: 'local' },
    } as never)
    ;(sm as unknown as { _saveResumeMap: () => void })._saveResumeMap = () => {}
    const gw = Object.create(Gateway.prototype) as any
    gw._shuttingDown = false
    gw._activeDelegations = 0
    gw._activeDelegationsByParent = new Map()
    gw._runningDelegationsByParent = new Map()
    gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
    gw._readDelegateMemoryPressure = () => null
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
        gateway: { bind: '127.0.0.1', port: 19105, accessToken: 'test' },
        auth: { mode: 'subscription', claudeCodePath: CCB_BIN },
        defaults: { model: 'gpt-6.3-astra', permissionMode: 'default' },
        channels: { webchat: { enabled: true } },
        terminal: { type: 'local' },
      },
    }
    gw._getAgentsConfig = async () => ({
      default: 'main',
      agents: [{ id: 'main', provider: 'anthropic', model: 'gpt-6.3-astra' }],
    })
    gw._delegateEngineBilling = {
      async admit() { throw new Error('CCB consult must not admit') },
      async settle() { throw new Error('CCB consult must not settle') },
      async abandon() { throw new Error('CCB consult must not abandon') },
    }
    gw.sessions = sm
    const origGetByKey = sm.getByKey.bind(sm)
    sm.getByKey = ((key: string) => (key === PARENT_KEY ? parent : origGetByKey(key))) as typeof sm.getByKey
    await gw._advisorConfig.markProvenCcbModel({ modelId: 'gpt-6.3-astra', providerId: 'minimax' })
    const ok = await consult(gw, 'cinv-ccb-spawn-phantom')
    assert.equal(ok.body.status === 'completed', false, JSON.stringify(ok.body))
    assert.equal(procs.length, 1)
    assert.equal(procs[0]!.userCount, 1)
  })

  it('catalog provider drift before submit refuses and writes no user input', async () => {
    process.env.OC_MODEL_AUTHORITY = '0'
    const writes: string[] = []
    const runner = new SubprocessRunner({
      sessionKey: 'advisor:lock-drift',
      agentId: 'advisor',
      agentBaseDir: '/tmp',
      model: 'gpt-6.3-astra',
      hermeticNoTools: true,
      advisorExecutionLock: {
        modelId: 'gpt-6.3-astra',
        engine: 'ccb',
        providerId: 'minimax',
        profileVersion: CCB_ADVISOR_PROFILE_VERSION,
      },
      config: {} as never,
    } as never)
    ;(runner as unknown as { proc: unknown }).proc = {
      stdin: {
        write(chunk: string, callback?: (err?: Error | null) => void) {
          writes.push(chunk)
          queueMicrotask(() => callback?.(null))
          return true
        },
      },
      stdout: Object.assign(new EventEmitter(), { setEncoding() { return this } }),
      stderr: Object.assign(new EventEmitter(), { setEncoding() { return this } }),
    }
    const base = ccbCatalogView()
    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ({
        ...base,
        resolve: (id: string) => {
          const row = base.resolve(id)
          return row ? { ...row, providerId: 'other-provider' } : null
        },
      }),
      getRoutingView: async () => base,
      getToken: async () => 'local-catalog-token',
    } as never)
    await assert.rejects(
      runner.submit('hi'),
      /catalog ticket does not match frozen model\/provider|ccb advisor/,
    )
    assert.equal(writes.filter((w) => w.includes('"type":"user"')).length, 0)

    _setModelCatalogClientForTests({
      configured: true,
      getView: async () => ccbCatalogView(),
      getRoutingView: async () => ccbCatalogView(),
      getToken: async () => 'local-catalog-token',
    } as never)
    await runner.submit('same-provider-ok')
    assert.ok(writes.some((w) => w.includes('"type":"user"')))
  })
})
