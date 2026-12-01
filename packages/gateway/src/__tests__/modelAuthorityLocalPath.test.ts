/**
 * 模型权威批次 · BLOCKER-2 —— **本地路径(无 envelope)消费 catalog 投影**。
 *
 * 修的是什么:在此之前 `getLocalCatalogView()` 在生产代码里**没有任何消费者** —— catalog
 * client 只被用来给 CCB submit 生成 `local_catalog` header,而 cron / synthetic / delegate /
 * wechat / prewarm 这些**不经 bridge 签发 authority** 的 runner 创建入口,仍然按容器镜像里
 * baked 的两张表(ALLOWED_INBOUND_MODELS / MODEL_ENGINE_MAP)判定 engine 与可用性。
 * 后果:catalog 一改(新模型 / engine 迁移 / disable / 撤销授权),容器不知道 —— codex
 * delegate 照样 spawn(不进 CCB egress fence = 计费旁路),disabled 模型照样跑。
 *
 * 本文件锁住修复后的六条语义(与任务清单 ①-⑥ 一一对应):
 *   ① flag 未开 → 本地路径**零变化**(不查 catalog、不打网络,仍走 baked);
 *   ② flag 开 + catalog 可用 → canonicalize / 可用性 / engine **全取投影**
 *      (alias 归一;engine 与 baked 相反时以投影为准;不在投影的模型拒);
 *   ③ flag 开 + catalog 不可用 → **拒新 turn**(结构化 MODEL_CATALOG_UNAVAILABLE,无 baked 回落);
 *   ④ codex delegate → `DELEGATE_CODEX_UNSUPPORTED`,且**在创建 runner 之前**返回(未 spawn);
 *   ⑤ provider pin(codex-native agent)的本地 turn → 同 ④;
 *   ⑥ cron/synthetic 的 codex 意图 → **仍降级为非 codex**(既有语义不破)。
 *
 * 外加**背板**(完整性证明):flag 开 + 无任何 master 权威 → `resolveEngine` fail-closed 抛
 * ModelAuthorityRequiredError。createEngine 的唯一调用者是 SessionManager.getOrCreate,
 * 而 getOrCreate 必过 resolveEngine —— 所以"漏了某个 runner 创建入口"不会静默回落 baked,
 * 会在第一个 turn 就炸出来(测试 backstop_* 用例)。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/modelAuthorityLocalPath.test.ts
 */

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'

// side-effect:注册真 'ccb' / 'codex' factory(与 sessionManager 同一条注册路径)。
import { CcbAdapter } from '../engine/ccbAdapter.js'
import { CodexAdapter } from '../engine/codexAdapter.js'
import {
  type EngineCreateOpts,
  ModelAuthorityRequiredError,
  registerEngine,
  resolveEngine,
} from '../engine/registry.js'
import {
  type LocalCatalogView,
  ModelCatalogClient,
  ModelCatalogUnavailableError,
  _setModelCatalogClientForTests,
  parseCatalogResponse,
} from '../modelCatalogClient.js'
import {
  Gateway,
  MEMBER_DELEGATIONS_PER_TURN_DEFAULT,
  PerTurnDelegationGuard,
  assertKnownExplicitDelegateModel,
  decideLocalExecution,
  localExecutionOverride,
  resolveLocalExecutionIfEnforced,
} from '../server.js'
import { SessionManager } from '../sessionManager.js'
import { resolveTurnRuntime } from '../subprocessSpawnConfig.js'
import { CREDIT_EXHAUSTED_DETAIL, CreditBudgetGuard } from '../creditExhaustion.js'
import { _setPlatformPricingLookupForTests } from '../usageCost.js'

// ── 投影脚手架 ───────────────────────────────────────────────────────────────

const MASTER_ENV = {
  OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.invalid:18791',
  OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.1.deadbeef',
} as NodeJS.ProcessEnv

/** flag 开(托管)。 */
const ON = { ...MASTER_ENV, OC_MODEL_AUTHORITY: '1' } as NodeJS.ProcessEnv
/** flag 未开(个人版 / 过渡期)。 */
const OFF = { ...MASTER_ENV } as NodeJS.ProcessEnv

function row(
  model_id: string,
  engine: 'ccb' | 'codex' | 'grok' | 'cursor' | 'zcode' | 'antigravity',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model_id,
    display_name: model_id,
    engine,
    provider_id: engine === 'ccb' ? 'ark' : engine,
    context_window: 200_000,
    supported_efforts: ['high'],
    supports_vision: false,
    capability_zero: engine === 'ccb',
    supports_thinking: engine === 'ccb',
    default_effort: 'high',
    ...extra,
  }
}

function view(
  models: Array<Record<string, unknown>>,
  aliases?: Record<string, string>,
): LocalCatalogView {
  return parseCatalogResponse({
    models,
    projection_revision: 'proj-1',
    security_epoch: '7',
    ...(aliases ? { aliases } : {}),
  })
}

/** 该 uid 的常规投影:glm-5.2(ccb)+ deepseek-v4-flash(ccb 兜底)+ gpt-5.6-sol(codex)。 */
function normalView(): LocalCatalogView {
  return view([row('glm-5.2', 'ccb'), row('deepseek-v4-flash', 'ccb'), row('gpt-5.6-sol', 'codex')], {
    'glm-latest': 'glm-5.2',
  })
}

const AGENT: Pick<AgentDef, 'id' | 'model' | 'provider'> = { id: 'main', model: 'glm-5.2' }
const CODEX_PINNED: Pick<AgentDef, 'id' | 'model' | 'provider'> = {
  id: 'codex-leader',
  model: 'gpt-5.6-sol',
  provider: 'codex-native',
}

/** undici 桩:catalog + epoch 端点。`fail:true` → 网络不可达(master 不可达)。 */
function fetcherFor(body: unknown, opts: { fail?: boolean; calls?: string[] } = {}) {
  return (async (url: string): Promise<any> => {
    opts.calls?.push(String(url))
    if (opts.fail) throw new Error('ECONNREFUSED')
    const text = url.includes('epoch') ? JSON.stringify({ epoch: '7' }) : JSON.stringify(body)
    return {
      statusCode: 200,
      body: (async function* () {
        yield Buffer.from(text, 'utf8')
      })(),
    }
  }) as any
}

function installCatalog(
  opts: {
    fail?: boolean
    calls?: string[]
    extraModels?: Array<Record<string, unknown>>
    aliases?: Record<string, string>
    agentCostOverrides?: Record<string, string>
  } = {},
): void {
  _setModelCatalogClientForTests(
    new ModelCatalogClient({
      env: MASTER_ENV,
      lkgPath: `/tmp/oc-lp-lkg-${Math.random().toString(36).slice(2)}.json`,
      fetcher: fetcherFor(
        {
          models: [
            row('glm-5.2', 'ccb'),
            row('deepseek-v4-flash', 'ccb'),
            row('gpt-5.6-sol', 'codex'),
            ...(opts.extraModels ?? []),
          ],
          projection_revision: 'proj-1',
          security_epoch: '7',
          aliases: { 'glm-latest': 'glm-5.2', ...(opts.aliases ?? {}) },
          ...(opts.agentCostOverrides ? { agent_cost_overrides: opts.agentCostOverrides } : {}),
        },
        opts,
      ),
    }),
  )
}

afterEach(() => {
  _setModelCatalogClientForTests(null)
  _setPlatformPricingLookupForTests(null)
})

/** flag env 还原(Reflect.deleteProperty:biome performance/noDelete)。 */
function restoreFlag(prev: string | undefined): void {
  if (prev === undefined) Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
  else process.env.OC_MODEL_AUTHORITY = prev
}

// ── ① flag 未开 → 零变化(连网络都不许打)───────────────────────────────────

describe('① flag 未开 → 本地路径零变化', () => {
  test('assertKnownExplicitDelegateModel:未知 slug 拒,合法 slug 与 inherit 通过', () => {
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel(undefined))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel(''))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('grok-build'))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('glm-5.3-zai'))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('cursor-grok-4.6-high-fast'))
    assert.doesNotThrow(() => assertKnownExplicitDelegateModel('cursor-grok-4.6-high'))
    assert.throws(
      () => assertKnownExplicitDelegateModel('definitely-not-a-model'),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_MODEL_UNKNOWN',
    )
    assert.throws(
      () => assertKnownExplicitDelegateModel('grok-4.6-fast'),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_MODEL_UNKNOWN',
    )
  })

  test('flag 未开 + 显式未知型号:resolveLocalExecutionIfEnforced 抛 DELEGATE_MODEL_UNKNOWN,不查 catalog', async () => {
    _setModelCatalogClientForTests({
      getView: () => {
        throw new Error('catalog must NOT be consulted while OC_MODEL_AUTHORITY is unset')
      },
    } as any)
    await assert.rejects(
      () =>
        resolveLocalExecutionIfEnforced({
          agent: AGENT,
          kind: 'turn',
          model: 'definitely-not-a-model',
          defaultModel: 'glm-5.2',
          env: OFF,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_MODEL_UNKNOWN',
    )
    const inherited = await resolveLocalExecutionIfEnforced({
      agent: AGENT,
      kind: 'turn',
      defaultModel: 'glm-5.2',
      env: OFF,
    })
    assert.equal(inherited, undefined)
  })

  test('resolveLocalExecutionIfEnforced 返回 undefined,且**完全不碰 catalog client**', async () => {
    // 单例装成"一碰就炸":证明 flag 未开时本地路径根本不查投影(不是"查了但忽略")。
    _setModelCatalogClientForTests({
      getView: () => {
        throw new Error('catalog must NOT be consulted while OC_MODEL_AUTHORITY is unset')
      },
    } as any)
    const decision = await resolveLocalExecutionIfEnforced({
      agent: AGENT,
      kind: 'synthetic',
      defaultModel: 'glm-5.2',
      env: OFF,
    })
    assert.equal(decision, undefined)
    // getOrCreate 的执行覆盖为空对象 → 展开后逐字等于改造前的入参。
    assert.deepEqual(localExecutionOverride(decision), {})
  })

  test('resolveEngine 无 requireAuthority → baked 判定不变(codex 系模型仍判 codex)', () => {
    assert.equal(resolveEngine('gpt-5.6-sol', { id: 'main' }), 'codex')
    assert.equal(resolveEngine('glm-5.2', { id: 'main' }), 'ccb')
    assert.equal(resolveEngine(undefined, CODEX_PINNED as AgentDef), 'codex')
  })

  test('getOrCreate 无 authority + flag 未开 → 照常创建 runner(baked engine)', async () => {
    const sm = new SessionManager(makeConfig())
    const session = await sm.getOrCreate({
      sessionKey: 'agent:main:cron:dm:flagoff',
      agent: { id: 'main', model: 'glm-5.2' } as AgentDef,
      channel: 'cron',
      peerId: 'flagoff',
    })
    assert.equal(session.providerTag, 'ccb')
    assert.equal(session.model, 'glm-5.2')
  })
})

// ── ② flag 开 + catalog 可用 → 判定全取投影 ─────────────────────────────────

describe('② flag 开 + catalog 可用 → engine/model 取投影', () => {
  test('alias 归一:frame/agent 用 alias → canonicalModel 落 canonical id', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: AGENT,
      model: 'glm-latest',
      kind: 'turn',
    })
    assert.equal(d.canonicalModel, 'glm-5.2')
    assert.equal(d.engine, 'ccb')
  })

  test('engine **取自投影**,与 baked MODEL_ENGINE_MAP 相反时以投影为准(两个方向)', () => {
    // 方向 A:baked 认为 gpt-5.6-sol 是 codex,投影说它是 ccb → 判 ccb(不查 baked)。
    const asCcb = decideLocalExecution({
      view: view([row('gpt-5.6-sol', 'ccb')]),
      agent: { id: 'main', model: 'gpt-5.6-sol' },
      kind: 'turn',
    })
    assert.equal(asCcb.engine, 'ccb', 'baked 说 codex,投影说 ccb → 取投影')
    assert.equal(resolveEngine('gpt-5.6-sol', { id: 'main' }), 'codex', 'baked 本身仍是 codex')

    // 方向 B:baked 不认识的 codex 模型(catalog 新 active)→ 投影说 codex → 本地 turn 拒。
    assert.throws(
      () =>
        decideLocalExecution({
          view: view([row('brand-new-codex', 'codex')]),
          agent: { id: 'main', model: 'brand-new-codex' },
          kind: 'turn',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
    assert.equal(resolveEngine('brand-new-codex', { id: 'main' }), 'ccb', 'baked 会误判成 ccb')
  })

  test('disabled / 未授权模型(不在投影)→ 按多级 route 逐级兜底', () => {
    // glm / MiniMax 都不在投影，route 末级 deepseek-v4-flash 可用。
    const routed = decideLocalExecution({
      view: view([row('deepseek-v4-flash', 'ccb')]),
      agent: { id: 'x', model: 'retired-model' },
      defaultModel: 'missing-default',
      kind: 'turn',
    })
    assert.equal(routed.canonicalModel, 'deepseek-v4-flash')

    // 全 route 都不在投影 → 保持结构化 MODEL_NOT_AVAILABLE。
    assert.throws(
      () =>
        decideLocalExecution({
          view: view([]),
          agent: { id: 'x', model: 'glm-5.2' },
          defaultModel: 'glm-5.2',
          kind: 'turn',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'MODEL_NOT_AVAILABLE',
    )
  })

  test('provider unavailable 会跳过 agent/default 与 route 前级，选择下一可用模型', () => {
    const d = decideLocalExecution({
      view: view([
        row('glm-5.2', 'ccb', { available: false }),
        row('MiniMax-M3', 'ccb'),
        row('deepseek-v4-pro', 'ccb'),
      ]),
      agent: { id: 'research-assistant', model: 'deepseek-v4-pro' },
      defaultModel: 'glm-5.2',
      kind: 'turn',
    })
    // 无显式 --model 时，agent 自身 deepseek 仍可用。
    assert.equal(d.canonicalModel, 'deepseek-v4-pro')
  })

  test('DELEGATE_MODEL_UNKNOWN 附可路由近邻候选(gpt-6 → gpt-6-astra),不列不可用型号', () => {
    const v = view([
      row('glm-5.2', 'ccb'),
      row('gpt-6-astra', 'codex'),
      row('gpt-6-astra-1m', 'codex'),
      { ...row('gpt-6-hidden', 'codex'), available: false },
    ])
    assert.throws(
      () =>
        decideLocalExecution({ view: v, agent: AGENT, model: 'gpt-6', defaultModel: 'glm-5.2', kind: 'turn' }),
      (err: unknown) => {
        const e = err as { code?: string; message: string }
        assert.equal(e.code, 'DELEGATE_MODEL_UNKNOWN')
        assert.match(e.message, /你是不是想填: 'gpt-6-astra' \/ 'gpt-6-astra-1m'/)
        assert.doesNotMatch(e.message, /gpt-6-hidden/)
        assert.match(e.message, /不要猜或截短/)
        return true
      },
    )
    // 没有近邻 → 引导看「委派可用型号」段,不给假候选
    assert.throws(
      () =>
        decideLocalExecution({ view: v, agent: AGENT, model: 'claude-opus-9', defaultModel: 'glm-5.2', kind: 'turn' }),
      (err: unknown) => {
        const e = err as { message: string }
        assert.match(e.message, /「委派可用型号」/)
        assert.doesNotMatch(e.message, /你是不是想填/)
        return true
      },
    )
  })

  test('explicit unknown slug is DELEGATE_MODEL_UNKNOWN and does not inherit', () => {
    assert.throws(
      () =>
        decideLocalExecution({
          view: view([row('glm-5.2', 'ccb'), row('deepseek-v4-flash', 'ccb')]),
          agent: { id: 'main', model: 'glm-5.2' },
          model: 'definitely-not-a-model',
          defaultModel: 'glm-5.2',
          kind: 'turn',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_MODEL_UNKNOWN',
    )
    const inherited = decideLocalExecution({
      view: view([row('glm-5.2', 'ccb')]),
      agent: { id: 'main', model: 'stale-agent-model' },
      defaultModel: 'glm-5.2',
      kind: 'turn',
    })
    assert.equal(inherited.canonicalModel, 'glm-5.2')
  })

  test('agent 默认也不可用时按 DeepSeek Flash → glm → MiniMax 多级路由(2026-10-20 Z.AI 不可用后 DeepSeek 居首)', () => {
    const d = decideLocalExecution({
      view: view([
        row('glm-5.2', 'ccb', { available: false }),
        row('MiniMax-M3', 'ccb'),
        row('deepseek-v4-pro', 'ccb', { available: false }),
        row('deepseek-v4-flash', 'ccb'),
      ]),
      agent: { id: 'research-assistant', model: 'deepseek-v4-pro' },
      defaultModel: 'glm-5.2',
      kind: 'turn',
    })
    assert.equal(d.canonicalModel, 'deepseek-v4-flash')
  })

  test('测试账号投影没有 deepseek-v4-pro 时自动跳过，其他模型仍可路由', () => {
    const d = decideLocalExecution({
      view: view([
        row('glm-5.2', 'ccb', { available: false }),
        row('MiniMax-M3', 'ccb', { available: false }),
        row('deepseek-v4-flash', 'ccb'),
      ]),
      agent: { id: 'research-assistant', model: 'deepseek-v4-pro' },
      defaultModel: 'glm-5.2',
      kind: 'turn',
    })
    assert.equal(d.canonicalModel, 'deepseek-v4-flash')
  })

  test('端到端:flag 开 → resolveLocalExecutionIfEnforced 真的去拉投影并按投影判定', async () => {
    const calls: string[] = []
    installCatalog({ calls })
    const d = await resolveLocalExecutionIfEnforced({
      agent: { id: 'main', model: 'glm-latest' },
      kind: 'turn',
      defaultModel: 'glm-5.2',
      env: ON,
    })
    assert.equal(d?.canonicalModel, 'glm-5.2')
    assert.equal(d?.engine, 'ccb')
    assert.ok(
      calls.some((u) => u.includes('/internal/v3/model-catalog')),
      '必须真的打了投影端点',
    )
    assert.deepEqual(localExecutionOverride(d), {
      model: 'glm-5.2',
      executionAuthority: {
        canonicalModel: 'glm-5.2',
        engine: 'ccb',
        supportsVision: false,
        source: 'local_catalog',
      },
    })
  })
})

// ── ③ flag 开 + catalog 不可用 → 拒新 turn ─────────────────────────────────

describe('③ flag 开 + catalog 不可用 → 拒新 turn(无 baked 回落)', () => {
  test('master 不可达 + 无 LKG → ModelCatalogUnavailableError(code=MODEL_CATALOG_UNAVAILABLE)', async () => {
    installCatalog({ fail: true })
    await assert.rejects(
      resolveLocalExecutionIfEnforced({
        agent: AGENT,
        kind: 'synthetic',
        defaultModel: 'glm-5.2',
        env: ON,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelCatalogUnavailableError)
        assert.equal((err as ModelCatalogUnavailableError).code, 'MODEL_CATALOG_UNAVAILABLE')
        return true
      },
    )
  })

  test('backstop:flag 开 + 无 authority → resolveEngine fail-closed(**不回落 baked**)', () => {
    assert.throws(
      () => resolveEngine('glm-5.2', { id: 'main' }, undefined, { requireAuthority: true }),
      ModelAuthorityRequiredError,
    )
    // codex-native 硬 pin 也不能绕过门 0(否则漏接 catalog 的入口能继续 spawn codex)。
    assert.throws(
      () =>
        resolveEngine(undefined, CODEX_PINNED as AgentDef, undefined, { requireAuthority: true }),
      ModelAuthorityRequiredError,
    )
    // 有权威(catalog 投影 or 签名 descriptor)→ 正常判定。
    assert.equal(
      resolveEngine(
        'glm-5.2',
        { id: 'main' },
        { canonicalModel: 'glm-5.2', engine: 'ccb' },
        { requireAuthority: true },
      ),
      'ccb',
    )
  })

  test('backstop:getOrCreate(flag 开 + 无 authority)→ 抛且**未创建任何 runner**', async () => {
    const spawned = countingEngines()
    const prev = process.env.OC_MODEL_AUTHORITY
    process.env.OC_MODEL_AUTHORITY = '1'
    try {
      const sm = new SessionManager(makeConfig())
      await assert.rejects(
        sm.getOrCreate({
          sessionKey: 'agent:main:cron:dm:backstop',
          agent: { id: 'main', model: 'glm-5.2' } as AgentDef,
          channel: 'cron',
          peerId: 'backstop',
        }),
        ModelAuthorityRequiredError,
      )
      assert.equal(spawned.count, 0, '判定失败必须先于 createEngine —— 一个 runner 都不许起')
      assert.equal(sm.getByKey('agent:main:cron:dm:backstop'), undefined)
    } finally {
      restoreFlag(prev)
      spawned.restore()
    }
  })

  test('flag 开 + catalog 投影在场 → getOrCreate 正常创建(engine 取投影)', async () => {
    const prev = process.env.OC_MODEL_AUTHORITY
    process.env.OC_MODEL_AUTHORITY = '1'
    try {
      const sm = new SessionManager(makeConfig())
      const session = await sm.getOrCreate({
        sessionKey: 'agent:main:cron:dm:withproj',
        agent: { id: 'main', model: 'glm-5.2' } as AgentDef,
        channel: 'cron',
        peerId: 'withproj',
        ...localExecutionOverride({ canonicalModel: 'deepseek-v4-pro', engine: 'ccb', supportsVision: false }),
      })
      assert.equal(session.providerTag, 'ccb')
      assert.equal(session.model, 'deepseek-v4-pro', 'model 取投影的 canonicalModel')
    } finally {
      restoreFlag(prev)
    }
  })
})

// ── ④/⑤ codex delegate + provider pin → 结构化错误,创建 runner 之前 ─────────

describe('④⑤ codex delegate / provider pin 的本地 turn → DELEGATE_CODEX_UNSUPPORTED', () => {
  test('codex 模型的 delegate(kind=turn)→ 结构化拒,不降级、不换模型', () => {
    assert.throws(
      () =>
        decideLocalExecution({
          view: normalView(),
          agent: { id: 'member', model: 'gpt-5.6-sol' },
          kind: 'turn',
        }),
      (err: unknown) => {
        assert.equal((err as { code?: string })?.code, 'DELEGATE_CODEX_UNSUPPORTED')
        return true
      },
    )
  })

  test('provider pin(codex-native)的本地 turn → 结构化拒(换模型救不了 pin)', () => {
    assert.throws(
      () => decideLocalExecution({ view: normalView(), agent: CODEX_PINNED, kind: 'turn' }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
  })

  test('豁免门开(OC_SELFHOST_ENGINE_LOCAL_TURNS=1):kind=turn 的 codex 意图放行,不降级', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: { id: 'member', model: 'gpt-5.6-sol' },
      kind: 'turn',
      env: { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' } as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'codex')
    assert.equal(d.canonicalModel, 'gpt-5.6-sol')
    assert.equal(d.downgradedFrom, undefined, '放行不是降级')
  })

  test('豁免门开:codex-native pin 的本地 turn 同样放行(单租户知情豁免)', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: CODEX_PINNED,
      kind: 'turn',
      env: { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' } as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'codex')
  })

  test('豁免门只影响 kind=turn:synthetic 的 codex 意图仍降级', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: { id: 'main', model: 'gpt-5.6-sol' },
      kind: 'synthetic',
      env: { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' } as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'ccb')
    assert.equal(d.canonicalModel, 'deepseek-v4-flash')
  })

  test('prewarm 不套 codex 真值表(不是 turn:不执行/不计费),engine 仍取投影', () => {
    const d = decideLocalExecution({ view: normalView(), agent: CODEX_PINNED, kind: 'prewarm' })
    assert.equal(d.engine, 'codex')
    assert.equal(d.canonicalModel, 'gpt-5.6-sol')
  })

  for (const code of [
    'DELEGATE_CODEX_UNSUPPORTED',
    'DELEGATE_MODEL_UNKNOWN',
    'DELEGATE_MODEL_FAMILY_NOT_ALLOWED',
    'MODEL_NOT_AVAILABLE',
    'MODEL_CATALOG_UNAVAILABLE',
  ]) {
    test(`preflight quota: ${code} leaves all member attempts available`, async () => {
      const prev = process.env.OC_MODEL_AUTHORITY
      const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
      const prevMemberLimit = process.env.OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN
      process.env.OC_MODEL_AUTHORITY = '1'
      Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      Reflect.deleteProperty(process.env, 'OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN')
      try {
        if (code === 'MODEL_NOT_AVAILABLE') {
          _setModelCatalogClientForTests({ getRoutingView: async () => view([]) } as any)
        } else {
          installCatalog({
            fail: code === 'MODEL_CATALOG_UNAVAILABLE',
            extraModels: [row('cursor-grok-4.6-high', 'cursor')],
          })
        }
        const gw = makeDelegateGateway()
        const parentSessionKey = 'agent:main:webchat:dm:preflight-quota'
        const model =
          code === 'DELEGATE_CODEX_UNSUPPORTED'
            ? 'cursor-grok-4.6-high'
            : code === 'DELEGATE_MODEL_UNKNOWN'
              ? 'missing-model'
              : code === 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED'
                ? 'glm-5.2'
                : undefined
        for (let i = 0; i < MEMBER_DELEGATIONS_PER_TURN_DEFAULT + 1; i++) {
          const rejected = await runDelegate(gw, 'coding-assistant', {
            goal: 'preflight reject', sourceAgent: 'main', parentSessionKey, model,
          })
          assert.equal(rejected.body.code, code, JSON.stringify(rejected))
          assert.notEqual(rejected.status, 429)
        }
        assert.equal(gw.sessions.getOrCreateCalls, 0)
        installCatalog()
        for (let i = 0; i < MEMBER_DELEGATIONS_PER_TURN_DEFAULT; i++) {
          const accepted = await runDelegate(gw, 'coding-assistant', {
            goal: 'valid member', sourceAgent: 'main', parentSessionKey, model: 'deepseek-v4-flash',
          })
          assert.equal(accepted.status, 200, JSON.stringify(accepted))
        }
        assert.equal(gw.sessions.getOrCreateCalls, MEMBER_DELEGATIONS_PER_TURN_DEFAULT)
        const blocked = await runDelegate(gw, 'coding-assistant', {
          goal: 'over-limit real attempt', sourceAgent: 'main', parentSessionKey, model: 'deepseek-v4-flash',
        })
        assert.equal(blocked.status, 429)
      } finally {
        restoreFlag(prev)
        if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
        else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
        if (prevMemberLimit === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN')
        else process.env.OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN = prevMemberLimit
      }
    })
  }

  test('HTTP delegate 端点:codex 目标 → 409 + code,且 getOrCreate **从未被调用**(未 spawn)', async () => {
    installCatalog()
    const prev = process.env.OC_MODEL_AUTHORITY
    process.env.OC_MODEL_AUTHORITY = '1'
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'codex-leader', {
        goal: '跑个 codex 子任务',
        sourceAgent: 'main',
      })
      assert.equal(r.status, 409)
      assert.equal(r.body.code, 'DELEGATE_CODEX_UNSUPPORTED')
      assert.equal(gw.sessions.getOrCreateCalls, 0, '结构化拒必须发生在 runner 创建之前')
      // 资源闸也没被占用(拒绝先于排队:codex delegate 是语义冲突,不该等内存名额)。
      assert.equal(gw._activeDelegations, 0)
    } finally {
      restoreFlag(prev)
    }
  })

  test('HTTP delegate 端点:豁免门开 + flag 开 -> codex 目标放行,runner 创建照常', async () => {
    installCatalog()
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'codex-member', { goal: 'codex 子任务', sourceAgent: 'main' })
      assert.equal(r.status, 200)
      assert.equal(gw.sessions.getOrCreateCalls, 1, '豁免门开 -> 不再结构化拒')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = undefined
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('HTTP delegate:catalog 不可用 → 503 + MODEL_CATALOG_UNAVAILABLE,同样未 spawn', async () => {
    installCatalog({ fail: true })
    const prev = process.env.OC_MODEL_AUTHORITY
    process.env.OC_MODEL_AUTHORITY = '1'
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: '普通子任务',
        sourceAgent: 'main',
      })
      assert.equal(r.status, 503)
      assert.equal(r.body.code, 'MODEL_CATALOG_UNAVAILABLE')
      assert.equal(gw.sessions.getOrCreateCalls, 0)
    } finally {
      restoreFlag(prev)
    }
  })

  test('flag 未开 → delegate 完全走旧路(不查 catalog,codex 目标照旧放行到 runner)', async () => {
    _setModelCatalogClientForTests({
      getView: () => {
        throw new Error('catalog must NOT be consulted while flag is off')
      },
    } as any)
    const gw = makeDelegateGateway()
    const r = await runDelegate(gw, 'codex-leader', { goal: '旧行为', sourceAgent: 'main' })
    assert.equal(r.status, 200)
    assert.equal(gw.sessions.getOrCreateCalls, 1)
  })

  test('HTTP delegate:flag 未开 + 显式未知型号 → 400 DELEGATE_MODEL_UNKNOWN,不得 inherit', async () => {
    _setModelCatalogClientForTests({
      getView: () => {
        throw new Error('catalog must NOT be consulted while flag is off')
      },
    } as any)
    const prev = process.env.OC_MODEL_AUTHORITY
    Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'x',
        sourceAgent: 'main',
        model: 'definitely-not-a-model',
      })
      assert.equal(r.status, 400)
      assert.equal(r.body.code, 'DELEGATE_MODEL_UNKNOWN')
      assert.match(String(r.body.error), /DELEGATE_MODEL_UNKNOWN/)
      assert.equal(gw.sessions.getOrCreateCalls, 0, '入口即拒,未 spawn')
    } finally {
      restoreFlag(prev)
    }
  })

  test('HTTP delegate:flag 未开 + 显式合法四大家族 slug 通过,非四大家族拒 400 DELEGATE_MODEL_FAMILY_NOT_ALLOWED,均不查 catalog', async () => {
    _setModelCatalogClientForTests({
      getView: () => {
        throw new Error('catalog must NOT be consulted while flag is off')
      },
    } as any)
    const prev = process.env.OC_MODEL_AUTHORITY
    Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
    try {
      const gw = makeDelegateGateway()
      for (const model of ['deepseek-v4-flash', 'cursor-grok-4.6-high-fast']) {
        gw.sessions.getOrCreateCalls = 0
        const r = await runDelegate(gw, 'coding-assistant', {
          goal: 'x',
          sourceAgent: 'main',
          model,
        })
        assert.equal(r.status, 200, model)
        assert.equal(gw.sessions.getOrCreateCalls, 1, model)
      }
      gw.sessions.getOrCreateCalls = 0
      const rejected = await runDelegate(gw, 'coding-assistant', {
        goal: 'x',
        sourceAgent: 'main',
        model: 'glm-5.3-zai',
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED')
      assert.equal(gw.sessions.getOrCreateCalls, 0, 'flag-off 非四大家族显式委派不得绕过')
    } finally {
      restoreFlag(prev)
    }
  })

  test('HTTP delegate:flag 开 + 显式未知型号 → 400 DELEGATE_MODEL_UNKNOWN,未 spawn', async () => {
    installCatalog()
    const prev = process.env.OC_MODEL_AUTHORITY
    process.env.OC_MODEL_AUTHORITY = '1'
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'x',
        sourceAgent: 'main',
        model: 'definitely-not-a-model',
      })
      assert.equal(r.status, 400)
      assert.equal(r.body.code, 'DELEGATE_MODEL_UNKNOWN')
      assert.equal(gw.sessions.getOrCreateCalls, 0)
    } finally {
      restoreFlag(prev)
    }
  })
})

// ── ⑥ cron/synthetic 的 codex 意图 → 仍降级为非 codex ───────────────────────

describe('⑥ cron/synthetic 的 codex 意图 → 降级为非 codex(既有语义不破)', () => {
  test('agent 默认模型是 codex → 降级到投影里可路由的非 codex 兜底 + 披露原模型', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: { id: 'main', model: 'gpt-5.6-sol' },
      defaultModel: 'glm-5.2',
      kind: 'synthetic',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'ccb')
    assert.equal(d.canonicalModel, 'deepseek-v4-flash', '默认合成兜底')
    assert.equal(d.downgradedFrom, 'gpt-5.6-sol', 'MAJOR-2 透明披露:降级不静默')
  })

  test('env 覆盖的兜底模型也必须过投影(不可路由 → 换下一级,不是"换个必 401 的模型")', () => {
    const d = decideLocalExecution({
      view: normalView(),
      agent: { id: 'main', model: 'gpt-5.6-sol' },
      defaultModel: 'glm-5.2',
      kind: 'synthetic',
      env: { OPENCLAUDE_SYNTHETIC_TURN_MODEL: 'not-in-projection' } as NodeJS.ProcessEnv,
    })
    assert.equal(d.canonicalModel, 'deepseek-v4-flash')

    const d2 = decideLocalExecution({
      view: normalView(),
      agent: { id: 'main', model: 'gpt-5.6-sol' },
      defaultModel: 'glm-5.2',
      kind: 'synthetic',
      env: { OPENCLAUDE_SYNTHETIC_TURN_MODEL: 'glm-5.2' } as NodeJS.ProcessEnv,
    })
    assert.equal(d2.canonicalModel, 'glm-5.2', 'env 兜底在投影里 → 用它')
  })

  test('投影里没有任何可路由的非 codex 模型 → MODEL_NOT_AVAILABLE(不静默落 codex)', () => {
    assert.throws(
      () =>
        decideLocalExecution({
          view: view([row('gpt-5.6-sol', 'codex')]),
          agent: { id: 'main', model: 'gpt-5.6-sol' },
          kind: 'synthetic',
          env: {} as NodeJS.ProcessEnv,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'MODEL_NOT_AVAILABLE',
    )
  })

  test('codex-native pin 的 cron(synthetic)→ 仍是结构化拒(model 替换救不了 pin)', () => {
    assert.throws(
      () => decideLocalExecution({ view: normalView(), agent: CODEX_PINNED, kind: 'synthetic' }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
  })
})

// ── ⑦ delegate 默认 grok-build 优先 → mint 失败回落 deepseek-v4-flash ─────────────

describe('⑦ delegate 默认模型:grok-build 优先,mint 失败同请求回落 deepseek-v4-flash,显式指定不变', () => {
  const GROK_ROWS = [row('grok-build', 'grok'), row('deepseek-v4-flash', 'ccb', { provider_id: 'opencodego' }), row('glm-5.3-zai', 'ccb', { provider_id: 'zai' })]

  function withFlags<T>(flags: { authority: boolean; exempt: boolean }, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    if (flags.authority) process.env.OC_MODEL_AUTHORITY = '1'
    else Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
    if (flags.exempt) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    else Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    return fn().finally(() => {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    })
  }

  const okMint = async () => ({
    ok: true as const,
    lease: { baseUrl: 'http://grok.invalid', routeToken: 'rt-1', release: async () => {} },
  })
  const deniedMint = async () => ({ ok: false as const, httpStatus: 409, reason: 'subscription busy' })

  test('默认(不带 model)→ 选 grok-build,runner 以 grok 引擎创建,submit 注入 grokRoute', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      gw._acquireDelegateGrokRoute = okMint
      const r = await runDelegate(gw, 'coding-assistant', { goal: '默认子任务', sourceAgent: 'main' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(gw.sessions.getOrCreateCalls, 1)
      const opts = gw.sessions.getOrCreateArgs[0]
      assert.equal(opts.model, 'grok-build')
      assert.equal(opts.executionAuthority?.engine, 'grok')
      assert.equal(opts.executionAuthority?.canonicalModel, 'grok-build')
      assert.deepEqual(gw.sessions.submitExtras[0]?.grokRoute, { baseUrl: 'http://grok.invalid', routeToken: 'rt-1' })
      assert.equal(
        gw._testWarns.some((w: any) => w.msg === 'delegate_grok_fallback'),
        false,
        'mint 成功不得记 fallback',
      )
    })
  })

  test('默认 + mint 失败(409)→ 不拒,同请求回落 deepseek-v4-flash(ccb),记 delegate_grok_fallback,无 grokRoute', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      gw._acquireDelegateGrokRoute = deniedMint
      const r = await runDelegate(gw, 'coding-assistant', { goal: '默认子任务', sourceAgent: 'main' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(gw.sessions.getOrCreateCalls, 1, '回落仍只创建一次 runner')
      const opts = gw.sessions.getOrCreateArgs[0]
      assert.equal(opts.model, 'deepseek-v4-flash')
      assert.equal(opts.agent?.model, 'deepseek-v4-flash', 'execAgent 同步改成回落模型')
      assert.equal(opts.executionAuthority?.engine, 'ccb')
      assert.equal(opts.executionAuthority?.canonicalModel, 'deepseek-v4-flash')
      assert.equal(gw.sessions.submitExtras[0]?.grokRoute, undefined, '回落后不注入 grokRoute')
      const fb = gw._testWarns.find((w: any) => w.msg === 'delegate_grok_fallback')
      assert.ok(fb, '必须记 delegate_grok_fallback')
      assert.equal(fb.fields?.from, 'grok-build')
      assert.equal(fb.fields?.to, 'deepseek-v4-flash')
      assert.equal(fb.fields?.httpStatus, 409)
      assert.equal(
        gw._testWarns.some((w: any) => w.msg === 'delegate_grok_route_denied'),
        false,
        '默认路径不走硬拒日志',
      )
      // 名额已随正常完成释放。
      assert.equal(gw._activeDelegations, 0)
    })
  })

  test('显式 model: grok-build + mint 失败 → 仍硬拒 409(显式指定行为不变)', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      gw._acquireDelegateGrokRoute = deniedMint
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: '显式 grok',
        sourceAgent: 'main',
        model: 'grok-build',
      })
      assert.equal(r.status, 409)
      assert.match(String(r.body.error), /Grok 委派暂不可用/)
      assert.equal(gw.sessions.getOrCreateCalls, 0)
      assert.equal(gw._testWarns.some((w: any) => w.msg === 'delegate_grok_fallback'), false)
      assert.ok(gw._testWarns.some((w: any) => w.msg === 'delegate_grok_route_denied'))
      assert.equal(gw._activeDelegations, 0, '拒绝路径释放名额')
    })
  })

  test('显式 model: deepseek-v4-flash → 不碰 grok(mint 不被调用); 显式 glm-5.3-zai → 400 DELEGATE_MODEL_FAMILY_NOT_ALLOWED', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      let mintCalls = 0
      gw._acquireDelegateGrokRoute = async () => {
        mintCalls++
        return okMint()
      }
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: '显式 deepseek',
        sourceAgent: 'main',
        model: 'deepseek-v4-flash',
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(mintCalls, 0)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'deepseek-v4-flash')
      assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority?.engine, 'ccb')

      const rejected = await runDelegate(gw, 'coding-assistant', {
        goal: '显式 glm',
        sourceAgent: 'main',
        model: 'glm-5.3-zai',
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED')
      assert.equal(mintCalls, 0)
    })
  })

  test('引擎本地豁免未开 → 默认不选 grok-build,旧非四大家族 agent.model 平滑回落 deepseek-v4-flash(mint 不被调用)', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: false }, async () => {
      const gw = makeDelegateGateway()
      let mintCalls = 0
      gw._acquireDelegateGrokRoute = async () => {
        mintCalls++
        return okMint()
      }
      const r = await runDelegate(gw, 'coding-assistant', { goal: '默认子任务', sourceAgent: 'main' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(mintCalls, 0)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'deepseek-v4-flash')
      assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority?.engine, 'ccb')
    })
  })

  test('catalog 没有 grok-build 行 → 默认跳过旧非四大家族 agent.model 平滑回落 deepseek-v4-flash(不 throw、mint 不被调用)', async () => {
    installCatalog({ extraModels: [row('glm-5.3-zai', 'ccb', { provider_id: 'zai' })] })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      let mintCalls = 0
      gw._acquireDelegateGrokRoute = async () => {
        mintCalls++
        return okMint()
      }
      const r = await runDelegate(gw, 'coding-assistant', { goal: '默认子任务', sourceAgent: 'main' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(mintCalls, 0)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'deepseek-v4-flash')
    })
  })

  for (const scenario of [
    { name: 'stage wins over agent', stage: 'deepseek-v4-flash', agent: 'grok-build', expected: 'deepseek-v4-flash', mint: 0, admits: 0 },
    { name: 'agent default wins over grok preference', agent: 'deepseek-v4-flash', expected: 'deepseek-v4-flash', mint: 0, admits: 0 },
    { name: 'explicit agent grok refuses route denial', agent: 'grok-build', denied: true, mint: 1, admits: 0 },
    { name: 'auto retains grok routing', agent: 'auto', expected: 'grok-build', mint: 1, admits: 1 },
    { name: 'auto retains route fallback', agent: 'auto', denied: true, expected: 'deepseek-v4-flash', mint: 1, admits: 0 },
    { name: 'unavailable explicit model refuses before spawn', agent: 'deepseek-v4-flash', stage: 'retired-task-model', mint: 0, admits: 0 },
    { name: 'explicit stage grok does not fall back', agent: 'deepseek-v4-flash', stage: 'grok-build', denied: true, mint: 1, admits: 0 },
  ]) {
    test(`taskboard model A: ${scenario.name}`, async () => {
      installCatalog({ extraModels: GROK_ROWS })
      await withFlags({ authority: true, exempt: true }, async () => {
        const gw = makeDelegateGateway()
        const getConfig = gw._getAgentsConfig
        gw._getAgentsConfig = async () => {
          const config = await getConfig()
          return { ...config, agents: config.agents.map((agent: any) => agent.id === 'coding-assistant' ? { ...agent, model: scenario.agent } : agent) }
        }
        let minted = 0
        const admits: any[] = []
        const admit = gw._delegateEngineBilling.admit
        gw._delegateEngineBilling.admit = async (input: any) => { admits.push(input); return admit(input) }
        gw._acquireDelegateGrokRoute = async () => { minted += 1; return scenario.denied ? deniedMint() : okMint() }
        const result = await gw._runTaskboardDelegate({ agentId: 'coding-assistant', goal: 'taskboard model policy fixture', model: scenario.stage, sessionKey: 'agent:coding-assistant:taskboard:fixture:stage:run', timeoutSec: 60 })
        assert.equal(minted, scenario.mint)
        assert.equal(admits.length, scenario.admits)
        if (scenario.expected) {
          assert.equal(result.ok, true, JSON.stringify(result))
          assert.equal(gw.sessions.getOrCreateCalls, 1)
          assert.equal(gw.sessions.getOrCreateArgs[0].model, scenario.expected)
          assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority.canonicalModel, scenario.expected)
          if (admits.length) assert.equal(admits[0].model, scenario.expected)
        } else {
          assert.equal(result.ok, false)
          assert.equal(gw.sessions.getOrCreateCalls, 0)
          assert.equal(admits.length, 0)
        }
      })
    })
  }

  test('nine independent taskboard runs retain independent ordinary delegate guard owners', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const gw = makeDelegateGateway()
      for (let i = 0; i < 9; i += 1) {
        const result = await gw._runTaskboardDelegate({ agentId: 'coding-assistant', model: 'deepseek-v4-flash', goal: `independent task ${i}`, sessionKey: `agent:coding-assistant:taskboard:fixture:stage:run-${i}`, timeoutSec: 60 })
        assert.equal(result.ok, true, JSON.stringify(result))
      }
      assert.equal(gw.sessions.getOrCreateCalls, 9)
    })
  })

  function gatewayWithAgentModel(model: string): any {
    const gw = makeDelegateGateway()
    const original = gw._getAgentsConfig
    gw._getAgentsConfig = async () => {
      const config = await original()
      return { ...config, agents: config.agents.map((agent: any) => agent.id === 'coding-assistant' ? { ...agent, model } : agent) }
    }
    return gw
  }

  function traceRoute(gw: any, denied = false) {
    let minted = 0
    const admits: Array<{ model: string; engine: string }> = []
    const originalAdmit = gw._delegateEngineBilling.admit
    gw._acquireDelegateGrokRoute = async () => { minted += 1; return denied ? deniedMint() : okMint() }
    gw._delegateEngineBilling.admit = async (input: any) => {
      admits.push({ model: input.model, engine: input.engine })
      return originalAdmit(input)
    }
    return () => {
      const opts = gw.sessions.getOrCreateArgs[0]
      return { minted, admits, model: opts?.model, agentModel: opts?.agent?.model,
        canonicalModel: opts?.executionAuthority?.canonicalModel, engine: opts?.executionAuthority?.engine,
        grokRoute: gw.sessions.submitExtras[0]?.grokRoute ?? null }
    }
  }

  test('ordinary HTTP cannot inject taskboard-only execution fields', async () => {
    installCatalog({ extraModels: GROK_ROWS })
    await withFlags({ authority: true, exempt: true }, async () => {
      const observations: unknown[] = []
      for (const forged of [false, true]) {
        const gw = gatewayWithAgentModel('deepseek-v4-flash')
        const trace = traceRoute(gw)
        let captured: any
        const original = gw._runDelegateTask.bind(gw)
        gw._runDelegateTask = async (input: any) => { captured = { ...input }; return original(input) }
        const response = await runDelegate(gw, 'coding-assistant', { goal: 'ordinary HTTP policy boundary', sourceAgent: 'main',
          ...(forged ? { modelPolicy: 'taskboard-stage-agent-auto', delegationGuardOwnerKey: 'taskboard-run:forged', taskboardControl: { rootSessionKey: 'forged-root' } } : {}) })
        assert.equal(response.status, 200, JSON.stringify(response.body))
        assert.equal(captured.modelPolicy, undefined)
        assert.equal(captured.delegationGuardOwnerKey, undefined)
        assert.equal(captured.taskboardControl, undefined)
        assert.equal(gw.sessions.getOrCreateArgs[0].channel, 'delegate')
        assert.equal(gw.sessions.getOrCreateArgs[0].model, 'grok-build')
        observations.push(trace())
      }
      assert.deepEqual(observations[1], observations[0])
    })
  })

  for (const denied of [false, true]) {
    test(`taskboard auto equals ordinary route, denied=${denied}`, async () => {
      installCatalog({ extraModels: GROK_ROWS })
      await withFlags({ authority: true, exempt: true }, async () => {
        const ordinary = gatewayWithAgentModel('auto')
        const taskboard = gatewayWithAgentModel('auto')
        const ordinaryTrace = traceRoute(ordinary, denied)
        const taskboardTrace = traceRoute(taskboard, denied)
        const baseline = await runDelegate(ordinary, 'coding-assistant', { goal: 'ordinary auto reference', sourceAgent: 'main' })
        const actual = await taskboard._runTaskboardDelegate({ agentId: 'coding-assistant', goal: 'taskboard auto equivalence',
          sessionKey: `agent:coding-assistant:taskboard:auto:stage:${denied}`, timeoutSec: 60 })
        assert.equal(baseline.status, 200, JSON.stringify(baseline.body))
        assert.equal(actual.ok, true, JSON.stringify(actual))
        assert.equal(ordinary.sessions.getOrCreateCalls, 1)
        assert.equal(taskboard.sessions.getOrCreateCalls, 1)
        assert.deepEqual(taskboardTrace(), ordinaryTrace())
      })
    })
  }

  test('decideLocalExecution:preferredModels 排在 agent.model 之前,但不可路由时静默跳过', () => {
    const v = view([row('glm-5.2', 'ccb'), row('grok-build', 'grok')])
    const exempt = { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' } as NodeJS.ProcessEnv
    const d = decideLocalExecution({
      view: v,
      agent: { id: 'x', model: 'glm-5.2' },
      kind: 'turn',
      env: exempt,
      preferredModels: ['grok-build'],
    })
    assert.equal(d.canonicalModel, 'grok-build')
    assert.equal(d.engine, 'grok')
    const d2 = decideLocalExecution({
      view: v,
      agent: { id: 'x', model: 'glm-5.2' },
      kind: 'turn',
      env: exempt,
      preferredModels: ['not-in-projection'],
    })
    assert.equal(d2.canonicalModel, 'glm-5.2')
  })
})

// ── 脚手架 ───────────────────────────────────────────────────────────────────

function makeConfig(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'glm-5.2' },
  } as unknown as OpenClaudeConfig
}

/**
 * 把 ccb/codex factory 换成**计数即失败**的桩:任何一次 createEngine 调用都会被记到 count。
 * restore() 用与 ccbAdapter/codexAdapter 模块顶层**逐字相同**的注册表达式还原(同进程内
 * 后续用例仍能拿到真 adapter)。
 */
function countingEngines(): { readonly count: number; restore: () => void } {
  const state = { count: 0 }
  const boom = () => {
    state.count++
    throw new Error('createEngine must not be reached')
  }
  registerEngine('ccb', boom)
  registerEngine('codex', boom)
  return {
    get count() {
      return state.count
    },
    restore: () => {
      registerEngine('ccb', (opts: EngineCreateOpts) => new CcbAdapter(opts))
      registerEngine('codex', (opts: EngineCreateOpts) => new CodexAdapter(opts))
    },
  }
}

/** hiddenDelegateLimit.test.ts 同款:Object.create(Gateway.prototype) + 手工 stub。 */
function makeDelegateGateway(): any {
  const main = { id: 'main', model: 'glm-5.2' }
  const codexLeader = { id: 'codex-leader', model: 'gpt-5.6-sol', provider: 'codex-native' }
  const coding = { id: 'coding-assistant', model: 'glm-5.2' }
  const codexMember = { id: 'codex-member', model: 'gpt-5.6-sol' }
  const gw = Object.create(Gateway.prototype) as any
  gw._shuttingDown = false
  gw.clientsByPeer = new Map()
  gw.lastActiveChannel = new Map()
  gw._seenIdempotencyKeys = new Map()
  gw._activeDelegations = 0
  gw._activeDelegationsByParent = new Map()
  gw._hiddenDelegateGuard = new PerTurnDelegationGuard()
  // Engine-reported delegate lanes must admit billing before runner creation.
  // Keep this local-path test hermetic instead of calling default master.invalid.
  // Master now issues a provider route for every codex admit (OCV5-729); the
  // gateway fail-closes without it, so the stub must carry one too.
  gw._delegateEngineBilling = {
    admit: async (input: { engine?: string }) => ({
      requestId: "ab".repeat(16),
      engineSessionId: "oceng-" + "b".repeat(48),
      creditBudgetFen: 1000n,
      ...(input?.engine === "codex"
        ? { route: { kind: "official_oauth", groupId: "3" } }
        : {}),
    }),
    settle: async () => {},
    abandon: async () => {},
  }
  const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = []
  gw.log = {
    debug: () => {},
    info: () => {},
    warn: (msg: string, fields?: Record<string, unknown>) => {
      warns.push({ msg, fields })
    },
    error: () => {},
  }
  gw._testWarns = warns
  gw.rateLimiter = { check: () => true }
  gw.deps = {
    config: {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'test' },
      auth: { mode: 'subscription', claudeCodePath: '/tmp/ccb' },
      defaults: { model: 'glm-5.2', permissionMode: 'default' },
      channels: { webchat: { enabled: true } },
    },
  }
  gw._getAgentsConfig = async () => ({ default: 'main', agents: [main, codexLeader, coding, codexMember] })
  gw._isIdempotencyDuplicate = () => false
  gw._markIdempotencyKey = () => {}
  gw._runLog = { start: () => ({}), complete: () => {} }
  gw.sessions = {
    getOrCreateCalls: 0,
    getOrCreateArgs: [] as Array<Record<string, any>>,
    destroySession: async () => {},
    beginClientTurn: () => {},
    endClientTurn: () => {},
    getByKey: () => undefined,
    getOrCreate: async (opts: Record<string, any>) => {
      gw.sessions.getOrCreateCalls++
      gw.sessions.getOrCreateArgs.push(opts)
      return {
        agentId: 'x',
        currentTurnStatus: null,
        runner: { interrupt: () => {}, sendPermissionResponse: () => {} },
      }
    },
    submitExtras: [] as unknown[],
    submitModels: [] as Array<string | undefined>,
    submit: async (_s: unknown, _p: string, onEvent: (e: any) => void, ...rest: unknown[]) => {
      // rest[1] = model; rest[5] = 第 9 个位置参数 { platformGoal, grokRoute? }(server.ts submit 调用形参:
      // session, prompt, onEvent, effort, model, requestId, undefined, undefined, extras)。
      gw.sessions.submitModels.push(rest[1] as string | undefined)
      gw.sessions.submitExtras.push(rest[5])
      onEvent({ kind: 'block', block: { kind: 'text', text: 'done' } })
      onEvent({ kind: 'final', meta: { cost: 0, inputTokens: 1, outputTokens: 1, turn: 1 } })
    },
  }
  gw.deliver = () => {}
  return gw
}

async function runDelegate(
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

// ── OCV5-477 / OCV5-895 / OCV5-897 billed kinds: commercial grok/codex/antigravity delegate & 4-family gate ──

describe('OCV5-477 billed_delegate / billed_advisor', () => {
  const billedView = () =>
    view(
      [
        row('glm-5.2', 'ccb'),
        row('MiniMax-M3', 'ccb'),
        row('deepseek-v4-flash', 'ccb'),
        row('gpt-5.6-sol', 'codex'),
        row('gpt-6.2-astra', 'codex'),
        row('grok-build', 'grok'),
        row('cursor-grok-4.6-high', 'cursor'),
        row('zcode-glm-5.3', 'zcode'),
        row('antigravity-gemini-4-argon', 'antigravity'),
        row('antigravity-gemini-4-neon', 'antigravity'),
        row('antigravity-claude-sonnet-5.5', 'antigravity'),
        row('antigravity-gpt-oss-120b', 'antigravity'),
      ],
      {},
    )

  test('billed_delegate runs a grok member without the selfhost exemption', () => {
    const d = decideLocalExecution({
      view: billedView(),
      agent: { id: 'member', model: 'grok-build' },
      kind: 'billed_delegate',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'grok')
    assert.equal(d.canonicalModel, 'grok-build')
  })

  test('OCV5-895: billed_delegate runs codex (gpt-5.6-sol / gpt-6.2-astra) without selfhost exemption, while plain turn still rejects', () => {
    const dSol = decideLocalExecution({
      view: billedView(),
      agent: { id: 'member', model: 'gpt-5.6-sol' },
      kind: 'billed_delegate',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(dSol.engine, 'codex')
    assert.equal(dSol.canonicalModel, 'gpt-5.6-sol')

    const dAstra = decideLocalExecution({
      view: billedView(),
      agent: { id: 'member', model: 'glm-5.2' },
      model: 'gpt-6.2-astra',
      kind: 'billed_delegate',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(dAstra.engine, 'codex')
    assert.equal(dAstra.canonicalModel, 'gpt-6.2-astra')

    for (const model of ['gpt-5.6-sol', 'gpt-6.2-astra']) {
      assert.throws(
        () =>
          decideLocalExecution({
            view: billedView(),
            agent: { id: 'member', model },
            model,
            kind: 'turn',
            env: {} as NodeJS.ProcessEnv,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
      )
    }
  })

  test('OCV5-897: billed_delegate admits antigravity Gemini without selfhost exemption, while plain turn still rejects antigravity', () => {
    for (const model of ['antigravity-gemini-4-neon', 'antigravity-gemini-4-argon']) {
      const d = decideLocalExecution({
        view: billedView(),
        agent: { id: 'member', model: 'glm-5.2' },
        model,
        kind: 'billed_delegate',
        env: {} as NodeJS.ProcessEnv,
      })
      assert.equal(d.engine, 'antigravity')
      assert.equal(d.canonicalModel, model)
      assert.throws(
        () =>
          decideLocalExecution({
            view: billedView(),
            agent: { id: 'member', model },
            model,
            kind: 'turn',
            env: {} as NodeJS.ProcessEnv,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
      )
    }
  })

  test('OCV5-897: billed_delegate rejects cursor (unsupported commercial engine) and non-4-family models (both commercial & selfhost)', () => {
    assert.throws(
      () =>
        decideLocalExecution({
          view: billedView(),
          agent: { id: 'member', model: 'glm-5.2' },
          model: 'cursor-grok-4.6-high',
          kind: 'billed_delegate',
          env: {} as NodeJS.ProcessEnv,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
    for (const env of [{} as NodeJS.ProcessEnv, { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' } as NodeJS.ProcessEnv]) {
      for (const model of [
        'glm-5.2',
        'zcode-glm-5.3',
        'antigravity-claude-sonnet-5.5',
        'antigravity-gpt-oss-120b',
      ]) {
        assert.throws(
          () =>
            decideLocalExecution({
              view: billedView(),
              agent: { id: 'member', model: 'glm-5.2' },
              model,
              kind: 'billed_delegate',
              env,
            }),
          (err: unknown) => {
            const e = err as { code?: string; message?: string }
            assert.equal(e.code, 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED', model)
            assert.match(String(e.message), /Grok \/ Gemini \/ GPT \/ DeepSeek/)
            const hintPart = String(e.message).split('四大家族。')[1] ?? ''
            assert.doesNotMatch(
              hintPart,
              /'glm-5\.2'|'MiniMax-M3'|'zcode-glm-5\.3'|'antigravity-claude-sonnet-5\.5'|'antigravity-gpt-oss-120b'/,
            )
            return true
          },
        )
      }
    }
  })

  test('OCV5-897: DELEGATE_MODEL_UNKNOWN under billed_delegate never suggests non-4-family models', () => {
    assert.throws(
      () =>
        decideLocalExecution({
          view: billedView(),
          agent: { id: 'member', model: 'glm-5.2' },
          model: 'glm-5',
          kind: 'billed_delegate',
          env: {} as NodeJS.ProcessEnv,
        }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string }
        assert.equal(e.code, 'DELEGATE_MODEL_UNKNOWN')
        assert.doesNotMatch(String(e.message), /glm-5\.2|zcode-glm-5\.3/)
        return true
      },
    )
    assert.throws(
      () =>
        decideLocalExecution({
          view: billedView(),
          agent: { id: 'member', model: 'glm-5.2' },
          model: 'antigravity-gemini-4',
          kind: 'billed_delegate',
          env: {} as NodeJS.ProcessEnv,
        }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string }
        assert.equal(e.code, 'DELEGATE_MODEL_UNKNOWN')
        assert.match(String(e.message), /antigravity-gemini-4-neon/)
        assert.doesNotMatch(String(e.message), /antigravity-claude|antigravity-gpt-oss/)
        return true
      },
    )
  })

  test('OCV5-897: implicit billed_delegate skips legacy non-4-family config and falls back safely; all skipped -> MODEL_NOT_AVAILABLE', () => {
    const fallback = decideLocalExecution({
      view: billedView(),
      agent: { id: 'legacy-member', model: 'glm-5.2' },
      defaultModel: 'MiniMax-M3',
      kind: 'billed_delegate',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(fallback.canonicalModel, 'deepseek-v4-flash')
    assert.equal(fallback.engine, 'ccb')

    assert.throws(
      () =>
        decideLocalExecution({
          view: view([row('glm-5.2', 'ccb'), row('MiniMax-M3', 'ccb')]),
          agent: { id: 'legacy-member', model: 'glm-5.2' },
          defaultModel: 'MiniMax-M3',
          kind: 'billed_delegate',
          env: {} as NodeJS.ProcessEnv,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'MODEL_NOT_AVAILABLE',
    )
  })

  test('OCV5-897: foreground/non-delegate kinds (turn/synthetic/prewarm/auto_dream/billed_advisor) retain non-4-family models', () => {
    for (const kind of ['turn', 'synthetic', 'prewarm', 'auto_dream', 'billed_advisor'] as const) {
      const d = decideLocalExecution({
        view: billedView(),
        agent: { id: 'main', model: 'glm-5.2' },
        model: 'glm-5.2',
        kind,
        env: {} as NodeJS.ProcessEnv,
      })
      assert.equal(d.canonicalModel, 'glm-5.2', kind)
      assert.equal(d.engine, 'ccb', kind)
    }
  })

  test('OCV5-897: HTTP commercial delegate admits antigravity-gemini-4-neon without selfhost exemption', async () => {
    installCatalog({ extraModels: [row('antigravity-gemini-4-neon', 'antigravity')] })
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const gw = makeDelegateGateway()
      const routeToken = 'ef'.repeat(32)
      gw._acquireDelegateAntigravityRoute = async () => ({
        ok: true as const,
        lease: {
          route: {
            baseUrl: `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${routeToken}`,
            routeToken,
            accessToken: 'A'.repeat(48),
            accessTokenExpiresAt: '2026-11-27T00:00:00.000Z',
          },
          routeToken,
          release: async () => {},
        },
      })
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'commercial antigravity gemini audit',
        sourceAgent: 'main',
        model: 'antigravity-gemini-4-neon',
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(gw.sessions.getOrCreateCalls, 1)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'antigravity-gemini-4-neon')
      assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority?.engine, 'antigravity')
      assert.ok(gw.sessions.submitExtras[0]?.antigravityRoute, 'commercial antigravity delegate must carry master-issued antigravityRoute')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-895: HTTP commercial delegate admits codex gpt-6.2-astra without selfhost exemption', async () => {
    installCatalog({ extraModels: [row('gpt-6.2-astra', 'codex')] })
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'cross-family codex audit',
        sourceAgent: 'main',
        model: 'gpt-6.2-astra',
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(gw.sessions.getOrCreateCalls, 1)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'gpt-6.2-astra')
      assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority?.engine, 'codex')
      assert.ok(gw.sessions.submitExtras[0]?.codexRoute, 'commercial codex delegate must carry master-issued codexRoute')
      assert.equal(gw.sessions.submitExtras[0]?.creditBudgetFen, 1000n, 'commercial codex delegate must forward admitted creditBudgetFen')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-895 B1: commercial codex delegate missing/non-positive creditBudgetFen fails closed (503, abandon, 0 spawn, quota refunded)', async () => {
    installCatalog({ extraModels: [row('gpt-6.2-astra', 'codex')] })
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      for (const badBudget of [undefined, 0n] as const) {
        const gw = makeDelegateGateway()
        const abandons: string[] = []
        const requestId = 'ef'.repeat(16)
        gw._delegateEngineBilling = {
          admit: async () => ({
            requestId,
            engineSessionId: `oceng-${'b'.repeat(48)}`,
            route: { kind: 'official_oauth', groupId: '3' },
            ...(badBudget !== undefined ? { creditBudgetFen: badBudget } : {}),
          }),
          settle: async () => {
            throw new Error('must not settle when creditBudgetFen fails closed')
          },
          abandon: async (id: string) => {
            abandons.push(id)
          },
        }
        const parentSessionKey = `agent:main:webchat:dm:b1-missing-budget-${String(badBudget)}`
        const r = await runDelegate(gw, 'coding-assistant', {
          goal: 'codex missing credit budget',
          sourceAgent: 'main',
          parentSessionKey,
          model: 'gpt-6.2-astra',
        })
        assert.equal(r.status, 503, JSON.stringify(r.body))
        assert.match(String(r.body.error), /creditBudgetFen/)
        assert.deepEqual(abandons, [requestId], 'must abandon admitted billing journal')
        assert.equal(gw.sessions.getOrCreateCalls, 0, 'must not create child runner without creditBudgetFen')
        assert.equal(gw._activeDelegations, 0, 'must release concurrency slot')
        assert.equal(gw._memberDelegateGuard?.countFor(parentSessionKey) ?? 0, 0, 'must refund member quota')
      }
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-895 B1: commercial codex delegate with low creditBudgetFen triggers CreditBudgetGuard interrupt and settles consumed usage once', async () => {
    installCatalog({
      extraModels: [row('gpt-6.2-astra', 'codex')],
      agentCostOverrides: { 'coding-assistant': '2.000' },
    })
    _setPlatformPricingLookupForTests(async () => ({
      inputPerMtok: '100',
      outputPerMtok: '1000',
      cacheReadPerMtok: '10',
      cacheWritePerMtok: '0',
      multiplier: '1.000',
    }))
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const gw = makeDelegateGateway()
      const requestId = 'cd'.repeat(16)
      const engineSessionId = `oceng-${'c'.repeat(48)}`
      const settles: Array<Record<string, unknown>> = []
      const abandons: string[] = []
      gw._delegateEngineBilling = {
        admit: async () => ({
          requestId,
          engineSessionId,
          creditBudgetFen: 200n,
          route: { kind: 'official_oauth', groupId: '3' },
        }),
        settle: async (billing: Record<string, unknown>) => {
          settles.push(billing)
        },
        abandon: async (id: string) => {
          abandons.push(id)
        },
      }
      let interruptCalls = 0
      let modelCalls = 0
      const origGetOrCreate = gw.sessions.getOrCreate
      gw.sessions.getOrCreate = async (opts: Record<string, any>) => {
        const s = await origGetOrCreate(opts)
        s.runner.interrupt = () => {
          interruptCalls += 1
        }
        return s
      }
      gw.sessions.submit = async (
        session: any,
        _prompt: string,
        onEvent: (e: any) => void,
        _effort: unknown,
        model: string,
        submitRequestId: string,
        _traceId: unknown,
        _convMode: unknown,
        extras: { creditBudgetFen?: bigint; codexRoute?: unknown } | undefined,
      ) => {
        assert.equal(submitRequestId, requestId)
        assert.equal(extras?.creditBudgetFen, 200n)
        assert.ok(extras?.codexRoute)
        let live = true
        let interrupted = false
        const guard = new CreditBudgetGuard({
          budgetFen: extras?.creditBudgetFen,
          modelId: () => model,
          agentId: 'coding-assistant',
          composeAgentMultiplier: true,
          isLive: () => live,
          onExhausted: () => {
            interrupted = true
            session.runner.interrupt()
          },
        })
        const steps = [
          { inputTokens: 500_000, outputTokens: 0 }, // 50 * 2 = 100 fen < 200 -> continue
          { inputTokens: 1_000_000, outputTokens: 0 }, // 100 * 2 = 200 fen >= 200 -> interrupt
          { inputTokens: 1_500_000, outputTokens: 0 }, // must never execute after interrupt
        ]
        for (let i = 0; i < steps.length; i += 1) {
          if (interrupted) break
          modelCalls += 1
          guard.observe(steps[i]!)
          if (i === 0) {
            await new Promise((r) => setTimeout(r, 30))
            assert.equal(interrupted, false, 'below budget must not interrupt')
          } else {
            for (let tick = 0; tick < 50 && !interrupted; tick += 1) {
              await new Promise((r) => setTimeout(r, 10))
            }
          }
        }
        live = false
        assert.equal(guard.isExhausted, true, 'real CreditBudgetGuard must trip at 200 fen')
        onEvent({ kind: 'block', block: { kind: 'text', text: 'partial work before budget cutoff' } })
        onEvent({
          kind: 'codex_billing',
          requestId: submitRequestId,
          engineSessionId,
          status: 'success',
          durationMs: 12,
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
          delegateAgentId: 'coding-assistant',
        })
        onEvent({ kind: 'error', error: CREDIT_EXHAUSTED_DETAIL })
        onEvent({ kind: 'final', meta: { cost: 0, inputTokens: 1_000_000, outputTokens: 0, turn: 1 } })
      }

      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'multi-step codex delegate under low budget',
        sourceAgent: 'main',
        model: 'gpt-6.2-astra',
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.ok, false)
      assert.equal(interruptCalls, 1, 'CreditBudgetGuard must call runner.interrupt() exactly once')
      assert.equal(modelCalls, 2, 'subsequent model call must be halted after budget exhaustion')
      assert.equal(abandons.length, 0, 'consumed partial usage must settle, never abandon')
      assert.equal(settles.length, 1, 'consumed partial usage must settle exactly once')
      assert.equal(settles[0]?.requestId, requestId)
      assert.equal(settles[0]?.status, 'success')
      assert.deepEqual(settles[0]?.usage, { input_tokens: 1_000_000, output_tokens: 0 })
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-897 B5: flag-off implicit delegate with legacy GLM agent falls back to 4-family deepseek-v4-flash', async () => {
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '0'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const gw = makeDelegateGateway()
      const r = await runDelegate(gw, 'coding-assistant', {
        goal: 'flag-off implicit delegate',
        sourceAgent: 'main',
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(gw.sessions.getOrCreateCalls, 1)
      assert.equal(gw.sessions.getOrCreateArgs[0].agent.model, 'deepseek-v4-flash')
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'deepseek-v4-flash')
      assert.equal(gw.sessions.submitModels[0], 'deepseek-v4-flash')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-897 B6: taskboard-stage-agent-auto executes commercial explicit antigravity Gemini and safely falls back legacy GLM member', async () => {
    installCatalog({ extraModels: [row('antigravity-gemini-4-neon', 'antigravity')] })
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const gw = makeDelegateGateway()
      const routeToken = 'ef'.repeat(32)
      gw._acquireDelegateAntigravityRoute = async () => ({
        ok: true as const,
        lease: {
          route: {
            baseUrl: `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${routeToken}`,
            routeToken,
            accessToken: 'A'.repeat(48),
            accessTokenExpiresAt: '2026-11-27T00:00:00.000Z',
          },
          routeToken,
          release: async () => {},
        },
      })
      // Case 1: taskboard stage with no stage.model + legacy GLM agent -> falls back cleanly to deepseek-v4-flash
      const fallbackRes = await gw._runDelegateTask({
        targetAgentId: 'coding-assistant',
        goal: 'taskboard stage without explicit model',
        sourceAgent: 'main',
        modelPolicy: 'taskboard-stage-agent-auto',
      })
      assert.equal(fallbackRes.kind, 'completed', JSON.stringify(fallbackRes))
      assert.equal(fallbackRes.ok, true, JSON.stringify(fallbackRes))
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'deepseek-v4-flash')

      // Case 2: taskboard stage with explicit antigravity-gemini-4-neon -> executes on commercial antigravity
      const agRes = await gw._runDelegateTask({
        targetAgentId: 'coding-assistant',
        goal: 'taskboard stage with explicit antigravity gemini',
        sourceAgent: 'main',
        model: 'antigravity-gemini-4-neon',
        modelPolicy: 'taskboard-stage-agent-auto',
      })
      assert.equal(agRes.kind, 'completed', JSON.stringify(agRes))
      assert.equal(agRes.ok, true, JSON.stringify(agRes))
      assert.equal(gw.sessions.getOrCreateArgs[1].model, 'antigravity-gemini-4-neon')
      assert.equal(gw.sessions.getOrCreateArgs[1].executionAuthority?.engine, 'antigravity')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('OCV5-897 B6: selfhost taskboard member bound to catalog alias (sol-alias -> gpt-6.2-sol) wins over grok-build preference', async () => {
    installCatalog({
      extraModels: [row('grok-build', 'grok'), row('gpt-6.2-sol', 'codex')],
      aliases: { 'sol-alias': 'gpt-6.2-sol' },
    })
    const prev = process.env.OC_MODEL_AUTHORITY
    const prevExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_MODEL_AUTHORITY = '1'
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    try {
      const gw = makeDelegateGateway()
      const origGetCfg = gw._getAgentsConfig
      gw._getAgentsConfig = async () => {
        const cfg = await origGetCfg()
        return {
          ...cfg,
          agents: cfg.agents.map((a: any) =>
            a.id === 'coding-assistant' ? { ...a, model: 'sol-alias' } : a,
          ),
        }
      }
      const res = await gw._runDelegateTask({
        targetAgentId: 'coding-assistant',
        goal: 'taskboard stage with alias member',
        sourceAgent: 'main',
        modelPolicy: 'taskboard-stage-agent-auto',
      })
      assert.equal(res.kind, 'completed', JSON.stringify(res))
      assert.equal(res.ok, true)
      assert.equal(gw.sessions.getOrCreateArgs[0].model, 'gpt-6.2-sol')
      assert.equal(gw.sessions.getOrCreateArgs[0].executionAuthority?.engine, 'codex')
    } finally {
      restoreFlag(prev)
      if (prevExempt === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevExempt
    }
  })

  test('billed_advisor runs a codex advisor without the selfhost exemption', () => {
    const d = decideLocalExecution({
      view: billedView(),
      agent: { id: 'advisor', model: 'gpt-5.6-sol' },
      model: 'gpt-5.6-sol',
      kind: 'billed_advisor',
      env: {} as NodeJS.ProcessEnv,
    })
    assert.equal(d.engine, 'codex')
  })

  test('billed_advisor rejects grok, and plain turn still rejects grok without the exemption', () => {
    for (const kind of ['billed_advisor', 'turn'] as const) {
      assert.throws(
        () =>
          decideLocalExecution({
            view: billedView(),
            agent: { id: 'member', model: 'grok-build' },
            kind,
            env: {} as NodeJS.ProcessEnv,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
      )
    }
  })

  test('billed_delegate keeps the codex-native provider pin rejected', () => {
    assert.throws(
      () =>
        decideLocalExecution({ view: billedView(), agent: CODEX_PINNED, kind: 'billed_delegate', env: {} as NodeJS.ProcessEnv }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
  })
})


test('OCV5-518 local delegate forwards the catalog owner into the actual turn descriptor', async () => {
  const model = 'box-api-claude-haiku-5-5'
  installCatalog({ extraModels: [row(model, 'ccb', { provider_id: 'box_cli', supports_thinking: false,
    supported_efforts: ['low'], context_owner: 'box-native-v1' })] })
  const runtime = await resolveTurnRuntime(undefined, model, ON, 'ccb')
  assert.equal(runtime.descriptor?.contextOwner, 'box-native-v1')
  assert.equal(runtime.descriptor?.canonicalModel, model)
  assert.equal(runtime.headers?.authority, undefined)
  assert.equal(runtime.headers?.lease, undefined)
  assert.ok(runtime.headers?.localCatalog)
  const plain = await resolveTurnRuntime(undefined, 'glm-5.2', ON, 'ccb')
  assert.equal(plain.descriptor?.contextOwner, undefined)
})
