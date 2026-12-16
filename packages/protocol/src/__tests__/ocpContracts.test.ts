import assert from 'node:assert/strict'
import test from 'node:test'
import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import * as ocp from '../ocp/index.js'

function examples(schema: TSchema, valid: unknown, ...invalid: unknown[]) {
  assert.equal(Value.Check(schema, valid), true, JSON.stringify(valid))
  for (const value of invalid)
    assert.equal(Value.Check(schema, value), false, JSON.stringify(value))
}
const traceparent = `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01`
const root_task_id = '12345678-1234-4123-8123-123456789abc'
const effect_id = '22345678-1234-4123-8123-123456789abc'
const capability_ref = 'fs.write@1.0.0'
const artifactRef = `sha256:${'c'.repeat(64)}`
const build_sha = 'a'.repeat(40)
const owner = { process_id: 'p1', lease_epoch: '9223372036854775807' }
const step = { ...owner, root_task_id, step_seq: 0 }

test('spine: constructor and envelope reject invalid wire values', () => {
  const cases: [(value: unknown) => unknown, unknown, unknown][] = [
    [ocp.SchemaVersion, 1, 2],
    [ocp.Traceparent, traceparent, traceparent.replaceAll('a', '0')],
    [ocp.Traceparent, traceparent, traceparent.replace('1'.repeat(16), '0'.repeat(16))],
    [ocp.RootTaskId, root_task_id, 'not-uuid'],
    [ocp.ProcessId, 'p1', ' '],
    [ocp.LeaseEpoch, owner.lease_epoch, '9223372036854775808'],
    [ocp.LeaseEpoch, '1', '01'],
    [ocp.StepSeq, 0, Number.MAX_SAFE_INTEGER + 1],
    [ocp.EffectId, effect_id, `${effect_id}:attempt:2`],
    [ocp.CapabilityRef, capability_ref, 'fs.write'],
    [ocp.ArtifactDigest, artifactRef, 'sha256:abc'],
    [ocp.BuildSha, build_sha, 'latest'],
  ]
  for (const [make, valid, invalid] of cases) {
    assert.equal(make(valid), valid)
    assert.throws(() => make(invalid), TypeError)
  }
  const envelope = {
    ...step,
    schema_v: 1,
    traceparent,
    build_sha,
    effect_id,
    capability_ref,
    artifact_digest: artifactRef,
  }
  examples(
    ocp.OcpEnvelopeSchema,
    envelope,
    { ...envelope, schema_v: 2 },
    { ...envelope, step_seq: -1 },
  )
})

test('OCP-01 derives maximum risk and enforces registry fields', () => {
  const manifest = { capability_ref, effects: ['read', 'money'] }
  examples(
    ocp.CapabilityManifestSchema,
    manifest,
    { ...manifest, effects: [] },
    { ...manifest, risk: 'L0' },
    { ...manifest, effects: ['unknown'] },
  )
  assert.equal(ocp.deriveRiskLevel(['read']), 'L0')
  assert.equal(ocp.deriveRiskLevel(['write-reversible']), 'L1')
  assert.equal(ocp.deriveRiskLevel(['write-irreversible', 'read']), 'L2')
  assert.equal(ocp.deriveRiskLevel(['external-publish']), 'L3')
  assert.equal(ocp.deriveRiskLevel(['money', 'read']), 'L3')
  assert.throws(() => ocp.deriveRiskLevel([]))
  const limit = {
    id: 'rows',
    level: 'L1',
    value: 10,
    rationale: 'protect memory',
    onHit: 'truncate',
    expiresAfter: 60,
  }
  examples(
    ocp.LimitSpecSchema,
    limit,
    { ...limit, level: 'L4' },
    { ...limit, rationale: ' ' },
    { ...limit, expiresAfter: 0 },
  )
  const metric = { name: 'tool.calls', kind: 'counter', unit: 'calls', owner: 'kernel' }
  examples(ocp.MetricsRegistryItemSchema, metric, { ...metric, kind: 'other' })
})

test('OCP-02 journal and durable intent exclude retry coordinates', () => {
  for (const state of [
    'CREATED',
    'RUNNING',
    'SUSPENDED',
    'WAITING_HUMAN',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
  ])
    examples(ocp.AgentProcessStateSchema, state, 'TERMINAL')
  const entry = { ...step, state: 'RUNNING', event_seq: 1 }
  examples(ocp.StepJournalEntrySchema, entry, { ...entry, lease_epoch: '0' })
  const intent = { ...step, effect_id, capability_ref, status: 'UNKNOWN' }
  examples(
    ocp.EffectIntentSchema,
    intent,
    { ...intent, attempt_no: 1 },
    { ...intent, status: 'other' },
  )
})

const model = { user_explicit_model: 'main', actual_model: 'main' }
test('OCP-03 fenced launch, exhaustive errors and explicit model', () => {
  for (const value of ['PERMANENT', 'RETRYABLE', 'REAUTH', 'RESYNC'])
    examples(ocp.EngineTerminalErrorClassSchema, value, 'other')
  const fence = { session_id: 's', launch_id: 'l', lease_epoch: '1' }
  examples(ocp.RemoteLaunchFenceSchema, fence, { ...fence, launch_id: '' })
  examples(ocp.ModelAuthorityAssertionSchema, model, { actual_model: 'main' })
  ocp.assertNoBlackboxDowngrade(model)
  ocp.assertNoBlackboxDowngrade({ ...model, user_explicit_model: null })
  assert.throws(() => ocp.assertNoBlackboxDowngrade({ ...model, actual_model: 'fallback' }))
})

test('OCP-04/05 scoped claims, snapshot and recoverable truncation', () => {
  const token = { ...owner, capability_ref, sub: 'agent', aud: 'broker', exp: 123 }
  examples(
    ocp.CapabilityTokenClaimSchema,
    token,
    { ...token, lease_epoch: 1 },
    { ...token, secret: 'key' },
  )
  examples(
    ocp.VfsSnapshotUriSchema,
    'vfs://ws@snap/path/a.txt',
    'vfs://ws/a',
    'vfs://ws@snap/../a',
    'vfs://ws@snap/a\\\\b',
  )
  const partial = { truncated: true, shown: 2, total: 3 }
  examples(ocp.BoundedTruncationReceiptSchema, { ...partial, artifactRef }, partial, {
    ...partial,
    nextCursor: '',
  })
  ocp.assertBoundedTruncationReceipt({ ...partial, nextCursor: 'more' })
  ocp.assertBoundedTruncationReceipt({ truncated: false, shown: 0, total: 0 })
  assert.throws(() => ocp.assertBoundedTruncationReceipt({ ...partial, truncated: false }))
  assert.throws(() => ocp.assertBoundedTruncationReceipt({ ...partial, artifactRef, shown: 3 }))
})

test('OCP-06/07 no future facts at either temporal boundary', () => {
  const row = { validFrom: 10, validTo: 20, recordedAt: 12, supersededBy: 'next' }
  examples(ocp.DualTemporalMetadataSchema, row, { ...row, recordedAt: -1 }, { validFrom: 10 })
  assert.equal(ocp.isValidAsOf(row, 9, 12), false)
  assert.equal(ocp.isValidAsOf(row, 11), false)
  assert.equal(ocp.isValidAsOf(row, 10, 12), true)
  assert.equal(ocp.isValidAsOf(row, 12), true)
  assert.equal(ocp.isValidAsOf(row, 20), false)
  assert.equal(ocp.isValidAsOf({ ...row, validTo: null, supersededBy: null }, 21), true)
})

test('OCP-08 closed telemetry events', () => {
  const base = { traceparent, build_sha, at: 1, pii_class: 'none' }
  for (const event of [
    'turn.lifecycle',
    'tool.call',
    'persist.batch',
    'gate.run',
    'release.event',
    'ui.signal',
  ]) {
    const data = { ...base, event }
    examples(
      ocp.OcpTelemetryEventSchema,
      data,
      { ...data, prompt: 'raw' },
      { ...data, pii_class: 'raw' },
      { ...data, traceparent: 'bad' },
    )
  }
  const call = { ...base, event: 'llm.call' }
  examples(ocp.OcpTelemetryEventSchema, { ...call, ...model }, call)
  const hit = { ...base, event: 'limit.hit' }
  examples(ocp.OcpTelemetryEventSchema, { ...hit, limit_id: 'rows' }, hit, {
    ...base,
    event: 'other',
  })
})
