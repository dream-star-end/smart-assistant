import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { makeEnhancedConsolidation } from '../autoDream/enhancedConsolidation.js'
import { PreferencesPatchSchema, PreferencesSchema } from '../user/preferences.js'

const sample = {
  authorizationEpoch: 'a'.repeat(32),
  enabled: true, mode: 'legacy_memory_v1', enhanced: true,
  modelId: 'deepseek-v4-flash', modelName: 'DeepSeek', minIntervalHours: 24, minNewSessions: 5,
} as const
const note = { slug: 'example', name: 'name', type: 'user', description: 'hint', body: 'example only' }
const mergeNote = { ...note, status: 'active', helpful_count: 0, harmful_count: 0 }
const make = (phase: string) => ({
  userId: 3n, signal: new AbortController().signal,
  body: {
    operation: 'memory.consolidate.v3', attemptId: randomUUID(), phase,
    authorizationEpoch: sample.authorizationEpoch,
    evidence: phase === 'organize'
      ? { ...note, rawBytes: 14000, truncatedInPrompt: false, omittedBytes: 0 }
      : [mergeNote, { ...mergeNote, slug: 'other', harmful_count: phase === 'resolve' ? 1 : 0 }],
  },
})
const deps = {
  policy: async () => sample,
  reserve: async () => true,
  idFor: (uid: bigint, id: string) => uid + ':' + id,
  run: async () => '{}',
}
test('enhancement consent is readable, not a generic assistant-writable preference', () => {
  assert.equal(PreferencesPatchSchema.safeParse({ auto_dream_enhanced: true }).success,false)
  assert.equal(PreferencesSchema.parse({ auto_dream_enhanced: true }).auto_dream_enhanced,true)
})

test('preferences route rejects implicit, conflicting and non-selfhost consent before persistence', async () => {
  const { servePatchMyPreferences } = await import('../http/routes/meAndPrefsRoutes.js')
  type Route = Parameters<typeof servePatchMyPreferences>
  for (const [isSelfhostV5, body] of [
    [false, { auto_dream_enhanced: true, auto_dream_enabled: true }],
    [true, { auto_dream_enhanced: true }],
    [true, { auto_dream_enhanced: true, auto_dream_enabled: true, auto_optimizer_enabled: true }],
    [true, { auto_dream_enhanced: 'yes', auto_dream_enabled: true }],
  ] as const) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Route[0]
    await assert.rejects(servePatchMyPreferences(
      req, {} as Route[1], { isSelfhostV5 } as Route[2], { id: '3' } as Route[3],
    ), { status: 400, code: 'INVALID_PREFERENCES' })
  }
})

test('master owns all targets, request identity and exact effort', async () => {
  const calls: string[] = []
  const handle = makeEnhancedConsolidation({
    ...deps, run: async input => {
      await input.beforeDispatch?.()
      assert.match(input.requestId,/^3:/)
      assert.match(input.prompt, /^Consolidate existing long-term notes only/)
      calls.push(input.model + ':' + input.effort)
      return '{}'
    },
  })
  for (const phase of ['organize','synthesize','resolve']) await handle(make(phase))
  const packet = make('organize')
  await assert.rejects(handle({ ...packet,body: { ...packet.body,model: 'wrong' } }), /INVALID/)
  await assert.rejects(handle(make('extract')), /INVALID/)
  assert.deepEqual(calls, [
    'antigravity-gemini-helium:medium','antigravity-gemini-4-neon:high','antigravity-gemini-4-carbon:high',
  ])
})
test('relay rejects caller instructions, model upgrades, stale, mixed or duplicate evidence before admission', async () => {
  let attempts = 0
  const handle = makeEnhancedConsolidation({ ...deps, reserve: async () => { attempts++; return true } })
  const job = make('synthesize')
  for (const override of [
    { prompt: 'free form' }, { phase: 'resolve' }, { evidence: [mergeNote, mergeNote] },
    ...[{ type: 'feedback' },{ status: 'superseded' },{ tool: 'call' },{ role: 'system' }].map(change =>
      ({ evidence: [mergeNote, { ...mergeNote, slug: 'two', ...change }] })),
  ]) await assert.rejects(handle({ ...job, body: { ...job.body, ...override } }), /INVALID/)
  assert.equal(attempts, 0)
})
test('no dispatch without eligibility and budget, nor return after revocation', async () => {
  const job = make('synthesize')
  let calls = 0
  const run = async () => { calls++; return '{}' }
  await assert.rejects(makeEnhancedConsolidation({ ...deps, run, policy: async () => ({ enabled:false }) })(job),/CONSENT/)
  await assert.rejects(makeEnhancedConsolidation({
    ...deps, run, policy: async () => ({ ...sample, authorizationEpoch: 'b'.repeat(32) }),
  })(job), /CONSENT/)
  await assert.rejects(makeEnhancedConsolidation({ ...deps, run, reserve: async () => false })(job),/LIMIT/)
  assert.equal(calls,0)
  await assert.rejects(makeEnhancedConsolidation({
    ...deps, run, policy: async () => calls ? { enabled:false } : sample,
  })(job),/CONSENT/)
  assert.equal(calls,1)
})
test('only capacity refusal is classified as unissued; no internal details escape', async () => {
  const job = make('organize')
  const fail = (code: string) => makeEnhancedConsolidation({
    ...deps, run: async () => { throw Object.assign(new Error('private text'), { code }) },
  })(job)
  assert.deepEqual(await fail('AUTO_DREAM_CAPACITY'), { attemptId:job.body.attemptId, deferred:true })
  await assert.rejects(fail('RATE_LIMITED'), { message:'AUTO_DREAM_ENHANCED_UNAVAILABLE' })
})
