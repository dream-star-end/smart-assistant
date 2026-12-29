import assert from 'node:assert/strict'
import { describe, it, test } from 'node:test'

import { AutoDreamPolicyClient, parseAutoDreamPolicy } from '../autoDreamPolicy.js'
import { Gateway, normalizeAutoDreamSchedule } from '../server.js'

describe('parseAutoDreamPolicy', () => {
  it('accepts a complete enabled policy', () => {
    assert.deepEqual(
      parseAutoDreamPolicy({
        enabled: true,
        mode: 'legacy_memory_v1',
        modelId: 'deepseek-v4-flash',
        modelName: 'DeepSeek V4 Flash',
        minIntervalHours: 24,
        minNewSessions: 5,
      }),
      {
        enabled: true,
        mode: 'legacy_memory_v1',
        modelId: 'deepseek-v4-flash',
        modelName: 'DeepSeek V4 Flash',
        minIntervalHours: 24,
        minNewSessions: 5,
      },
    )
  })

  it('fails closed for malformed, too-frequent, or partial policies', () => {
    for (const raw of [
      null,
      [],
      { enabled: true },
      { enabled: true, modelId: 'x', modelName: 'X', minIntervalHours: 23, minNewSessions: 5 },
      { enabled: true, modelId: 'x', modelName: 'X', minIntervalHours: 24, minNewSessions: 0 },
      { enabled: 'true', modelId: 'x', modelName: 'X', minIntervalHours: 24, minNewSessions: 5 },
    ]) {
      assert.deepEqual(parseAutoDreamPolicy(raw), { enabled: false })
    }
  })
})

describe('AutoDreamPolicyClient freshness', () => {
  const enabled = {
    enabled: true,
    mode: 'legacy_memory_v1',
    modelId: 'deepseek-v4-flash',
    modelName: 'DeepSeek V4 Flash',
    minIntervalHours: 24,
    minNewSessions: 5,
  }

  function body(value: unknown) {
    return {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(value))
      },
    }
  }

  it('never reuses a positive policy across triggers', async () => {
    let calls = 0
    const client = new AutoDreamPolicyClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'token',
      },
      fetcher: (async () => {
        calls++
        return { statusCode: 200, body: body(enabled) }
      }) as never,
    })
    assert.equal((await client.get())?.enabled, true)
    assert.equal((await client.get())?.enabled, true)
    assert.equal(calls, 2)
  })

  it('forced fresh read bypasses the fail-closed negative cache before claim', async () => {
    let calls = 0
    const client = new AutoDreamPolicyClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'token',
      },
      fetcher: (async () => {
        calls++
        return { statusCode: 200, body: body(calls === 1 ? { enabled: false } : enabled) }
      }) as never,
    })
    assert.deepEqual(await client.get(), { enabled: false })
    assert.deepEqual(await client.get(), { enabled: false })
    assert.equal(calls, 1, 'ordinary fail-closed reads may reuse the short negative cache')
    assert.equal((await client.get({ fresh: true }))?.enabled, true)
    assert.equal(calls, 2)
  })

  it('transient outage (5xx or network error) returns null without caching disabled for 30s', async () => {
    let calls = 0
    const client = new AutoDreamPolicyClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'token',
      },
      fetcher: (async () => {
        calls++
        if (calls === 1) return { statusCode: 503, body: body({ error: 'restarting' }) }
        if (calls === 2) throw new Error('ECONNRESET')
        return { statusCode: 200, body: body(enabled) }
      }) as never,
    })
    assert.equal(await client.get(), null)
    assert.equal(await client.get(), null)
    assert.equal((await client.get())?.enabled, true)
    assert.equal(calls, 3)
  })
})

describe('Auto-Dream schedule authority boundary', () => {
  it('normalizes a schedule to the authoritative agent, id, and local delivery', () => {
    const normalized = normalizeAutoDreamSchedule(
      JSON.stringify({
        id: 'model-selected-id',
        agent: 'other-agent',
        schedule: '0 9 * * 1',
        prompt: '每周整理本周计划',
        deliver: 'local',
        enabled: true,
      }),
      'main',
      'auto-dream-authoritative-id',
    )
    assert.deepEqual(normalized, {
      id: 'auto-dream-authoritative-id',
      agent: 'main',
      schedule: '0 9 * * 1',
      prompt: '每周整理本周计划',
      deliver: 'local',
      enabled: true,
    })
  })

  it('rejects model-authored external delivery and peer targeting fields', () => {
    assert.throws(
      () =>
        normalizeAutoDreamSchedule(
          JSON.stringify({
            schedule: '0 9 * * 1',
            prompt: 'send externally',
            deliver: 'user',
          }),
          'main',
          'auto-dream-id',
        ),
      /AUTO_DREAM_SCHEDULE_INVALID/,
    )
    assert.throws(
      () =>
        normalizeAutoDreamSchedule(
          JSON.stringify({
            schedule: '0 9 * * 1',
            prompt: 'send externally',
            deliver: 'local',
            deliverTarget: 'attacker-selected-peer',
          }),
          'main',
          'auto-dream-id',
        ),
      /AUTO_DREAM_SCHEDULE_UNKNOWN_FIELD/,
    )
  })
})

const structuredOutput = {
  summary: 'ok',
  done: true,
  userProposals: [],
  platformFindings: [],
}

function makeGateway(model: string) {
  const gateway = Object.create(Gateway.prototype) as any
  const calls = {
    getOrCreate: [] as any[],
    submit: [] as any[],
    destroy: [] as string[],
  }
  gateway.deps = { config: { defaults: { model: 'glm-5.2' } } }
  gateway._getAgentsConfig = async () => ({
    default: 'main',
    agents: [{ id: 'main', model: 'glm-5.2' }],
  })
  gateway.sessions = {
    getOrCreate: async (input: any) => {
      calls.getOrCreate.push(input)
      return {
        model,
        runner: {
          engineId: model === 'deepseek-v4-flash' || model === 'MiniMax-M3' ? 'ccb' : 'codex',
        },
      }
    },
    submit: async (
      _session: unknown,
      _prompt: string,
      onEvent: (event: any) => void,
      _effort: string,
      _model: string,
      requestId?: string,
      _parent?: unknown,
      options?: unknown,
    ) => {
      calls.submit.push({ requestId, options })
      if (model === 'gpt-5.6-terra') {
        onEvent({
          kind: 'codex_billing',
          requestId: 'a'.repeat(32),
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          status: 'success',
          durationMs: 10,
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }
      onEvent({ kind: 'final', meta: { structuredOutput } })
    },
    destroySession: async (sessionKey: string) => {
      calls.destroy.push(sessionKey)
    },
  }
  return { gateway, calls }
}

function makeClient() {
  const calls = {
    admit: 0,
    retryPending: 0,
    stageBilling: 0,
    settleStaged: 0,
    abandon: 0,
  }
  return {
    calls,
    client: {
      admit: async () => {
        calls.admit++
        return {
          requestId: 'a'.repeat(32),
          engineSessionId: `oceng-${'b'.repeat(48)}`,
          routeFrame: { baseUrl: 'http://relay.invalid' },
        }
      },
      retryPending: async () => {
        calls.retryPending++
      },
      stageBilling: async () => {
        calls.stageBilling++
        return 'durable'
      },
      settleStaged: async () => {
        calls.settleStaged++
      },
      abandon: async () => {
        calls.abandon++
      },
    } as any,
  }
}

describe('Gateway Auto-Dream optimizer model runner', () => {
  test('unknown and mismatched engines fail before either admission path or session creation', async () => {
    for (const [model, engine] of [
      ['gpt-5.6-terra', 'ccb'],
      ['deepseek-v4-flash', 'codex'],
      ['MiniMax-M3', 'codex'],
      ['minimax-m3', 'ccb'],
    ] as const) {
      const { gateway, calls } = makeGateway(model)
      const { client, calls: clientCalls } = makeClient()
      Object.defineProperty(gateway, '_localExecution', {
        value: {
          resolveLocalExecutionIfEnforced: async () => ({ canonicalModel: model, engine }),
        },
      })
      await assert.rejects(
        gateway._runAutoDreamOptimizerModel({
          runId: 'misroute',
          callId: 'misroute:0',
          agentId: 'main',
          userId: '247',
          model,
          prompt: 'audit',
          phase: 'map',
        }, client),
        /AUTO_DREAM_MODEL_ENGINE_MISMATCH/,
      )
      assert.equal(clientCalls.admit, 0)
      assert.equal(clientCalls.retryPending, 0)
      assert.equal(calls.getOrCreate.length, 0)
    }
  })

  test('DeepSeek and MiniMax use CCB proxy billing without Codex admission', async () => {
    for (const model of ['deepseek-v4-flash', 'MiniMax-M3']) {
      const { gateway, calls } = makeGateway(model)
      const { client, calls: clientCalls } = makeClient()
      const output = await gateway._runAutoDreamOptimizerModel(
        {
          runId: '00000000-0000-4000-8000-000000000001',
          callId: '00000000-0000-4000-8000-000000000001:0',
          agentId: 'main',
          userId: '247',
          model,
          prompt: 'audit',
          phase: 'map',
        },
        client,
      )

      assert.deepEqual(JSON.parse(output), structuredOutput)
      assert.equal(calls.getOrCreate[0]?.userId, '247')
      assert.equal(calls.getOrCreate[0]?.hermeticNoTools, true)
      assert.ok(calls.getOrCreate[0]?.structuredOutputSchema)
      assert.deepEqual(calls.submit, [{ requestId: undefined, options: undefined }])
      assert.deepEqual(clientCalls, {
        admit: 0,
        retryPending: 1,
        stageBilling: 0,
        settleStaged: 0,
        abandon: 0,
      })
      assert.equal(calls.destroy.length, 1)
    }
  })

  test('Terra keeps Codex admission and durable billing settlement', async () => {
    const { gateway, calls } = makeGateway('gpt-5.6-terra')
    const { client, calls: clientCalls } = makeClient()
    await gateway._runAutoDreamOptimizerModel(
      {
        runId: '00000000-0000-4000-8000-000000000002',
        callId: '00000000-0000-4000-8000-000000000002:0',
        agentId: 'main',
        userId: '247',
        model: 'gpt-5.6-terra',
        prompt: 'audit',
        phase: 'map',
      },
      client,
    )

    assert.equal(calls.getOrCreate[0]?.userId, undefined)
    assert.equal(calls.submit[0]?.requestId, 'a'.repeat(32))
    assert.deepEqual(calls.submit[0]?.options, {
      codexRoute: { baseUrl: 'http://relay.invalid' },
    })
    assert.deepEqual(clientCalls, {
      admit: 1,
      retryPending: 0,
      stageBilling: 1,
      settleStaged: 1,
      abandon: 0,
    })
  })
})
