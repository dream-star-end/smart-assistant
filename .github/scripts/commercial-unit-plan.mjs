// Membership comes exclusively from the gate's C-sorted find output. Durations
// are scheduling hints, never paths to execute or an allowlist.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const part = process.argv[2]
assert.match(part, /^[1-4]$/)
const files = readFileSync(0, 'utf8').split('\n')
assert.equal(files.pop(), '', 'incomplete commercial test list')
assert.ok(files.length >= 4, 'empty commercial shard')
assert.equal(new Set(files).size, files.length, 'duplicate commercial test')
for (const file of files) {
  assert.ok(file.startsWith('packages/commercial/src/') && file.endsWith('.test.ts') &&
    !file.endsWith('.integ.test.ts') && !file.includes('\r'), 'invalid commercial test path')
}

// TAP does not include cold imports, and parallel cases can overlap. Start with
// the relative median residual of the whole test step minus its long tests.
const { residualMs, fileMs } = JSON.parse(
  readFileSync(new URL('./commercial-unit-weights.json', import.meta.url), 'utf8'),
)
assert.ok(Array.isArray(residualMs) && residualMs.length === 4 &&
  residualMs.every(ms => Number.isSafeInteger(ms) && ms >= 0))
assert.ok(fileMs && typeof fileMs === 'object' && !Array.isArray(fileMs))
assert.ok(Object.values(fileMs).every(ms => Number.isSafeInteger(ms) && ms > 0))

const load = [...residualMs]
const slots = load.map((_, i) => Math.floor(files.length / 4) + Number(i < files.length % 4))
const owner = files.map(() => -1)
const slow = files.flatMap((f, index) => Object.hasOwn(fileMs, f) ? [{ index, ms: fileMs[f] }] : [])
for (const { index, ms } of slow.sort((a, b) => b.ms - a.ms || a.index - b.index)) {
  let best = -1
  for (let i = 0; i < 4; i++) {
    if (slots[i] > 0 && (best < 0 || load[i] < load[best])) best = i
  }
  assert.notEqual(best, -1)
  owner[index] = best
  slots[best]--
  load[best] += ms
}

// Preserve round-robin placement for short and newly discovered files where
// possible. Move only the overflow and keep each shard's original capacity.
for (let i = 0; i < files.length; i++) {
  if (owner[i] === -1 && slots[i % 4] > 0) {
    owner[i] = i % 4
    slots[i % 4]--
  }
}
for (let i = 0; i < files.length; i++) {
  if (owner[i] !== -1) continue
  const free = slots.findIndex(n => n > 0)
  assert.notEqual(free, -1)
  owner[i] = free
  slots[free]--
}
assert.ok(slots.every(n => n === 0))
const selected = files.filter((_, i) => owner[i] === Number(part) - 1)
process.stdout.write(selected.join('\n') + '\n')
