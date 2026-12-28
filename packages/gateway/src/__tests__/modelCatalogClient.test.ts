/**
 * 模型权威批次 · 切片 5 —— 容器侧 catalog client(modelCatalogClient.ts)。
 *
 * 跑法:npx tsx --test packages/gateway/src/__tests__/modelCatalogClient.test.ts
 *
 * 覆盖(方案 §3):
 *   - fresh:TTL 内不打网络(单飞 + 30s 免检窗口)
 *   - 并发单飞:N 个并发 getView 只产生一次全量拉取
 *   - LKG:冷启读盘 → **必须先验 epoch**;epoch 相等 → 用 LKG(不重拉全量)
 *   - epoch 漂移 → 强拉全量;强拉失败 → 拒(不得回落旧快照)
 *   - epoch 端点不通 → 拒(证明不了新鲜就不许用)
 *   - 冷启无 LKG 且 master 不可达 → 拒(**无 baked 回落**,R1-B1)
 *   - token:携 projectionRevision + epoch,kind='local_catalog'
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { MODEL_CATALOG_PROJECTION_FORMAT } from '@openclaude/protocol'

import { launchCatalog, pricingCatalog, visionCatalog } from '../localCatalogInputs.js'
import { bindCatalogRpc } from '../transport/catalogRpc.js'

import {
  AGENT_COST_OVERRIDE_TTL_MS,
  DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
  LOCAL_CATALOG_KIND,
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  ModelCatalogClient,
  ModelCatalogUnavailableError,
  _setModelCatalogClientForTests,
  getModelCatalogClient,
  invalidateModelCatalogOnConfigChanged,
  lookupCatalogAgentMultiplier,
  parseCatalogResponse,
  triggerLocalCatalogRefreshOnConfigChanged,
} from '../modelCatalogClient.js'

const ENV = {
  OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.invalid:18791',
  OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.1.deadbeef',
} as NodeJS.ProcessEnv

const CATALOG_BODY = {
  models: [
    {
      model_id: 'glm-5.2',
      display_name: 'GLM 5.2',
      engine: 'ccb',
      provider_id: 'ark',
      context_window: 1_000_000,
      supported_efforts: ['high', 'max'],
      supports_vision: false,
      capability_zero: true,
      supports_thinking: true,
      default_effort: 'high',
      input_per_mtok: '600',
      output_per_mtok: '2400',
      cache_read_per_mtok: '120',
      cache_write_per_mtok: '0',
      multiplier: '1.000',
    },
    {
      model_id: 'gpt-5.6-sol',
      display_name: 'Sol',
      engine: 'codex',
      provider_id: 'codex',
      context_window: null,
      supported_efforts: ['low', 'high'],
      supports_vision: false,
      capability_zero: false,
      supports_thinking: false,
      default_effort: null,
      input_per_mtok: '299',
      output_per_mtok: '1799',
      cache_read_per_mtok: '30',
      cache_write_per_mtok: '0',
      multiplier: '1.000',
    },
  ],
  projection_revision: 'proj-rev-1',
  availability_revision: 'availability-1',
  security_epoch: '5',
  aliases: { 'glm-latest': 'glm-5.2' },
}

interface Call {
  path: string
}

/** undici request 桩:按 path 决定响应;可注入失败。 */
function fakeFetcher(opts: {
  catalog?: { status: number; body?: unknown } | 'network-error'
  epoch?: { status: number; body?: unknown } | 'network-error'
  calls?: Call[]
}) {
  // biome-ignore lint/suspicious/noExplicitAny: 测试桩
  return (async (url: string): Promise<any> => {
    const path = url.includes(MODEL_CATALOG_EPOCH_PATH)
      ? MODEL_CATALOG_EPOCH_PATH
      : MODEL_CATALOG_PATH
    opts.calls?.push({ path })
    const spec = path === MODEL_CATALOG_EPOCH_PATH ? opts.epoch : opts.catalog
    if (spec === 'network-error' || spec === undefined) {
      throw new Error('ECONNREFUSED')
    }
    const text = JSON.stringify(spec.body ?? {})
    return {
      statusCode: spec.status,
      body: (async function* () {
        yield Buffer.from(text, 'utf8')
      })(),
    }
    // biome-ignore lint/suspicious/noExplicitAny: 测试桩
  }) as any
}

function tmpLkg(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'oc-catalog-lkg-'))
  return {
    path: join(dir, 'model-catalog-lkg.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('modelCatalogClient — 新鲜快照', () => {
  test('scrubbed env resolves one paired container-auth file for catalog URL and bearer', async () => {
    const work = mkdtempSync(join(tmpdir(), 'oc-catalog-auth-'))
    const openclaudeHome = join(work, '.openclaude')
    mkdirSync(openclaudeHome)
    writeFileSync(
      join(openclaudeHome, 'container-auth.json'),
      JSON.stringify({
        masterBaseUrl: 'http://paired.invalid:18791',
        containerToken: 'oc-v5.paired',
      }),
      { mode: 0o600 },
    )
    let seenUrl = ''
    let seenAuthorization = ''
    const client = new ModelCatalogClient({
      env: {
        OPENCLAUDE_HOME: openclaudeHome,
        // Partial direct credentials must never mix with the file token.
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://partial.invalid:9',
      },
      lkgPath: join(work, 'lkg.json'),
      fetcher: (async (url: string, init: { headers?: { authorization?: string } }) => {
        seenUrl = url
        seenAuthorization = init.headers?.authorization ?? ''
        return {
          statusCode: 200,
          body: (async function* () {
            yield Buffer.from(JSON.stringify(CATALOG_BODY))
          })(),
        }
      }) as any,
    })
    try {
      assert.equal(client.configured, true)
      await client.getView()
      assert.equal(seenUrl, `http://paired.invalid:18791${MODEL_CATALOG_PATH}`)
      assert.equal(seenAuthorization, 'Bearer oc-v5.paired')
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  test('首次拉取成功 → view 可用;TTL 内二次调用不再打网络', async () => {
    const calls: Call[] = []
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: { status: 200, body: CATALOG_BODY }, calls }),
    })
    const v1 = await client.getView()
    assert.equal(v1.securityEpoch, '5')
    assert.equal(v1.projectionRevision, 'proj-rev-1')
    assert.equal(v1.availabilityRevision, 'availability-1')
    assert.ok(v1.isRoutable('glm-5.2'))
    assert.ok(!v1.isRoutable('not-granted'))
    assert.equal(v1.isCodexModel('gpt-5.6-sol'), true)
    assert.equal(v1.resolve('glm-5.2')?.providerId, 'ark')
    assert.deepEqual(v1.resolve('gpt-5.6-sol')?.pricing, {
      inputPerMtok: '299',
      outputPerMtok: '1799',
      cacheReadPerMtok: '30',
      cacheWritePerMtok: '0',
      multiplier: '1.000',
    })

    await client.getView()
    assert.deepEqual(
      calls.map((c) => c.path),
      [MODEL_CATALOG_PATH], // TTL 内零网络
    )
    lkg.cleanup()
  })

  test('并发单飞:5 个并发 getView → 只有一次全量拉取', async () => {
    const calls: Call[] = []
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: { status: 200, body: CATALOG_BODY }, calls }),
    })
    await Promise.all([1, 2, 3, 4, 5].map(() => client.getView()))
    assert.equal(calls.filter((c) => c.path === MODEL_CATALOG_PATH).length, 1)
    lkg.cleanup()
  })

  test('token 携 projectionRevision + epoch,kind=local_catalog', async () => {
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: { status: 200, body: CATALOG_BODY } }),
    })
    const token = await client.getToken()
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    assert.deepEqual(decoded, {
      v: 1,
      kind: LOCAL_CATALOG_KIND,
      projectionRevision: 'proj-rev-1',
      securityEpoch: '5',
    })
    lkg.cleanup()
  })
})

describe('modelCatalogClient — provider availability routing refresh', () => {
  test('routing view checks narrow availability revision and refetches changed rows', async () => {
    const calls: string[] = []
    let revision = 'availability-1'
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: (async (url: string): Promise<any> => {
        const isEpoch = url.includes(MODEL_CATALOG_EPOCH_PATH)
        calls.push(isEpoch ? 'epoch' : 'catalog')
        const body = isEpoch
          ? { epoch: '5', availability_revision: revision }
          : {
              ...CATALOG_BODY,
              availability_revision: revision,
              models: CATALOG_BODY.models.map((model) => ({
                ...model,
                available: revision === 'availability-1',
              })),
            }
        return {
          statusCode: 200,
          body: (async function* () {
            yield Buffer.from(JSON.stringify(body), 'utf8')
          })(),
        }
      }) as any,
    })

    assert.equal((await client.getRoutingView()).isRoutable('glm-5.2'), true)
    revision = 'availability-2'
    const refreshed = await client.getRoutingView()
    assert.equal(refreshed.isRoutable('glm-5.2'), false)
    assert.deepEqual(calls, ['catalog', 'epoch', 'catalog'])
    lkg.cleanup()
  })

  test('routing refresh waits for ordinary refresh, then independently checks availability', async () => {
    const calls: string[] = []
    let now = 0
    let revision = 'availability-1'
    let releaseOrdinaryEpoch: (() => void) | null = null
    let ordinaryEpochStarted: (() => void) | null = null
    const ordinaryEpochReady = new Promise<void>((resolve) => {
      ordinaryEpochStarted = resolve
    })
    const ordinaryEpochBlocked = new Promise<void>((resolve) => {
      releaseOrdinaryEpoch = resolve
    })
    let epochCalls = 0
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      now: () => now,
      ttlMs: 1,
      fetcher: (async (url: string): Promise<any> => {
        const isEpoch = url.includes(MODEL_CATALOG_EPOCH_PATH)
        calls.push(isEpoch ? 'epoch' : 'catalog')
        if (isEpoch) {
          epochCalls++
          if (epochCalls === 1) {
            ordinaryEpochStarted!()
            await ordinaryEpochBlocked
          }
        }
        const body = isEpoch
          ? { epoch: '5', availability_revision: revision }
          : {
              ...CATALOG_BODY,
              availability_revision: revision,
              models: CATALOG_BODY.models.map((model) => ({
                ...model,
                available: revision === 'availability-1',
              })),
            }
        return {
          statusCode: 200,
          body: (async function* () {
            yield Buffer.from(JSON.stringify(body), 'utf8')
          })(),
        }
      }) as any,
    })

    assert.equal((await client.getRoutingView()).isRoutable('glm-5.2'), true)
    now = 2
    const ordinary = client.getView()
    await ordinaryEpochReady
    revision = 'availability-2'
    const routing = client.getRoutingView()
    releaseOrdinaryEpoch!()

    assert.equal((await ordinary).isRoutable('glm-5.2'), true)
    assert.equal((await routing).isRoutable('glm-5.2'), false)
    assert.deepEqual(calls, ['catalog', 'epoch', 'epoch', 'catalog'])
    lkg.cleanup()
  })

  test('old master wire defaults to available=true and legacy revision', () => {
    const legacy = parseCatalogResponse({
      ...CATALOG_BODY,
      availability_revision: undefined,
      models: CATALOG_BODY.models.map(({ ...model }) => model),
    })
    assert.equal(legacy.availabilityRevision, 'legacy')
    assert.equal(legacy.isRoutable('glm-5.2'), true)
  })

  test('runtime validator accepts zcode engine rows and rejects unknown engines', () => {
    const view = parseCatalogResponse({
      ...CATALOG_BODY,
      models: [
        ...CATALOG_BODY.models,
        {
          model_id: 'zcode-experimental',
          display_name: 'ZCode Experimental',
          engine: 'zcode',
          provider_id: 'zcode',
          context_window: 128000,
          supported_efforts: [],
          supports_vision: false,
          capability_zero: false,
          supports_thinking: false,
          default_effort: null,
        },
      ],
    })
    assert.equal(view.models.some((model) => model.engine === 'zcode' && model.modelId === 'zcode-experimental'), true)
    assert.throws(
      () => parseCatalogResponse({
        ...CATALOG_BODY,
        models: [{ ...CATALOG_BODY.models[0], engine: 'nope' }],
      }),
      /catalog row shape invalid/,
    )
  })
})

describe('modelCatalogClient — LKG + epoch 协议', () => {
  test('冷启从 LKG 读盘:必须先验 epoch;epoch 相等 → 用 LKG(不重拉全量)', async () => {
    const lkg = tmpLkg()
    writeFileSync(lkg.path, JSON.stringify(CATALOG_BODY))
    const calls: Call[] = []
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        catalog: { status: 200, body: CATALOG_BODY },
        epoch: { status: 200, body: { epoch: '5' } },
        calls,
      }),
    })
    const v = await client.getView()
    assert.equal(v.securityEpoch, '5')
    assert.deepEqual(
      calls.map((c) => c.path),
      [MODEL_CATALOG_EPOCH_PATH], // 只验了 epoch,没有重拉全量
    )
    lkg.cleanup()
  })

  test('LKG 存在但 epoch 漂移 → 强拉全量(新快照生效)', async () => {
    const lkg = tmpLkg()
    writeFileSync(lkg.path, JSON.stringify(CATALOG_BODY)) // epoch=5
    const calls: Call[] = []
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        epoch: { status: 200, body: { epoch: '6' } },
        catalog: { status: 200, body: { ...CATALOG_BODY, security_epoch: '6' } },
        calls,
      }),
    })
    const v = await client.getView()
    assert.equal(v.securityEpoch, '6')
    assert.deepEqual(
      calls.map((c) => c.path),
      [MODEL_CATALOG_EPOCH_PATH, MODEL_CATALOG_PATH],
    )
    lkg.cleanup()
  })

  test('epoch 漂移但全量拉不到 → 拒(**不得**回落到旧 LKG)', async () => {
    const lkg = tmpLkg()
    writeFileSync(lkg.path, JSON.stringify(CATALOG_BODY))
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        epoch: { status: 200, body: { epoch: '6' } },
        catalog: 'network-error',
      }),
    })
    await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
    lkg.cleanup()
  })

  test('epoch 端点不通 → 拒(证明不了新鲜就不许用 LKG)', async () => {
    const lkg = tmpLkg()
    writeFileSync(lkg.path, JSON.stringify(CATALOG_BODY))
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        epoch: 'network-error',
        catalog: { status: 200, body: CATALOG_BODY },
      }),
    })
    await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
    lkg.cleanup()
  })

  test('TTL 过期后:先验 epoch,相等则顺延(不重拉全量)', async () => {
    const lkg = tmpLkg()
    const calls: Call[] = []
    let now = 1_000_000
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      now: () => now,
      ttlMs: 30_000,
      fetcher: fakeFetcher({
        catalog: { status: 200, body: CATALOG_BODY },
        epoch: { status: 200, body: { epoch: '5' } },
        calls,
      }),
    })
    await client.getView() // 全量
    now += 31_000 // TTL 过期
    await client.getView() // 只验 epoch
    assert.deepEqual(
      calls.map((c) => c.path),
      [MODEL_CATALOG_PATH, MODEL_CATALOG_EPOCH_PATH],
    )
    lkg.cleanup()
  })

  test('LKG 落盘:成功拉取后写盘,内容可被新进程复用', async () => {
    const lkg = tmpLkg()
    const c1 = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: { status: 200, body: CATALOG_BODY } }),
    })
    await c1.getView()

    // 新进程(新 client):master 全量端点挂了,但 epoch 端点在 → 应能靠 LKG 起来
    const c2 = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        catalog: 'network-error',
        epoch: { status: 200, body: { epoch: '5' } },
      }),
    })
    const v = await c2.getView()
    assert.equal(v.projectionRevision, 'proj-rev-1')
    assert.equal(v.availabilityRevision, 'availability-1')
    lkg.cleanup()
  })
})

describe('modelCatalogClient — fail-closed(无 baked 回落)', () => {
  test('冷启无 LKG 且 master 不可达 → 拒(拒新 turn,不回落 baked 表)', async () => {
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: 'network-error' }),
    })
    await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
    lkg.cleanup()
  })

  test('master 返回 5xx / 404(未部署端点)→ 拒', async () => {
    const lkg = tmpLkg()
    for (const status of [404, 500, 503]) {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        fetcher: fakeFetcher({ catalog: { status, body: {} } }),
      })
      await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
    }
    lkg.cleanup()
  })

  test('响应形状非法 → 拒(不拿半个投影去判定)', async () => {
    const lkg = tmpLkg()
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({
        catalog: {
          status: 200,
          body: { models: [{ model_id: 'x' }], projection_revision: 'r', security_epoch: '1' },
        },
      }),
    })
    await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
    lkg.cleanup()
  })

  test('env 未注入(个人版 / 非托管容器)→ configured=false 且 getView 拒', async () => {
    const client = new ModelCatalogClient({ env: {}, fetcher: fakeFetcher({}) })
    assert.equal(client.configured, false)
    await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)
  })
})

describe('modelCatalogClient — agent_cost_overrides 字段在/不在', () => {
  test('字段缺席 → lookup 返回 null(fail-closed),不得默认 1.000', () => {
    const view = parseCatalogResponse(CATALOG_BODY)
    assert.equal(view.agentCostOverrides, null)
    assert.equal(lookupCatalogAgentMultiplier(view, 'coding-assistant'), null)
  })

  test('空字典 → 缺该 agent 按 1.000(明确无 override)', () => {
    const view = parseCatalogResponse({ ...CATALOG_BODY, agent_cost_overrides: {} })
    assert.ok(view.agentCostOverrides != null)
    assert.equal(view.agentCostOverrides.size, 0)
    assert.equal(lookupCatalogAgentMultiplier(view, 'coding-assistant'), '1.000')
  })

  test('有 override → 返回下发值;其它 agent 仍 1.000', () => {
    const view = parseCatalogResponse({
      ...CATALOG_BODY,
      agent_cost_overrides: { 'coding-assistant': '1.500' },
    })
    assert.equal(lookupCatalogAgentMultiplier(view, 'coding-assistant'), '1.500')
    assert.equal(lookupCatalogAgentMultiplier(view, 'explorer'), '1.000')
  })

  test('空字典必须落入 LKG,冷启不能把「明确无 override」丢成「没拿到字段」', async () => {
    const lkg = tmpLkg()
    const body = { ...CATALOG_BODY, agent_cost_overrides: {} }
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      ttlMs: 60_000,
      fetcher: fakeFetcher({
        catalog: { status: 200, body },
        epoch: { status: 200, body: { epoch: '5' } },
      }),
    })
    const first = await client.getView()
    assert.equal(lookupCatalogAgentMultiplier(first, 'coding-assistant'), '1.000')
    client._resetForTests()
    const second = await client.getView()
    assert.equal(lookupCatalogAgentMultiplier(second, 'coding-assistant'), '1.000')
    lkg.cleanup()
  })

  test('override TTL 过期且全量刷新失败 → lookup 返回 null,不得沿用陈旧 1.000', async () => {
    const lkg = tmpLkg()
    let now = 0
    let catalogOk = true
    const body = { ...CATALOG_BODY, agent_cost_overrides: {} }
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      now: () => now,
      ttlMs: 60_000,
      // biome-ignore lint/suspicious/noExplicitAny: 测试桩
      fetcher: (async (url: string): Promise<any> => {
        if (url.includes(MODEL_CATALOG_EPOCH_PATH)) {
          return {
            statusCode: 200,
            body: (async function* () {
              yield Buffer.from(JSON.stringify({ epoch: '5' }), 'utf8')
            })(),
          }
        }
        if (!catalogOk) throw new Error('ECONNREFUSED')
        return {
          statusCode: 200,
          body: (async function* () {
            yield Buffer.from(JSON.stringify(body), 'utf8')
          })(),
        }
      }) as any,
    })
    assert.equal(await client.lookupAgentCostMultiplier('coding-assistant'), '1.000')
    now += AGENT_COST_OVERRIDE_TTL_MS + 1
    catalogOk = false
    assert.equal(await client.lookupAgentCostMultiplier('coding-assistant'), null)
    lkg.cleanup()
  })
})

describe('modelCatalogClient — cross-caller full-fetch singleflight', () => {
  test('cold getView 与 agent multiplier lookup 共用一次全量拉取', async () => {
    const calls: Call[] = []
    const lkg = tmpLkg()
    const body = { ...CATALOG_BODY, agent_cost_overrides: { 'coding-assistant': '1.500' } }
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: lkg.path,
      fetcher: fakeFetcher({ catalog: { status: 200, body }, calls }),
    })
    const [view, multiplier] = await Promise.all([
      client.getView(),
      client.lookupAgentCostMultiplier('coding-assistant'),
    ])
    assert.equal(view.securityEpoch, '5')
    assert.equal(multiplier, '1.500')
    assert.equal(calls.filter((call) => call.path === MODEL_CATALOG_PATH).length, 1)
    lkg.cleanup()
  })
})

test('late old epoch validation cannot overwrite a newer agent-override full fetch', async () => {
  const lkg = tmpLkg()
  let now = 1
  let catalogCalls = 0
  let releaseEpoch!: () => void
  const epochGate = new Promise<void>((resolve) => { releaseEpoch = resolve })
  const oldBody = { ...CATALOG_BODY, projection_revision: 'old', agent_cost_overrides: { a: '1.000' } }
  const newBody = { ...CATALOG_BODY, projection_revision: 'new', agent_cost_overrides: { a: '2.000' } }
  const response = (body: unknown) => ({
    statusCode: 200,
    body: (async function* () { yield Buffer.from(JSON.stringify(body), 'utf8') })(),
  })
  const client = new ModelCatalogClient({
    env: ENV,
    lkgPath: lkg.path,
    now: () => now,
    ttlMs: 10,
    fetcher: (async (url: string): Promise<any> => {
      if (url.includes(MODEL_CATALOG_EPOCH_PATH)) {
        await epochGate
        return response({ epoch: '5', availability_revision: 'availability-1' })
      }
      catalogCalls += 1
      return response(catalogCalls === 1 ? oldBody : newBody)
    }) as any,
  })
  await client.getView()
  now += AGENT_COST_OVERRIDE_TTL_MS + 1
  const lateValidation = client.getView()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(await client.lookupAgentCostMultiplier('a'), '2.000')
  releaseEpoch()
  const finalView = await lateValidation
  assert.equal(finalView.projectionRevision, 'new')
  assert.equal(lookupCatalogAgentMultiplier(finalView, 'a'), '2.000')
  lkg.cleanup()
})


const BOX_OWNER_MODEL = 'box-api-claude-haiku-5-5'
function boxOwnerBody(current: boolean) {
  return { ...CATALOG_BODY,
    ...(current ? { projection_format: MODEL_CATALOG_PROJECTION_FORMAT } : {}),
    // Keep pricing on the legacy cache so a pricing upgrade cannot mask this test.
    models: [{ ...CATALOG_BODY.models[0], model_id: BOX_OWNER_MODEL, provider_id: 'box_cli',
      supports_thinking: false, supported_efforts: ['low'],
      ...(current ? { context_owner: 'box-native-v1' } : {}) }] }
}

describe('OCV5-518 owner projection and cold LKG upgrade', () => {
  test('same epoch and pricing automatically upgrade a legacy LKG and preserve owner across another cold start', async () => {
    const lkg = tmpLkg()
    try {
      writeFileSync(lkg.path, JSON.stringify(boxOwnerBody(false)))
      const calls: Call[] = []
      const fetcher = fakeFetcher({ calls,
        epoch: { status: 200, body: { epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT } },
        catalog: { status: 200, body: boxOwnerBody(true) } })
      const client = new ModelCatalogClient({ env: ENV, lkgPath: lkg.path, fetcher })
      const view = await client.getView()
      assert.equal(view.resolve(BOX_OWNER_MODEL)?.contextOwner, 'box-native-v1')
      assert.equal(view.projectionFormat, MODEL_CATALOG_PROJECTION_FORMAT)
      assert.deepEqual(calls.map(c => c.path), [MODEL_CATALOG_EPOCH_PATH, MODEL_CATALOG_PATH])
      const persisted = JSON.parse(readFileSync(lkg.path, 'utf8'))
      assert.equal(persisted.models[0].context_owner, 'box-native-v1')
      assert.equal(persisted.projection_format, MODEL_CATALOG_PROJECTION_FORMAT)
      calls.length = 0
      const cold = await new ModelCatalogClient({ env: ENV, lkgPath: lkg.path, fetcher }).getView()
      assert.equal(cold.resolve(BOX_OWNER_MODEL)?.contextOwner, 'box-native-v1')
      assert.deepEqual(calls.map(c => c.path), [MODEL_CATALOG_EPOCH_PATH])
      const token = JSON.parse(Buffer.from(await client.getToken(), 'base64url').toString())
      assert.deepEqual(token, { v: 1, kind: LOCAL_CATALOG_KIND, projectionRevision: CATALOG_BODY.projection_revision, securityEpoch: '5' })
    } finally { lkg.cleanup() }
  })

  test('old-master response retains legacy format and upgrades after the master changes at the same epoch', async () => {
    const lkg = tmpLkg()
    let current = false
    let full = 0
    const response = (body: unknown) => ({ statusCode: 200,
      body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() })
    try {
      const client = new ModelCatalogClient({ env: ENV, lkgPath: lkg.path,
        fetcher: (async (url: string) => {
          if (url.includes(MODEL_CATALOG_EPOCH_PATH)) return response({ epoch: '5', availability_revision: 'availability-1', ...(current ? { projection_format: MODEL_CATALOG_PROJECTION_FORMAT } : {}) })
          full++; return response(boxOwnerBody(current))
        }) as any })
      assert.equal((await client.getView()).projectionFormat, 1)
      assert.equal((await client.getRoutingView()).resolve(BOX_OWNER_MODEL)?.contextOwner, undefined)
      assert.equal(full, 1)
      current = true
      assert.equal((await client.getRoutingView()).resolve(BOX_OWNER_MODEL)?.contextOwner, 'box-native-v1')
      assert.equal(full, 2)
    } finally { lkg.cleanup() }
  })

  test('a new format state cannot reuse an earlier in-flight legacy full response', async () => {
    const lkg = tmpLkg()
    let full = 0
    let releaseOld!: () => void
    const oldGate = new Promise<void>(r => { releaseOld = r })
    const response = (body: unknown) => ({ statusCode: 200,
      body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() })
    try {
      const client = new ModelCatalogClient({ env: ENV, lkgPath: lkg.path, now: () => AGENT_COST_OVERRIDE_TTL_MS + 1,
        fetcher: (async (url: string) => {
          if (url.includes(MODEL_CATALOG_EPOCH_PATH)) return response({ epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT })
          full++
          if (full === 2) await oldGate
          return response({ ...boxOwnerBody(full >= 3), agent_cost_overrides: { a: full >= 3 ? '2.000' : '1.000' } })
        }) as any })
      await client.getView()
      // Force the independent override refresh to begin before the format probe.
      ;(client as any).agentOverridesVerifiedAt = 0
      const oldFull = client.lookupAgentCostMultiplier('a')
      await new Promise(r => setTimeout(r, 0))
      assert.equal(full, 2)
      const routing = client.getRoutingView()
      await new Promise(r => setTimeout(r, 0))
      releaseOld()
      await oldFull
      const view = await routing
      assert.equal(view.projectionFormat, MODEL_CATALOG_PROJECTION_FORMAT)
      assert.equal(view.resolve(BOX_OWNER_MODEL)?.contextOwner, 'box-native-v1')
      assert.equal(full, 3)
    } finally { releaseOld?.(); lkg.cleanup() }
  })

  test('malformed or future projection formats and forged owner rows remain rejected', () => {
    for (const projection_format of [null, '2', 0, 3]) {
      assert.throws(() => parseCatalogResponse({ ...boxOwnerBody(true), projection_format }), ModelCatalogUnavailableError)
    }
    for (const extra of [{ context_owner: 'other' }, { provider_id: 'ark' }, { model_id: 'glm-5.2' }, { engine: 'codex' }]) {
      const body = boxOwnerBody(true)
      assert.throws(() => parseCatalogResponse({ ...body, models: [{ ...body.models[0], ...extra }] }), ModelCatalogUnavailableError)
    }
  })

  test('format drift with an unavailable full response does not bless the legacy LKG', async () => {
    const lkg = tmpLkg()
    try {
      writeFileSync(lkg.path, JSON.stringify(boxOwnerBody(false)))
      const client = new ModelCatalogClient({ env: ENV, lkgPath: lkg.path,
        fetcher: fakeFetcher({ epoch: { status: 200, body: { epoch: '5', projection_format: MODEL_CATALOG_PROJECTION_FORMAT } }, catalog: 'network-error' }) })
      await assert.rejects(client.getView(), ModelCatalogUnavailableError)
      assert.equal(JSON.parse(readFileSync(lkg.path, 'utf8')).projection_format, undefined)
    } finally { lkg.cleanup() }
  })
})

test('OCV5-518 format upgrade cannot reuse an in-flight snapshot with stale routing availability', async () => {
  const lkg = tmpLkg()
  let full = 0
  let releaseOld!: () => void
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
  const response = (body: unknown) => ({ statusCode: 200,
    body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() })
  try {
    const client = new ModelCatalogClient({ env: ENV, lkgPath: lkg.path,
      now: () => AGENT_COST_OVERRIDE_TTL_MS + 1,
      fetcher: (async (url: string) => {
        if (url.includes(MODEL_CATALOG_EPOCH_PATH)) return response({ epoch: '5',
          availability_revision: 'availability-2', projection_format: MODEL_CATALOG_PROJECTION_FORMAT })
        full++
        if (full === 2) await oldGate
        const body = boxOwnerBody(full >= 2)
        return response({ ...body, availability_revision: full >= 3 ? 'availability-2' : 'availability-1',
          models: body.models.map(row => ({ ...row, available: full < 3 })),
          agent_cost_overrides: { a: '1.000' } })
      }) as any })
    await client.getView()
    ;(client as any).agentOverridesVerifiedAt = 0
    const earlierFull = client.lookupAgentCostMultiplier('a')
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(full, 2)
    const routing = client.getRoutingView()
    await new Promise(resolve => setTimeout(resolve, 0))
    releaseOld()
    await earlierFull
    const view = await routing
    assert.equal(view.availabilityRevision, 'availability-2')
    assert.equal(view.isRoutable(BOX_OWNER_MODEL), false)
    assert.equal(full, 3)
  } finally { releaseOld?.(); lkg.cleanup() }
})

describe('OCV5-745 — 409 MODEL_CONFIG_CHANGED_RETRY_TURN self-healing & anti-storm', () => {
  test('409 invalidation refreshes constant-epoch LKG + memory snapshot and updates projectionRevision', async () => {
    const lkg = tmpLkg()
    let masterProjRev = 'proj-rev-old'
    const calls: string[] = []
    const response = (body: unknown) => ({
      statusCode: 200,
      body: (async function* () { yield Buffer.from(JSON.stringify(body)) })(),
    })
    try {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        fetcher: (async (url: string) => {
          const isEpoch = url.includes(MODEL_CATALOG_EPOCH_PATH)
          calls.push(isEpoch ? 'epoch' : 'catalog')
          return response(
            isEpoch
              ? { epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }
              : { ...CATALOG_BODY, projection_format: MODEL_CATALOG_PROJECTION_FORMAT, projection_revision: masterProjRev },
          )
        }) as any,
      })

      const v1 = await client.getView()
      assert.equal(v1.projectionRevision, 'proj-rev-old')
      assert.deepEqual(calls, ['catalog'])

      // Master changes per-uid projection WITHOUT bumping security_epoch or projection_format.
      masterProjRev = 'proj-rev-new'
      // Before 409 invalidation, TTL shortcut keeps returning stale revision.
      assert.equal((await client.getView()).projectionRevision, 'proj-rev-old')
      assert.deepEqual(calls, ['catalog'])

      // Simulate 409 MODEL_CONFIG_CHANGED_RETRY_TURN trigger.
      const v2 = await client.invalidateOnConfigChanged('409_test')
      assert.equal(v2?.projectionRevision, 'proj-rev-new')
      assert.deepEqual(calls, ['catalog', 'catalog'])

      // Both in-memory snapshot and on-disk LKG now hold the refreshed projection_revision.
      assert.equal((await client.getView()).projectionRevision, 'proj-rev-new')
      const tok = JSON.parse(Buffer.from(await client.getToken(), 'base64url').toString('utf8'))
      assert.equal(tok.projectionRevision, 'proj-rev-new')
      const persisted = JSON.parse(readFileSync(lkg.path, 'utf8'))
      assert.equal(persisted.projection_revision, 'proj-rev-new')
    } finally {
      lkg.cleanup()
    }
  })

  test('failed 409 refetch preserves on-disk LKG and keeps forceFullFetch until master recovers', async () => {
    const lkg = tmpLkg()
    let failMaster = false
    let masterProjRev = 'proj-rev-1'
    const calls: string[] = []
    try {
      writeFileSync(lkg.path, JSON.stringify({
        ...CATALOG_BODY,
        projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
        projection_revision: 'proj-rev-1',
      }))
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        fetcher: (async (url: string) => {
          const isEpoch = url.includes(MODEL_CATALOG_EPOCH_PATH)
          calls.push(isEpoch ? 'epoch' : 'catalog')
          if (!isEpoch && failMaster) {
            return { statusCode: 503, body: (async function* () { yield Buffer.from('down') })() }
          }
          const body = isEpoch
            ? { epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }
            : { ...CATALOG_BODY, projection_format: MODEL_CATALOG_PROJECTION_FORMAT, projection_revision: masterProjRev }
          return { statusCode: 200, body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() }
        }) as any,
      })

      assert.equal((await client.getView()).projectionRevision, 'proj-rev-1')
      masterProjRev = 'proj-rev-2'
      failMaster = true

      await assert.rejects(() => client.invalidateOnConfigChanged('409_fail'), ModelCatalogUnavailableError)
      // On-disk LKG must NOT be deleted when refetch fails.
      assert.equal(existsSync(lkg.path), true)
      assert.equal(JSON.parse(readFileSync(lkg.path, 'utf8')).projection_revision, 'proj-rev-1')

      // Still failing closed while master is down, not falling back to stale LKG via epoch match.
      await assert.rejects(() => client.getView(), ModelCatalogUnavailableError)

      // Once master recovers, next getView retries full fetch and heals.
      failMaster = false
      const recovered = await client.getView()
      assert.equal(recovered.projectionRevision, 'proj-rev-2')
      assert.equal(JSON.parse(readFileSync(lkg.path, 'utf8')).projection_revision, 'proj-rev-2')
    } finally {
      lkg.cleanup()
    }
  })

  test('anti-storm: concurrent 409s share single-flight and cooldown throttles rapid rolling-deploy retries', async () => {
    const lkg = tmpLkg()
    let nowMs = 10_000
    let fullFetches = 0
    let releaseFetch!: () => void
    const gate = new Promise<void>((r) => { releaseFetch = r })
    let gated = false
    try {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        now: () => nowMs,
        configChangedCooldownMs: DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
        fetcher: (async (url: string) => {
          if (url.includes(MODEL_CATALOG_EPOCH_PATH)) {
            return {
              statusCode: 200,
              body: (async function* () {
                yield Buffer.from(JSON.stringify({ epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }))
              })(),
            }
          }
          fullFetches += 1
          if (gated) await gate
          return {
            statusCode: 200,
            body: (async function* () {
              yield Buffer.from(JSON.stringify({
                ...CATALOG_BODY,
                projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
                projection_revision: `proj-rev-${fullFetches}`,
              }))
            })(),
          }
        }) as any,
      })

      await client.getView()
      assert.equal(fullFetches, 1)

      // Concurrent storm (409s + getView/getRoutingView) coalesces into 1 full fetch.
      gated = true
      const storm = [
        client.invalidateOnConfigChanged('t1'),
        client.invalidateOnConfigChanged('t2'),
        client.invalidateOnConfigChanged('t3'),
        client.getView(),
        client.getRoutingView(),
      ]
      await new Promise((r) => setTimeout(r, 0))
      assert.equal(fullFetches, 2)
      releaseFetch()
      const settled = await Promise.all(storm)
      for (const v of settled) assert.equal(v?.projectionRevision, 'proj-rev-2')

      // Repeated 409s within cooldown (< DEFAULT_CONFIG_CHANGED_COOLDOWN_MS) do NOT hammer master.
      gated = false
      nowMs += DEFAULT_CONFIG_CHANGED_COOLDOWN_MS - 1
      const throttled = await client.invalidateOnConfigChanged('within_cooldown')
      assert.equal(throttled?.projectionRevision, 'proj-rev-2')
      assert.equal(fullFetches, 2)

      // Once cooldown elapses, next 409 performs a fresh full fetch.
      nowMs += 1
      const postCooldown = await client.invalidateOnConfigChanged('after_cooldown')
      assert.equal(postCooldown?.projectionRevision, 'proj-rev-3')
      assert.equal(fullFetches, 3)
    } finally {
      releaseFetch?.()
      lkg.cleanup()
    }
  })

  test('pre-invalidation in-flight full fetch cannot overwrite LKG or clear forceFullFetch', async () => {
    const lkg = tmpLkg()
    let full = 0
    let releaseEarly!: () => void
    const earlyGate = new Promise<void>((r) => { releaseEarly = r })
    try {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        fetcher: (async (url: string) => {
          if (url.includes(MODEL_CATALOG_EPOCH_PATH)) {
            return {
              statusCode: 200,
              body: (async function* () {
                yield Buffer.from(JSON.stringify({ epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }))
              })(),
            }
          }
          full += 1
          const myCall = full
          if (myCall === 1) await earlyGate
          return {
            statusCode: 200,
            body: (async function* () {
              yield Buffer.from(JSON.stringify({
                ...CATALOG_BODY,
                projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
                projection_revision: myCall === 1 ? 'stale-inflight' : 'fresh-post-409',
              }))
            })(),
          }
        }) as any,
      })

      const earlyViewPromise = client.getView()
      await new Promise((r) => setTimeout(r, 0))
      assert.equal(full, 1)

      const invalidationPromise = client.invalidateOnConfigChanged('race_409')
      await new Promise((r) => setTimeout(r, 0))
      // Post-invalidation fetch waits for early in-flight fetch to drain first.
      assert.equal(full, 1)
      releaseEarly()

      const [earlyResult, healedResult] = await Promise.all([earlyViewPromise, invalidationPromise])
      assert.equal(earlyResult.projectionRevision, 'stale-inflight')
      assert.equal(healedResult?.projectionRevision, 'fresh-post-409')
      assert.equal(full, 2)
      assert.equal((await client.getView()).projectionRevision, 'fresh-post-409')
      assert.equal(JSON.parse(readFileSync(lkg.path, 'utf8')).projection_revision, 'fresh-post-409')
    } finally {
      releaseEarly?.()
      lkg.cleanup()
    }
  })

  test('proactive projection_algo_version: compatible with legacy master and refreshes on version change', async () => {
    const lkg = tmpLkg()
    let masterAlgo: string | undefined
    let masterProjRev = 'proj-legacy'
    const calls: string[] = []
    try {
      // Seed LKG written by legacy master (no projection_algo_version).
      writeFileSync(lkg.path, JSON.stringify({
        ...CATALOG_BODY,
        projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
        projection_revision: 'proj-legacy',
      }))
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        ttlMs: 0,
        fetcher: (async (url: string) => {
          const isEpoch = url.includes(MODEL_CATALOG_EPOCH_PATH)
          calls.push(isEpoch ? 'epoch' : 'catalog')
          const body = isEpoch
            ? {
                epoch: '5',
                availability_revision: 'availability-1',
                projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
                ...(masterAlgo ? { projection_algo_version: masterAlgo } : {}),
              }
            : {
                ...CATALOG_BODY,
                projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
                ...(masterAlgo ? { projection_algo_version: masterAlgo } : {}),
                projection_revision: masterProjRev,
              }
          return { statusCode: 200, body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() }
        }) as any,
      })

      // Legacy master omits projection_algo_version -> matches legacy LKG with 0 full fetches.
      assert.equal((await client.getView()).projectionRevision, 'proj-legacy')
      assert.deepEqual(calls, ['epoch'])

      // Master upgrades and starts emitting projection_algo_version -> proactive refetch before any 409!
      masterAlgo = 'algo-0001'
      masterProjRev = 'proj-v2'
      assert.equal((await client.getView()).projectionRevision, 'proj-v2')
      assert.deepEqual(calls, ['epoch', 'epoch', 'catalog'])

      // Next epoch check matches algo-0001 -> no extra full fetch.
      assert.equal((await client.getView()).projectionRevision, 'proj-v2')
      assert.deepEqual(calls, ['epoch', 'epoch', 'catalog', 'epoch'])
      assert.equal(JSON.parse(readFileSync(lkg.path, 'utf8')).projection_algo_version, 'algo-0001')
    } finally {
      lkg.cleanup()
    }
  })

  test('singleton triggerLocalCatalogRefreshOnConfigChanged initiates refresh without rejecting', async () => {
    const lkg = tmpLkg()
    let masterProjRev = 'proj-a'
    try {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        fetcher: (async (url: string) => {
          const body = url.includes(MODEL_CATALOG_EPOCH_PATH)
            ? { epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }
            : { ...CATALOG_BODY, projection_format: MODEL_CATALOG_PROJECTION_FORMAT, projection_revision: masterProjRev }
          return { statusCode: 200, body: (async function* () { yield Buffer.from(JSON.stringify(body)) })() }
        }) as any,
      })
      _setModelCatalogClientForTests(client)
      assert.equal((await client.getView()).projectionRevision, 'proj-a')

      masterProjRev = 'proj-b'
      triggerLocalCatalogRefreshOnConfigChanged('unit_wire_hook')
      // Next getView joins the synchronously launched single-flight refresh.
      assert.equal((await client.getView()).projectionRevision, 'proj-b')
      assert.equal((await invalidateModelCatalogOnConfigChanged('unit_await'))?.projectionRevision, 'proj-b')
    } finally {
      _setModelCatalogClientForTests(null)
      lkg.cleanup()
    }
  })

  test('B1: throttled 409 during cooldown promotes deferred full refetch after cooldown even within 30s TTL', async () => {
    const lkg = tmpLkg()
    let nowMs = 1_000
    let masterProjRev = 'rev-v1'
    let fullFetches = 0
    try {
      const client = new ModelCatalogClient({
        env: ENV,
        lkgPath: lkg.path,
        now: () => nowMs,
        configChangedCooldownMs: DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
        fetcher: (async (url: string) => {
          if (url.includes(MODEL_CATALOG_EPOCH_PATH)) {
            return {
              statusCode: 200,
              body: (async function* () {
                yield Buffer.from(JSON.stringify({ epoch: '5', availability_revision: 'availability-1', projection_format: MODEL_CATALOG_PROJECTION_FORMAT }))
              })(),
            }
          }
          fullFetches += 1
          if (fullFetches === 2) {
            // Simulate response arriving at t=1050 so snapshot.verifiedAt=1050.
            nowMs = 1_050
          }
          return {
            statusCode: 200,
            body: (async function* () {
              yield Buffer.from(JSON.stringify({
                ...CATALOG_BODY,
                projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
                projection_revision: masterProjRev,
              }))
            })(),
          }
        }) as any,
      })

      await client.getView()
      assert.equal(fullFetches, 1)

      // t=1000ms: Egress upgraded ahead of master -> 409 refetch completes at t=1050 with old rev-v1.
      const r1 = await client.invalidateOnConfigChanged('rolling_first_409')
      assert.equal(r1?.projectionRevision, 'rev-v1')
      assert.equal(fullFetches, 2)

      // t=1200ms: Master rolls out new projection rev-v2.
      masterProjRev = 'rev-v2'

      // t=1500ms: Another 409 within 3000ms cooldown is throttled (no network call), queues deferred refresh.
      nowMs = 1_500
      const throttled = await client.invalidateOnConfigChanged('rolling_second_409_throttled')
      assert.equal(throttled?.projectionRevision, 'rev-v1')
      assert.equal(fullFetches, 2)

      // t=4500ms: Cooldown elapsed (4500 >= 4000) while 30s TTL from 1050 has NOT expired.
      // getToken()/getView() promotes the deferred refresh and recovers rev-v2 without another 409.
      nowMs = 4_500
      const healedToken = await client.getToken()
      const decoded = JSON.parse(Buffer.from(healedToken, 'base64url').toString('utf8'))
      assert.equal(decoded.projectionRevision, 'rev-v2')
      assert.equal((await client.getView()).projectionRevision, 'rev-v2')
      assert.equal(fullFetches, 3)
    } finally {
      lkg.cleanup()
    }
  })
})


describe('container catalog input boundaries', () => {
  test('fixed reads pin a resolved pair; a cold miss observes later direct injection', async () => {
    const lkg = tmpLkg()
    try {
      const env: NodeJS.ProcessEnv = { OPENCLAUDE_HOME: lkg.path }
      const calls: Call[] = []
      const fetcher = fakeFetcher({ catalog: { status: 200, body: CATALOG_BODY }, calls })
      const client = new ModelCatalogClient({ env, fetcher, lkgPath: lkg.path })
      assert.equal(client.configured, false)
      await assert.rejects(client.getView(), ModelCatalogUnavailableError)
      assert.equal(calls.length, 0)
      Object.assign(env, ENV)
      assert.equal(client.configured, true)
      assert.equal((await client.getView()).securityEpoch, '5')
      const rpc = bindCatalogRpc(env, () => { throw new Error('must not re-read settings') }, fetcher)
      env.OPENCLAUDE_V3_CONTAINER_TOKEN = undefined
      assert.equal(rpc.configured, true)
      assert.equal(client.configured, false)
      assert.throws(() => Reflect.apply(rpc.read, rpc, ['/not-catalog', new AbortController().signal]),
        /unsupported catalog operation/)
      assert.deepEqual(calls, [{ path: MODEL_CATALOG_PATH }])
    } finally {
      lkg.cleanup()
    }
  })

  test('vision, launch and pricing share one flight; replacements apply at the next operation', async () => {
    const a = tmpLkg()
    const b = tmpLkg()
    const calls: Call[] = []
    const models = CATALOG_BODY.models.map((row) => ({
      ...row, supports_vision: row.model_id === 'glm-5.2',
    }))
    const client = new ModelCatalogClient({
      env: ENV,
      lkgPath: a.path,
      fetcher: fakeFetcher({ calls, catalog: { status: 200, body: { ...CATALOG_BODY, models } } }),
    })
    try {
      _setModelCatalogClientForTests(client)
      const launch = launchCatalog()
      const price = pricingCatalog()
      assert.equal('getToken' in price, false)
      assert.equal('invalidateOnConfigChanged' in launch, false)
      const [model, view, prices] = await Promise.all([
        visionCatalog.select(['missing', 'gpt-5.6-sol', 'glm-latest']),
        launch.getView(),
        price.getView(),
      ])
      assert.equal(model, 'glm-5.2')
      assert.equal(view, await getModelCatalogClient().getView())
      assert.deepEqual(Object.keys(prices.resolve('glm-5.2') ?? {}), ['pricing'])
      assert.equal(prices.resolve(prices.canonicalize('glm-latest'))?.pricing.multiplier, '1.000')
      assert.equal(calls.length, 1)
      const next = new ModelCatalogClient({
        env: ENV, lkgPath: b.path,
        fetcher: fakeFetcher({ calls, catalog: { status: 200, body: { ...CATALOG_BODY, security_epoch: '6' } } }),
      })
      _setModelCatalogClientForTests(next)
      assert.equal(await launch.getToken(), await client.getToken())
      assert.notEqual(await launch.getToken(), await visionCatalog.getToken())
      assert.equal(await launchCatalog().getToken(), await visionCatalog.getToken())
      assert.equal(await visionCatalog.select(['glm-latest']), null)
      assert.equal(calls.length, 2)
    } finally {
      _setModelCatalogClientForTests(null)
      a.cleanup()
      b.cleanup()
    }
  })
})
