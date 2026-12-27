/** Real master authorization, private runner, OAuth admission, Gemini encoder,
 * stream parser and slot accounting. PG, upstream transport and ledger I/O are
 * synthetic; no live subscription or user data. */
import { makeGrokRunner } from '../grok/application.js'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { afterEach, test } from 'node:test'
import { antigravityCliModelId, antigravityDirectoryUpstreamModels } from '@openclaude/protocol'
import type { Pool } from 'pg'
import type { request } from 'undici'
import { pickAntigravityAccount } from '../account-pool/antigravityPool.js'
import { ANTIGRAVITY_QUOTA_TTL_MS } from '../account-pool/antigravityQuota.js'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import {
  _resetAffinityCapsForTest, _resetAffinityTouchForTest, configureAffinitySettings, inflightCount,
} from '../account-pool/policy/affinity.js'
import { type DreamGeminiDeps, type DreamGeminiInput, runDreamGemini } from '../autoDream/geminiExecutor.js'
import { CAPABILITY_SCHEMA_VERSION, ModelCatalogSnapshot } from '../billing/modelCatalog.js'
import { InMemoryPreCheckRedis } from '../billing/preCheck.js'
import { PricingCache } from '../billing/pricing.js'
import { resetPool, setPoolOverride } from '../db/index.js'

import { PUBLIC_VISION_AUTHZ } from './helpers/grokVisionFixtures.js'

const helium = 'antigravity-gemini-helium'
const neon = 'antigravity-gemini-4-neon'
const carbon = 'antigravity-gemini-4-carbon'
const userId = 72n
const answer = '{"upserts":[]}'

afterEach(async () => {
  configureAffinitySettings(null)
  _resetAffinityCapsForTest()
  _resetAffinityTouchForTest()
  await resetPool()
})

function fixture(model = helium) {
  const effort = model === helium ? 'medium' : 'high'
  const wire = antigravityCliModelId(model, effort)!
  const row = {
    id: '5', email: 'synthetic@example.invalid', paid_tier: 'g1-ultra-tier', health_score: 100,
    last_used_at: null, status: 'active', tier_updated_at: new Date(),
    available_models: Object.fromEntries(antigravityDirectoryUpstreamModels(model)
      .map(id => [id, { remainingFraction: 0.9 as number | null, resetTime: null, observedAtMs: Date.now() as number | undefined }])),
  }
  const bindings: string[][] = []
  const pool = {
    async query(sql: string, args: string[]) {
      if (sql.startsWith('SELECT id::text AS id, email')) return { rows: [row] }
      if (sql.startsWith('SELECT member_kind, member_id, last_used_at')) {
        bindings.push(args)
        return { rows: [{
          member_kind: 'account', member_id: '5', last_used_at: new Date(),
          expires_at: new Date(Date.now() + 86_400_000), migrations_recent: 0, migrations_window_start: null,
        }] }
      }
      if (sql.startsWith('UPDATE pool_user_affinity')) return { rows: [], rowCount: 1 }
      throw new Error('unexpected test query')
    },
    async end() {},
  } as unknown as Pool
  setPoolOverride(pool)
  configureAffinitySettings(async () => ({
    maxUsersPerSubscription: 8, ratePerMin: 30, antigravityInflight: 3, antigravityRatePerMin: 20,
  }), true)
  const snapshot = new ModelCatalogSnapshot({
    entries: [{
      entryId: 370, modelId: model, engine: 'antigravity', providerId: 'antigravity', upstreamModelId: wire,
      contextWindow: 1_048_576, state: 'active', lockVersion: 1, placement: 'local',
      capabilityProfile: {
        supportsVision: true, reasoning: { supported: ['medium', 'high'], codexModelDefault: null },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
      capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
    }],
    aliases: new Map(), securityEpoch: 3n,
    pricing: new Map([[model, {
      modelId: model, displayName: 'Gemini', inputPerMtok: 200n, outputPerMtok: 400n,
      cacheReadPerMtok: 20n, cacheWritePerMtok: 0n, multiplier: '1.000', visibility: 'public',
      sortOrder: 0, defaultEffort: 'high',
    }]]),
  })
  const events: string[] = []
  const ac = new AbortController()
  const input: DreamGeminiInput = {
    model, effort, requestId: 'dream-test-72', userId, prompt: '整理合成周报', signal: ac.signal,
    beforeDispatch: async () => { events.push('recheck') },
  }
  const output = { text: answer, reason: 'STOP', model: wire, status: 200, withTool: false, withUsage: true }
  const requestFn = (async (url: string, init: { body: string; signal?: AbortSignal }) => {
    if (String(url).endsWith(':loadCodeAssist')) {
      return { statusCode: 200, body: { text: async () => '{"cloudaicompanionProject":"fixture"}' } }
    }
    events.push('send')
    assert.match(String(url), /v1internal:streamGenerateContent/)
    assert.equal(init.signal, ac.signal)
    const body = JSON.parse(init.body)
    assert.equal(body.model, wire)
    assert.equal(body.request.tools, undefined)
    assert.equal(body.request.generationConfig.responseMimeType, 'application/json')
    assert.deepEqual(body.request.contents, [{ role: 'user', parts: [{ text: input.prompt }] }])
    if (output.status !== 200) return {
      statusCode: output.status, headers: {}, body: Readable.from(['{"error":{"code":"insufficient_quota"}}']),
    }
    const response = {
      modelVersion: output.model,
      candidates: [{ finishReason: output.reason, content: { parts: [
        { text: 'not part of the output', thought: true }, { text: output.text },
        ...(output.withTool ? [{ functionCall: { name: 'do_not_execute', args: {} } }] : []),
      ] } }],
      ...(output.withUsage ? { usageMetadata: {
        promptTokenCount: 38, cachedContentTokenCount: 8, candidatesTokenCount: 11, thoughtsTokenCount: 3,
      } } : {}),
    }
    return { statusCode: 200, body: Readable.from(['data: ' + JSON.stringify({ response }) + '\n\n']) }
  }) as unknown as typeof request
  const deps: DreamGeminiDeps = {
    catalog: { assertFresh: async () => snapshot },
    loadUserModelAuthz: async (uid, epoch) => {
      assert.equal(uid, userId)
      assert.equal(epoch, 3n)
      return PUBLIC_VISION_AUTHZ
    },
    pricing: new PricingCache(), preCheckRedis: new InMemoryPreCheckRedis(),
    clientSecret: () => 'test-only',
    preCheckWithCostFn: async (_r, hold) => {
      events.push('reserve')
      assert.equal(hold.userId, userId)
      assert.ok(hold.maxCost > 0n)
      return { maxCost: hold.maxCost, originalMaxCost: hold.maxCost, balance: 999n, capped: false,
        reservation: { requestId: hold.requestId, userId: String(hold.userId) } }
    },
    startInflightJournalFn: async (_p, journal) => {
      events.push('admit')
      assert.equal(journal.model, model)
      assert.equal(journal.ctxJson?.agentId, 'auto-dream')
      assert.equal(journal.ctxJson?.source, 'auto_dream_memory')
      assert.equal(journal.ctxJson?.upstreamModelId, wire)
      assert.ok(!JSON.stringify(journal.ctxJson).includes(input.prompt))
      return true
    },
    settleDurableCodexBillingFn: async (_deps, uid, frame) => {
      events.push('settle')
      assert.equal(uid, userId)
      assert.equal(frame.requestId, input.requestId)
      assert.deepEqual(frame.usage, { input_tokens: 30, cache_read_input_tokens: 8,
        output_tokens: 11, reasoning_output_tokens: 3, cache_creation_input_tokens: 0 })
      return 'committed'
    },
    abortInflightJournalFn: async () => { events.push('abandon'); return true },
    releasePreCheckFn: async () => { events.push('release'); return true },
    driverIO: {
      requestFn, modelCoolingUntil: async () => null, reportOutcome: async () => {},
      reportModelOutcome: async () => {}, freshToken: async () => Buffer.from('test-only'),
      resolveEgress: async id => ({
        accountId: BigInt(id), proxyId: 1n, dispatcher: directEgressDispatcher(), proxyRegion: null,
        personaTimezone: null, acceptLanguage: 'en-US',
      }),
    },
  }
  return { input, deps, row, wire, bindings, events, ac, output }
}

for (const model of [helium, neon, carbon]) {
  test('one metered Auto-Dream OAuth request with exact binding: ' + model, async () => {
    const f = fixture(model)
    assert.equal(await runDreamGemini(f.deps, f.input), answer)
    assert.deepEqual(f.bindings, [['antigravity', String(userId)]])
    assert.deepEqual(f.events, ['reserve', 'admit', 'recheck', 'send', 'settle'])
    assert.equal(inflightCount('antigravity', '5'), 0)
  })
}

test('no generic, unauthorized, aliased or wrong-effort lane', async () => {
  const f = fixture()
  const denied = { code: 'AUTO_DREAM_FORBIDDEN' }
  await assert.rejects(runDreamGemini(f.deps, { ...f.input, effort: 'high' }), denied)
  await assert.rejects(runDreamGemini(f.deps, { ...f.input, model: helium + '-remote' }), denied)
  const generic = makeGrokRunner({ ...f.deps, getPool: () => ({} as Pool) })
  await assert.rejects(generic({ ...f.input, containerId: null }))
  f.deps.loadUserModelAuthz = async () => ({ ...PUBLIC_VISION_AUTHZ, deniedModelIds: new Set([helium]) })
  await assert.rejects(runDreamGemini(f.deps, f.input), denied)
  assert.deepEqual(f.events, [])
})

test('even with delegate overflow enabled, background reserves foreground slots and rejects unknown, low or stale quota', async () => {
  const f = fixture()
  const quota = f.row.available_models[f.wire]!
  const capacity = { code: 'AUTO_DREAM_CAPACITY' }
  for (const value of [null, 0.2, 1.2, Number.NaN]) {
    quota.remainingFraction = value
    await assert.rejects(runDreamGemini(f.deps, f.input), capacity)
  }
  quota.remainingFraction = 0.8
  quota.observedAtMs = Date.now() - ANTIGRAVITY_QUOTA_TTL_MS
  await assert.rejects(runDreamGemini(f.deps, f.input), capacity)
  quota.observedAtMs = Date.now()
  const pick = (reserveToken: string) => pickAntigravityAccount({
    userId, modelId: helium, autoDreamEffort: 'medium', strictCapacity: true, reserveToken,
  })
  assert.ok(await pick('hold-one'))
  assert.ok(await pick('hold-two'))
  await assert.rejects(runDreamGemini(f.deps, f.input), capacity)
  assert.equal(inflightCount('antigravity', '5'), 2)
  assert.ok(await pickAntigravityAccount({ userId, modelId: helium, reserveToken: 'foreground' }))
  assert.equal(inflightCount('antigravity', '5'), 3)
  assert.ok(!f.events.includes('send'))
  assert.equal(f.events.filter(x => x === 'release').length, 6)
})

test('a fresh tier cannot authorize unknown directory age; foreground still accepts legacy entries', async () => {
  const f = fixture()
  const quota = f.row.available_models[f.wire]!
  for (const stamp of [Date.now() + 60_000, Number.NaN, Date.now() - 0.5, undefined]) {
    quota.observedAtMs = stamp
    await assert.rejects(runDreamGemini(f.deps, f.input), { code: 'AUTO_DREAM_CAPACITY' })
  }
  assert.ok(!f.events.includes('send'))
  assert.equal(inflightCount('antigravity', '5'), 0)
  assert.ok(await pickAntigravityAccount({ userId, modelId: helium, reserveToken: 'foreground-legacy' }))
})

test('revocation and abort do not trigger fallback or leave an open reservation', async () => {
  const f = fixture()
  f.input.beforeDispatch = async () => { throw new Error('withdrawn') }
  await assert.rejects(runDreamGemini(f.deps, f.input), { code: 'AUTO_DREAM_FORBIDDEN' })
  assert.deepEqual(f.events, ['reserve', 'admit', 'abandon', 'release'])
  f.ac.abort()
  await assert.rejects(runDreamGemini(f.deps, f.input), { name: 'AbortError' })
  assert.equal(f.events.length, 4)
})

test('invalid, multiple, tool-bearing, truncated, wrong-model or unmetered responses never settle or leak', async () => {
  const f = fixture()
  const defaults = { ...f.output }
  for (const change of [
    { text: 'secret-not-json' }, { text: '{}{}' }, { text: '[]' }, { text: 'null' },
    { reason: 'MAX_TOKENS' }, { withTool: true }, { withUsage: false }, { model: 'other' },
  ]) {
    Object.assign(f.output, defaults, change)
    f.events.length = 0
    await assert.rejects(runDreamGemini(f.deps, f.input), {
      code: 'AUTO_DREAM_INVALID_OUTPUT', message: 'Invalid Auto-Dream response',
    })
    assert.deepEqual(f.events, ['reserve', 'admit', 'recheck', 'send', 'abandon', 'release'])
    assert.equal(inflightCount('antigravity', '5'), 0)
  }
})

test('post-dispatch upstream refusal is not pre-dispatch capacity and never retries', async () => {
  const f = fixture()
  f.output.status = 429
  await assert.rejects(runDreamGemini(f.deps, f.input), { code: 'AUTO_DREAM_UNAVAILABLE' })
  assert.deepEqual(f.events, ['reserve', 'admit', 'recheck', 'send', 'abandon', 'release'])
  assert.equal(inflightCount('antigravity', '5'), 0)
})
