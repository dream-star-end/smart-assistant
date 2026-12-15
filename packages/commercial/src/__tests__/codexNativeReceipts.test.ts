import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { collectNativeReceipts } from '../../scripts/codex-native-receipts.js'

type Row = Record<string, unknown>
const root = 'a'.repeat(64), child = 'b'.repeat(64)
const ids = [1, 2, 3, 4].map(n => String(n).repeat(32))
const relay = (i: number) => createHash('sha256').update(JSON.stringify(['relay', ids[i]])).digest('hex')
const gateway = (member: string | null, values: Row) => ({ source: 'gateway', uid: 3,
  row: { msg: 'codex_native_link', root, member, provisional: true, ...values } })
const egress = (i: number, stage: string, values: Row = {}) => ({ source: 'egress', uid: 3,
  row: { msg: 'codex_relay_timing', uid: 3, requestId: ids[i], operation: 'responses',
    traceId: 'f'.repeat(32), containerId: 5, codexAccountId: '7', stage, ...values } })
const parent = { nativeRootHint: root }, member = { nativeMemberHint: child }
const usage = (i: number, extra: Row = {}) => egress(i, 'usage', {
  nativeResponseKey: String(i).repeat(64), nativeResponseStatus: 'completed',
  inputTokens: 100, outputTokens: 1, ...extra,
})
const anchor = [gateway(null, { request: relay(0) }), egress(0, 'upstream_dispatch', parent), usage(0)]
const linked = [gateway(child, { request: relay(1) }), egress(1, 'upstream_dispatch', member)]
const stopped = [gateway(null, { request: null }), gateway(child, { request: null }),
  gateway(child, { state: 'interrupted' }), egress(1, 'upstream_dispatch', member),
  egress(2, 'upstream_dispatch', parent), egress(1, 'aborted'), egress(2, 'aborted')]
function audit(rows: Row[]) {
  const result = collectNativeReceipts('3')
  for (const row of rows) result.add(row)
  return result.report()[0]!
}

test('a stop can lose both parent and child headers; recover unique attempts, not stop or usage', () => {
  const report = audit([...stopped, ...anchor])
  assert.equal(report.consistent, true)
  assert.equal(report.members.length, 2)
  for (const m of report.members) {
    assert.equal(m.diagnosticMatches, 1)
    assert.equal(m.headerMatches, m.role === 'parent' ? 1 : 0)
    assert.equal(m.observedTokens, null)
    assert.equal(m.streams.filter(s => s.transportAbort && s.upstream === null).length, 1)
  }
  assert.equal(report.providerStopBilling, null)
  assert.equal(report.billableTotal, null)
  for (const id of [root, child, ...ids]) assert.ok(!JSON.stringify(report).includes(id))
})

test('abort can race a completed stream. Repeated cumulative samples and terminal frames count once', () => {
  const report = audit([...anchor, ...linked, egress(1, 'aborted'), usage(1), usage(1),
    gateway(child, { state: 'interrupted', cliTokens: 101 }), gateway(child, { cliTokens: 101 })])
  const m = report.members.find(r => r.role === 'child')!
  assert.equal(m.observedTokens, 101)
  assert.equal(m.cliAgrees, true)
  assert.equal(m.cli, 'interrupted')
  assert.deepEqual(m.streams, [{ transportAbort: true, upstream: 'completed' }])
  assert.equal(report.providerStopBilling, null)
  assert.equal(report.billableTotal, null)
  assert.equal(report.coverage, 'unknown')
})

test('explicit cancellation may contain partial usage, but is never a statement about charges', () => {
  for (const inputTokens of [19, null]) {
    const report = audit([...anchor, ...linked, egress(1, 'native_terminal', {
      nativeResponseKey: '1'.repeat(64), nativeResponseStatus: 'cancelled', inputTokens, outputTokens: 0,
    })])
    assert.equal(report.members[1].streams[0].upstream, 'cancelled')
    assert.equal(report.members[1].observedTokens, inputTokens)
    assert.equal(report.billableTotal, null)
    assert.equal(report.providerStopBilling, null)
  }
})

test('no hint-only, cross-context, ambiguous, re-used or conflicting attribution', () => {
  for (const rows of [
    stopped, [...anchor.slice(1), ...stopped],
    [...anchor, ...stopped, egress(3, 'upstream_dispatch', parent), egress(3, 'aborted')],
    [...anchor, ...stopped, gateway(child, { state: 'completed' })],
    [...anchor, ...linked, usage(1), usage(1, { outputTokens: 2 })],
    [...anchor, ...linked, usage(1, { nativeResponseKey: '0'.repeat(64) })],
    [...anchor, ...linked, usage(1, { nativeResponseStatus: 'unknown' })],
    [...anchor, ...linked, usage(1, { codexAccountId: '8' })],
    [...anchor, ...linked, usage(1, { traceId: 'e'.repeat(32) })],
    [...anchor, ...linked, usage(1, { containerId: 6 })],
    [...anchor, ...linked, ...linked], [...anchor, ...linked, gateway(child, { request: relay(0) })],
    [...anchor, ...linked, gateway(child, { root: 'c'.repeat(64), state: 'interrupted' })],
    [...anchor, gateway(child, { request: relay(1) }), egress(1, 'upstream_dispatch', parent)],
    [...anchor, gateway(child, { request: relay(1) }), { ...egress(1, 'upstream_dispatch', member), uid: 4 }],
  ]) {
    const report = audit(rows)
    assert.equal(report.consistent, false)
    assert.deepEqual(report.members, [])
  }
})
