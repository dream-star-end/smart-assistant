/**
 * handleDelegateTask × engine-reported 委派计费:
 *   (a) codex/grok submit 收到 32-hex requestId
 *   (b) codex_billing 事件 live settle 一次且带 mode=delegate 归因
 *   (c) glm 委派不签 requestId
 *   (d) 委派失败时 journal 被 abandon
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/delegateEngineBillingAdmit.test.ts
 */
import assert from 'node:assert/strict'
import { after, afterEach, describe, it } from 'node:test'

import { Gateway, PerTurnDelegationGuard } from '../server.js'
import type { DelegateEngineBillingClient } from '../delegateEngineBilling.js'

const PARENT_KEY = 'agent:main:webchat:dm:wsess-engine-billing'
const REQUEST_ID = 'ab'.repeat(16)

const ENV_KEYS = ['OC_MODEL_AUTHORITY'] as const
const ORIG_ENV: Record<string, string | undefined> = {}
for (const k of ENV_KEYS) ORIG_ENV[k] = process.env[k]
function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (ORIG_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = ORIG_ENV[k]
  }
}
afterEach(() => {
  process.env.OC_MODEL_AUTHORITY = '0'
})
after(() => {
  restoreEnv()
})
process.env.OC_MODEL_AUTHORITY = '0'

const OFFICIAL_ROUTE = { kind: 'official_oauth', groupId: '3' }

function makeBillingClient(
  admitRoute: unknown = OFFICIAL_ROUTE,
  includeRoute = true,
): DelegateEngineBillingClient & {
  admits: unknown[]
  settles: unknown[]
  abandons: string[]
} {
  const admits: unknown[] = []
  const settles: unknown[] = []
  const abandons: string[] = []
  return {
    admits,
    settles,
    abandons,
    async admit(input) {
      admits.push(input)
      return {
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        ...(includeRoute ? { route: admitRoute } : {}),
        creditBudgetFen: 1000n,
      }
    },
    async settle(billing) {
      settles.push(billing)
    },
    async abandon(requestId) {
      abandons.push(requestId)
    },
  }
}

function makeGateway(opts?: {
  billing?: DelegateEngineBillingClient
  emitBilling?: boolean
  submitError?: Error
  hangSubmit?: boolean
}): any {
  const billing = opts?.billing ?? makeBillingClient()
  const agent = { id: 'main', provider: 'anthropic', model: 'glm-5.2' }
  const gw = Object.create(Gateway.prototype) as any
  gw._shuttingDown = false
  gw.clientsByPeer = new Map()
  gw.lastActiveChannel = new Map()
  gw._seenIdempotencyKeys = new Map()
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  gw._delegateEngineBilling = billing
  gw._bufferedGroup = undefined
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  gw.rateLimiter = { check: () => true }
  gw.router = { route: () => ({ sessionKey: PARENT_KEY, agent }) }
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
    agents: [
      agent,
      { id: 'coding-assistant', model: 'glm-5.3-zai' },
      { id: 'auditor', model: 'gpt-5.6-sol' },
    ],
  })
  gw._isIdempotencyDuplicate = () => false
  gw._markIdempotencyKey = () => {}
  gw._runLog = { start: () => ({}), complete: () => {} }
  gw._lastSubmitRequestId = 'UNSET'
  gw.sessions = {
    destroySession: async () => {},
    beginClientTurn: () => {},
    endClientTurn: () => {},
    getByKey: () => ({
      _teamModeTurn: true,
      _currentTurnUserText: '测试任务',
      sessionKey: PARENT_KEY,
      channel: 'webchat',
      peerId: 'wsess-engine-billing',
      agentId: 'main',
      userId: '1',
    }),
    getOrCreate: async () => {
      const session = {
        agentId: 'auditor',
        currentTurnStatus: null,
        runner: {
          interrupt: () => {},
          shutdown: () => {},
          waitForOutputDrain: async () => {},
          sendPermissionResponse: () => {},
          off: () => {},
          on: () => {},
        },
      }
      gw._session = session
      return session
    },
    submit: async (
      _session: unknown,
      _payload: string,
      onEvent: (e: any) => void,
      _effort?: string | null,
      _model?: string,
      requestId?: string,
      _traceId?: string,
      _conversationMode?: unknown,
      submitOpts?: {
        codexRoute?: unknown
        grokRoute?: unknown
        antigravityRoute?: unknown
      },
    ) => {
      gw._lastSubmitRequestId = requestId
      gw._lastSubmitOpts = submitOpts
      gw._submitOnEvent = onEvent
      if (opts?.submitError) throw opts.submitError
      if (opts?.hangSubmit) {
        await new Promise(() => {})
        return
      }
      if (opts?.emitBilling) {
        onEvent({
          kind: 'codex_billing',
          requestId,
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          status: 'success',
          durationMs: 11,
          usage: { input_tokens: 8, output_tokens: 3 },
          delegateAgentId: 'auditor',
          parentSessionId: 'wsess-engine-billing',
        })
      }
      onEvent({ kind: 'block', block: { kind: 'text', text: '子任务完成' } })
      onEvent({ kind: 'final', meta: { cost: 0, inputTokens: 1, outputTokens: 1, turn: 1 } })
    },
    bufferPendingAgentGroup: (_key: string, group: unknown) => {
      gw._bufferedGroup = group
      return true
    },
  }
  gw.deliver = () => {}
  return gw
}

async function delegate(
  gw: any,
  targetAgentId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const req: any = { method: 'POST', headers: {} }
  gw.readBody = async () => JSON.stringify(body)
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
  await gw.handleDelegateTask(req, res, targetAgentId)
  return { status, body: raw ? JSON.parse(raw) : {} }
}

function memberBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goal: '实现子任务',
    context: '上下文…',
    sourceAgent: 'main',
    parentSessionKey: PARENT_KEY,
    ...extra,
  }
}

describe('handleDelegateTask engine-reported billing', () => {
  it('(a) codex 委派 submit 收到 32-hex requestId', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(gw._lastSubmitRequestId, REQUEST_ID)
    assert.equal((billing.admits[0] as { engine: string }).engine, 'codex')
    assert.equal((billing.admits[0] as { model: string }).model, 'gpt-5.6-sol')
    assert.match(gw._lastSubmitRequestId, /^[0-9a-f]{32}$/)
  })

  it('(b) 收到 codex_billing 后 live settle 一次且带 delegate 归因', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing, emitBilling: true })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(billing.settles.length, 1)
    assert.equal(billing.abandons.length, 0)
    const settled = billing.settles[0] as {
      requestId: string
      delegateAgentId?: string
      parentSessionId?: string
      kind?: string
    }
    assert.equal(settled.requestId, REQUEST_ID)
    assert.equal(settled.delegateAgentId, 'auditor')
    assert.equal(settled.parentSessionId, 'wsess-engine-billing')
    assert.equal(settled.kind, undefined)
  })

  it('(c) CCB(deepseek) 委派仍不签 requestId、不调 admit', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    const r = await delegate(gw, 'coding-assistant', memberBody({ model: 'deepseek-v4-flash' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(gw._lastSubmitRequestId, undefined)
    assert.equal(billing.admits.length, 0)
    assert.equal(billing.settles.length, 0)
    assert.equal(billing.abandons.length, 0)
  })

  it('(d) 委派失败时 journal 被收口', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing, submitError: new Error('runner crashed') })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ok, false)
    assert.equal(billing.admits.length, 1)
    assert.equal(billing.settles.length, 0)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
  })

  it('(d) 超时未决不 abandon；父 tape 已 drain 后迟到帧仍 live settle 一次', async () => {
    const orig = {
      drain: process.env.OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS,
      shutdown: process.env.OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS,
      output: process.env.OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS,
      settle: process.env.OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS,
    }
    process.env.OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS = '0'
    process.env.OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS = '0'
    process.env.OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS = '0'
    process.env.OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS = '0'
    const billing = makeBillingClient()
    const gw = makeGateway({ billing, hangSubmit: true })
    gw._delegateTimeoutConfig = { idleTimeoutMs: 20, checkIntervalMs: 5 }
    try {
      const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.ok, false)
      assert.equal(billing.admits.length, 1)
      assert.equal(billing.abandons.length, 0, 'timeout must leave journal inflight')
      assert.equal(billing.settles.length, 0)
      // Parent turn already persisted+drained its tape: collector gone.
      gw._session._durableDelegateEngineBillings = undefined
      gw._bufferedGroup = undefined
      const onEvent = gw._submitOnEvent as (e: unknown) => void
      onEvent({
        kind: 'codex_billing',
        requestId: REQUEST_ID,
        engineSessionId: `oceng-${'b'.repeat(48)}`,
        status: 'success',
        durationMs: 9,
        usage: { input_tokens: 4, output_tokens: 2 },
        delegateAgentId: 'auditor',
        parentSessionId: 'wsess-engine-billing',
      })
      await Promise.resolve()
      assert.equal(billing.abandons.length, 0)
      assert.equal(billing.settles.length, 1)
      const settled = billing.settles[0] as {
        requestId: string
        delegateAgentId?: string
        kind?: string
      }
      assert.equal(settled.requestId, REQUEST_ID)
      assert.equal(settled.delegateAgentId, 'auditor')
      assert.equal(settled.kind, undefined)
    } finally {
      for (const [key, value] of Object.entries({
        OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS: orig.drain,
        OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS: orig.shutdown,
        OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS: orig.output,
        OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS: orig.settle,
      })) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('(e) codex 委派 submit 带 master 签发的 official_oauth provider route (OCV5-729)', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const route = gw._lastSubmitOpts?.codexRoute as Record<string, unknown> | undefined
    assert.ok(route, 'codexRoute must reach the runner')
    assert.equal(route.modelProvider, 'oc_chatgpt_official')
    assert.equal(route.baseUrl, 'http://127.0.0.1:18789/internal/v3/codex-relay/backend-api/codex')
    assert.equal(route.providerName, 'OpenAI (OpenClaude relay)')
    assert.equal(route.wireApi, 'responses')
    assert.equal(route.preferredAuthMethod, 'chatgpt')
    assert.equal(route.disableResponseStorage, true)
    assert.equal(route.requiresOpenaiAuth, true)
  })

  it('(f) api_relay admit 路由投影为带 token 的 loopback baseUrl (OCV5-729)', async () => {
    const token = 'cd'.repeat(32)
    const billing = makeBillingClient({
      kind: 'api_relay',
      token,
      modelProvider: 'openai-codex',
      providerName: 'relay',
      wireApi: 'responses',
      preferredAuthMethod: 'apikey',
      disableResponseStorage: true,
    })
    const gw = makeGateway({ billing })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const route = gw._lastSubmitOpts?.codexRoute as Record<string, unknown> | undefined
    assert.ok(route, 'codexRoute must reach the runner')
    assert.equal(route.modelProvider, 'openai-codex')
    assert.equal(
      route.baseUrl,
      `http://127.0.0.1:18789/internal/v3/codex-relay/route/${token}`,
    )
  })

  it('(g) codex 委派 admit 未签发 route 时 fail-closed，不创建 submit (OCV5-729)', async () => {
    const billing = makeBillingClient(undefined, false)
    const gw = makeGateway({ billing })
    const r = await delegate(gw, 'auditor', memberBody({ model: 'gpt-5.6-sol' }))
    assert.equal(r.status, 503, JSON.stringify(r.body))
    assert.match(String(r.body.error), /Codex 委派路由不可用/)
    assert.equal(gw._lastSubmitRequestId, 'UNSET', 'runner must not be submitted')
    assert.equal(gw._lastSubmitOpts, undefined)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
  })
})


// ── OCV5-738:委派到 antigravity 引擎必须有 master 签发的 relay route ──────────

const ANTIGRAVITY_MODEL = 'antigravity-gemini-4-neon'
const ANTIGRAVITY_ROUTE_TOKEN = 'ef'.repeat(32)
const ANTIGRAVITY_BASE_URL = `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${ANTIGRAVITY_ROUTE_TOKEN}`

function antigravityRoute(): Record<string, unknown> {
  return {
    baseUrl: ANTIGRAVITY_BASE_URL,
    routeToken: ANTIGRAVITY_ROUTE_TOKEN,
    accessToken: 'A'.repeat(48),
    accessTokenExpiresAt: '2026-11-05T00:00:00.000Z',
  }
}

describe('handleDelegateTask antigravity delegate route (OCV5-738)', () => {
  it('explicit calls keep the expert and exact platform model across CCB, Codex, Pi and AGY (no implicit second executor)', async () => {
    for (const [from, to, engine] of [
      ['gpt-6.3-astra', 'antigravity-gemini-4-hydrogen', 'antigravity'],
      ['gpt-6.2-sol', 'gpt-6.2-sol', 'codex'],
      ['deepseek-v4-flash', 'k3.1-pro', 'ccb'],
      ['antigravity-gemini-4-neon', 'antigravity-gemini-4-hydrogen', 'antigravity'],
      ['pi-gemini-4-hydrogen', 'pi-gemini-4-hydrogen', 'pi'],
      ['pi-gemini-4-hydrogen', 'antigravity-gemini-4-hydrogen', 'antigravity'],
      ['antigravity-gemini-4-hydrogen', 'pi-gemini-4-hydrogen', 'pi'],
    ] as const) {
      const billing = makeBillingClient()
      const gw = makeGateway({ billing })
      const parent = { ...gw.sessions.getByKey(), model: from }
      gw.sessions.getByKey = () => parent
      const spawned: unknown[] = []
      const create = gw.sessions.getOrCreate
      gw.sessions.getOrCreate = (opts: any) => {
        spawned.push([opts.agent.id, opts.agent.model])
        return create(opts)
      }
      gw._acquireDelegateAntigravityRoute = async () => ({
        ok: true, lease: { route: antigravityRoute(), routeToken: ANTIGRAVITY_ROUTE_TOKEN, release: async () => {} },
      })
      const r = await delegate(gw, 'coding-assistant', memberBody({ model: to }))
      assert.equal(r.status, 200, JSON.stringify([from, to, r.body]))
      assert.deepEqual(spawned, [['coding-assistant', to]])
      assert.equal(Boolean(gw._lastSubmitOpts?.antigravityRoute), engine === 'antigravity')
      assert.deepEqual(billing.admits.map((a: any) => [a.engine, a.model]),
        engine === 'codex' || engine === 'antigravity' ? [[engine, to]] : [])
      assert.equal(gw._activeDelegations, 0)
    }
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    const result = await delegate(gw, 'coding-assistant', memberBody({ model: 'antigravity-unavailable-fixture' }))
    assert.equal(result.status, 400)
    assert.equal(gw._lastSubmitRequestId, 'UNSET')
    assert.equal(billing.admits.length, 0)
  })

  it('personal duty exercises real root delegation: permit after route, denial abandons without a submit or stale lease', async () => {
    for (const admitted of [false,true]) {
      const billing = makeBillingClient()
      const gw = makeGateway({billing})
      let releases = 0
      let permit = 0
      let minted = false
      gw.sessions.getByKey = () => undefined
      gw._acquireDelegateAntigravityRoute = async () => {
        minted = true
        return {ok:true,lease:{route:antigravityRoute(),routeToken:ANTIGRAVITY_ROUTE_TOKEN,
          release:async()=>{ releases++ }}}
      }
      const result = await gw._runDelegateTask({
        targetAgentId:'main',sourceAgent:'cron',channel:'cron',goal:'核对证据',depth:0,
        sessionKey:'agent:main:cron:dm:office:1',model:ANTIGRAVITY_MODEL,delegationGuardOwnerKey:'assistant-duty:1',
        beforeSubmit(model: string) {
          permit++
          assert.ok(minted)
          assert.equal(model,ANTIGRAVITY_MODEL)
          return admitted
        },
      })
      assert.equal(permit,1,JSON.stringify(result))
      assert.equal(releases,1)
      assert.equal(gw._activeDelegations,0)
      assert.equal(billing.admits.length,1)
      if (admitted) {
        assert.equal(result.kind,'completed')
        assert.equal(result.ok,true)
        assert.equal(gw._lastSubmitOpts.antigravityRoute.routeToken,ANTIGRAVITY_ROUTE_TOKEN)
        assert.equal(billing.settles.length,1)
      } else {
        assert.equal(gw._lastSubmitRequestId,'UNSET')
        assert.equal(billing.abandons.length,1)
        assert.equal(billing.settles.length,0)
      }
    }
  })

  it('(h) submit opts 带 master 签发的 antigravityRoute,admit engine=antigravity', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    const releases: string[] = []
    let acquiredRequestId: string | undefined
    gw._acquireDelegateAntigravityRoute = async (args: { requestId: string }) => {
      acquiredRequestId = args.requestId
      return {
        ok: true,
        lease: {
          route: antigravityRoute(),
          routeToken: ANTIGRAVITY_ROUTE_TOKEN,
          release: async () => {
            releases.push('released')
          },
        },
      }
    }
    const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    // Route was requested for the admission master actually signed.
    assert.equal(acquiredRequestId, REQUEST_ID)
    assert.equal((billing.admits[0] as { engine: string }).engine, 'antigravity')
    const route = gw._lastSubmitOpts?.antigravityRoute as Record<string, unknown> | undefined
    assert.ok(route, 'antigravityRoute must reach the runner')
    assert.equal(route.routeToken, ANTIGRAVITY_ROUTE_TOKEN)
    assert.equal(route.baseUrl, ANTIGRAVITY_BASE_URL)
    assert.equal(route.accessToken, 'A'.repeat(48))
    assert.equal(route.accessTokenExpiresAt, '2026-11-05T00:00:00.000Z')
    // Terminal turn settled explicitly (adapter emits no billing frame) and the
    // route lease was released exactly once.
    assert.equal(billing.settles.length, 1)
    assert.equal((billing.settles[0] as { requestId: string }).requestId, REQUEST_ID)
    assert.equal((billing.settles[0] as { status: string }).status, 'success')
    assert.equal(billing.abandons.length, 0)
    assert.deepEqual(releases, ['released'])
  })

  it('(i) route 缺失 → 503,未 submit,abandon 恰好一次,名额释放恰好一次', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    let slotReleases = 0
    const proto = Gateway.prototype as any
    const origRelease = proto._releaseDelegateSlot
    proto._releaseDelegateSlot = function (this: unknown, ...args: unknown[]) {
      slotReleases += 1
      return origRelease.apply(this, args)
    }
    gw._acquireDelegateAntigravityRoute = async () => ({
      ok: false as const,
      httpStatus: 503,
      reason: 'ANTIGRAVITY_NO_ACCOUNT',
    })
    try {
      const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
      assert.equal(r.status, 503, JSON.stringify(r.body))
      assert.match(String(r.body.error), /Antigravity 委派暂不可用/)
      assert.equal(gw._lastSubmitRequestId, 'UNSET', 'runner must not be submitted')
      assert.equal(gw._lastSubmitOpts, undefined)
      assert.deepEqual(billing.abandons, [REQUEST_ID], 'abandon exactly once')
      assert.equal(slotReleases, 1, 'delegate slot released exactly once')
      assert.equal(gw._activeDelegations, 0)
    } finally {
      proto._releaseDelegateSlot = origRelease
    }
  })

  it('(j) master route 投影失败(非法 baseUrl)→ 503,abandon 一次,不 submit', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    gw._acquireDelegateAntigravityRoute = async () => ({
      ok: true as const,
      lease: {
        route: {
          ...antigravityRoute(),
          // Not the gateway loopback relay path: projection must reject it
          // rather than hand the runner an arbitrary endpoint.
          baseUrl: 'https://evil.example.com/internal/v5/antigravity-relay/route/x',
        },
        routeToken: ANTIGRAVITY_ROUTE_TOKEN,
        release: async () => {},
      },
    })
    const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
    assert.equal(r.status, 503, JSON.stringify(r.body))
    assert.equal(gw._lastSubmitRequestId, 'UNSET')
    assert.equal(gw._lastSubmitOpts, undefined)
    assert.deepEqual(billing.abandons, [REQUEST_ID])
  })

  it('(k) fail-closed 分支不留 admission lease 心跳(OCV5-729/738 审计遗留)', async () => {
    // The fail-closed returns must stop the background-lease heartbeat at the
    // same point the normal end path does. Each run gets a real interval (the
    // handle the SM claim would install) and we assert it is destroyed when
    // the handler has already answered 503.
    for (const kind of ['codex', 'antigravity'] as const) {
      const billing =
        kind === 'codex' ? makeBillingClient(undefined, false) : makeBillingClient()
      const gw = makeGateway({ billing })
      if (kind === 'antigravity') {
        gw._acquireDelegateAntigravityRoute = async () => ({
          ok: false as const,
          httpStatus: 503,
          reason: 'ANTIGRAVITY_NO_ACCOUNT',
        })
      }
      const intervals: Array<ReturnType<typeof setInterval>> = []
      const original = gw._runDelegateTask
      gw._runDelegateTask = async function (this: unknown, input: any) {
        const handle = setInterval(() => {}, 60_000)
        handle.unref()
        intervals.push(handle)
        input._leaseTimer = handle
        return original.call(this, input)
      }
      try {
        const r = await delegate(
          gw,
          'auditor',
          memberBody({
            model: kind === 'codex' ? 'gpt-5.6-sol' : ANTIGRAVITY_MODEL,
          }),
        )
        assert.equal(r.status, 503, `${kind}: ${JSON.stringify(r.body)}`)
        assert.equal(intervals.length, 1)
        assert.equal(
          (intervals[0] as unknown as { _destroyed?: boolean })._destroyed,
          true,
          `${kind} fail-closed must clear the lease heartbeat`,
        )
      } finally {
        gw._runDelegateTask = original
      }
    }
  })

  it('(l) 预算耗尽停止时消费 external_billing 权威 status=success 与 terminalCode，不免单 (Blocker 1)', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    gw._acquireDelegateAntigravityRoute = async () => ({
      ok: true as const,
      lease: {
        route: antigravityRoute(),
        routeToken: ANTIGRAVITY_ROUTE_TOKEN,
        release: async () => {},
      },
    })
    const origSubmit = gw.sessions.submit
    gw.sessions.submit = async (_s: unknown, _p: string, onEvent: (e: any) => void) => {
      onEvent({
        kind: 'external_billing',
        requestId: REQUEST_ID,
        status: 'success',
        terminalCode: 'ENGINE_ERROR',
      })
      onEvent({ kind: 'error', error: 'BUDGET_EXHAUSTED: turn exceeded precheck' })
      onEvent({ kind: 'final', meta: { cost: 0, inputTokens: 100, outputTokens: 50, turn: 1 } })
    }
    try {
      const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.ok, false)
      assert.equal(billing.settles.length, 1)
      assert.equal((billing.settles[0] as { status: string }).status, 'success')
      assert.equal((billing.settles[0] as { terminalCode?: string }).terminalCode, 'ENGINE_ERROR')
    } finally {
      gw.sessions.submit = origSubmit
    }
  })

  it('(m) session 初始化抛错时释放 antigravityRouteLease 并 abandon 账本 (Blocker 3)', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    let released = 0
    gw._acquireDelegateAntigravityRoute = async () => ({
      ok: true as const,
      lease: {
        route: antigravityRoute(),
        routeToken: ANTIGRAVITY_ROUTE_TOKEN,
        release: async () => {
          released += 1
        },
      },
    })
    const origGetOrCreate = gw.sessions.getOrCreate
    gw.sessions.getOrCreate = async () => {
      throw new Error('session init failed')
    }
    try {
      const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
      assert.equal(r.status, 500)
      assert.equal(released, 1, 'antigravityRouteLease must be released on session init error')
      assert.deepEqual(billing.abandons, [REQUEST_ID])
    } finally {
      gw.sessions.getOrCreate = origGetOrCreate
    }
  })

  it('(n) 409 ALREADY_MINTED (alreadyMinted: true) 绝不 abandon winner 的共享账本，仍释放 slot/leaseTimer/quota (OCV5-897 B4)', async () => {
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    gw._acquireDelegateAntigravityRoute = async () => ({
      ok: false as const,
      httpStatus: 503,
      reason: '该委派已申请过 Antigravity route,不能重复铸造',
      alreadyMinted: true as const,
    })
    const intervals: Array<ReturnType<typeof setInterval>> = []
    const original = gw._runDelegateTask
    gw._runDelegateTask = async function (this: unknown, input: any) {
      const handle = setInterval(() => {}, 60_000)
      handle.unref()
      intervals.push(handle)
      input._leaseTimer = handle
      return original.call(this, input)
    }
    try {
      const r = await delegate(gw, 'auditor', memberBody({ model: ANTIGRAVITY_MODEL }))
      assert.equal(r.status, 503, JSON.stringify(r.body))
      assert.equal(gw._lastSubmitRequestId, 'UNSET', 'must not submit runner')
      assert.deepEqual(billing.abandons, [], 'alreadyMinted must NEVER abandon winner admission')
      assert.equal(gw._activeDelegations, 0, 'delegate slot must be released')
      assert.equal(
        (intervals[0] as unknown as { _destroyed?: boolean })?._destroyed,
        true,
        'lease heartbeat timer must be cleared',
      )
    } finally {
      gw._runDelegateTask = original
    }
  })

  it('(o) 取消竞态下 409 ALREADY_MINTED + taskboardControl.signal.aborted 绝不 abandon 共享账本 (OCV5-897 B4)', async () => {
    const { TaskboardRunControl } = await import('../taskboard/runControl.js')
    const billing = makeBillingClient()
    const gw = makeGateway({ billing })
    gw.sessions.interrupt = () => false
    const control = new TaskboardRunControl(
      'run-b4',
      'ticket-b4',
      'owner-b4',
      'agent:auditor:taskboard:ticket-b4:s1:run-b4',
    )
    gw._acquireDelegateAntigravityRoute = async () => {
      control.requestStop()
      return {
        ok: false as const,
        httpStatus: 503,
        reason: '该委派已申请过 Antigravity route,不能重复铸造',
        alreadyMinted: true as const,
      }
    }
    const r = await gw._runDelegateTask({
      targetAgentId: 'auditor',
      goal: 'cancelled during 409 ALREADY_MINTED',
      sourceAgent: 'main',
      model: ANTIGRAVITY_MODEL,
      sessionKey: control.rootSessionKey,
      taskboardControl: control,
    })
    assert.equal(r.kind, 'rejected')
    assert.equal(r.httpStatus, 409)
    assert.match(String(r.message), /USER_CANCELLED/)
    assert.equal(gw._lastSubmitRequestId, 'UNSET')
    assert.deepEqual(billing.abandons, [], 'aborted + alreadyMinted must NEVER abandon winner admission')
    assert.equal(gw._activeDelegations, 0)
  })

  it('(p) OCV5-935 P1-5: OC_DELEGATE_SM=1 持续有进展的任务跨 >2881 拍 (>12h) 不被中断，而真实无进展 (>480 拍) 或 casHeartbeat 失权正常中断', async () => {
    const prevSm = process.env.OC_DELEGATE_SM
    process.env.OC_DELEGATE_SM = '1'
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval

    const runScenario = async (mode: 'active_past_2881' | 'idle_cap_481' | 'fence_lost') => {
      let capturedTick: (() => void) | null = null
      let cleared = false
      const fakeHandle = { unref: () => fakeHandle } as unknown as ReturnType<typeof setInterval>
      globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number) => {
        if (ms === 15_000) {
          capturedTick = () => { if (!cleared) fn() }
          return fakeHandle
        }
        return realSetInterval(fn, ms)
      }) as typeof setInterval
      globalThis.clearInterval = ((h?: ReturnType<typeof setInterval>) => {
        if (h === fakeHandle) { cleared = true; return }
        realClearInterval(h)
      }) as typeof clearInterval

      const interruptedKeys: string[] = []
      let heartbeatCalls = 0
      let fenceAlive = true
      const billing = makeBillingClient()
      const gw = makeGateway({ billing })
      gw.sessions.interrupt = (key: string) => {
        interruptedKeys.push(key)
        return true
      }
      gw._delegateJobs = {
        claimQueued: () => ({ ok: true, claimToken: 'ctok-1', fencingEpoch: 1 }),
        casHeartbeat: () => {
          heartbeatCalls += 1
          return fenceAlive
        },
        snapshotOf: () => ({
          id: 'dlgjob-p15',
          state: 'running',
          traceId: '1'.repeat(32),
          parentTraceId: '2'.repeat(32),
          claimToken: 'ctok-1',
          fencingEpoch: 1,
        }),
        recordRuntimeEvent: () => {},
        completeRunning: () => true,
        failRunning: () => true,
      }
      gw.sessions.submit = async (_s: unknown, _p: string, onEvent: (e: any) => void) => {
        assert.ok(capturedTick, 'expected OC_DELEGATE_SM=1 15s lease heartbeat timer')
        if (mode === 'active_past_2881') {
          for (let beat = 1; beat <= 2900; beat++) {
            if (beat % 200 === 0) onEvent({ kind: 'block', block: { kind: 'text', text: '.' } })
            capturedTick()
          }
        } else if (mode === 'idle_cap_481') {
          for (let beat = 1; beat <= 485; beat++) capturedTick()
        } else {
          capturedTick()
          fenceAlive = false
          capturedTick()
        }
        onEvent({
          kind: 'codex_billing',
          requestId: REQUEST_ID,
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          model: 'gpt-5.6-sol',
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
        })
        onEvent({ kind: 'final', text: 'done', meta: { cost: 0, inputTokens: 10, outputTokens: 5, turn: 1 } })
      }

      try {
        await gw._runDelegateTask({
          targetAgentId: 'auditor',
          goal: `p15-${mode}`,
          sourceAgent: 'main',
          model: 'gpt-5.6-sol',
          sessionKey: `agent:auditor:delegate:p15-${mode}`,
          backgroundJobId: 'dlgjob-p15',
        })
      } finally {
        globalThis.setInterval = realSetInterval
        globalThis.clearInterval = realClearInterval
      }
      return { interruptedKeys, heartbeatCalls, cleared }
    }

    try {
      const active = await runScenario('active_past_2881')
      assert.deepEqual(active.interruptedKeys, [], 'healthy active task must NOT be interrupted past 2880 beats (>12h)')
      assert.equal(active.heartbeatCalls, 2900)

      const idle = await runScenario('idle_cap_481')
      assert.deepEqual(idle.interruptedKeys, ['agent:auditor:delegate:p15-idle_cap_481'])
      assert.equal(idle.heartbeatCalls, 480)
      assert.equal(idle.cleared, true)

      const unfenced = await runScenario('fence_lost')
      assert.deepEqual(unfenced.interruptedKeys, ['agent:auditor:delegate:p15-fence_lost'])
      assert.equal(unfenced.heartbeatCalls, 2)
      assert.equal(unfenced.cleared, true)
    } finally {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
      if (prevSm === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_SM')
      else process.env.OC_DELEGATE_SM = prevSm
    }
  })
})
