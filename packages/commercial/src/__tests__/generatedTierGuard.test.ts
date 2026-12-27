import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessGeneratedTierGate } from '../../scripts/lib/generatedTierGuard.js'

const psi = (value: string) =>
  `some avg10=${value} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`

const ready = {
  disabled: false,
  disk: { blocks: 110n, bfree: 35n, bavail: 25n },
  meminfo: 'MemFree: 100 kB\nMemAvailable:    2097152 kB\n',
  cpu: psi('29.99'),
  io: psi('2.99'),
  memory: psi('0.99'),
}

test('tier gate excludes reserved blocks, admits exactly 75% and 2 GiB, and never rounds up', () => {
  assert.deepEqual(assessGeneratedTierGate(ready), { eligible: true, reason: 'ok', usedPct: 75 })
  const disk = { blocks: 10000n, bfree: 2501n, bavail: 2501n }
  assert.deepEqual(assessGeneratedTierGate({ ...ready, disk }), {
    eligible: false,
    reason: 'below_watermark',
    usedPct: 74.99,
  })
  assert.equal(assessGeneratedTierGate({ ...ready, disk: { ...disk, bavail: 0n } }).usedPct, 100)
  const low = assessGeneratedTierGate({ ...ready, meminfo: 'MemAvailable: 2097151 kB' })
  assert.equal(low.eligible, false)
  assert.equal(low.reason, 'low_memory')
})

test('tier gate rejects pressure at the exact some avg10 ceilings, even if full is zero', () => {
  for (const [name, value] of [
    ['cpu', '30.00'],
    ['io', '3.00'],
    ['memory', '1.00'],
  ]) {
    const result = assessGeneratedTierGate({ ...ready, [name]: psi(value) })
    assert.equal(result.eligible, false)
    assert.equal(result.reason, `psi_${name}`)
  }
})

test('tier gate fails closed for stop file, missing evidence or malformed kernel values', () => {
  assert.equal(assessGeneratedTierGate({ ...ready, disabled: true }).reason, 'disabled')
  for (const name of Object.keys(ready)) {
    assert.equal(assessGeneratedTierGate({ ...ready, [name]: undefined }).eligible, false, name)
  }
  for (const invalid of [
    { meminfo: 'MemAvailable: 2097152 B' },
    { meminfo: ready.meminfo.repeat(2) },
    { cpu: 'full avg10=0.00' },
    { memory: 'some avg60=0.00' },
    { io: 'some avg10=0.00bad' },
    { cpu: 'some avg10=-1.00' },
    { io: ready.io.repeat(2) },
    { disk: { blocks: 100n, bfree: 100n, bavail: 0n } },
    { disk: { blocks: 100n, bfree: 1n, bavail: 2n } },
    { disk: { blocks: 100n, bfree: 1n, bavail: -1n } },
  ]) {
    assert.equal(assessGeneratedTierGate({ ...ready, ...invalid }).eligible, false)
  }
})
