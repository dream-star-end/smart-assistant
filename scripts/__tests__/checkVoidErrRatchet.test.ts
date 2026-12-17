import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scanSourceForVoidErr } from '../check-void-err-ratchet.ts'

const prefix = [
  'const quoted = /["\'\\/]+/g',
  'const value = `outer ${`inner ${quoted.source}`} ${quoted.flags}`',
  'try { work(value) } catch (err) {',
].join('\n')

test('honors a real best-effort comment after a regex and nested template spans', () => {
  const source = `${prefix}
    // best-effort: the next refresh retries this optional cleanup
    void err
  }`
  assert.deepEqual(scanSourceForVoidErr('cleanup.ts', source).hits, [])
})

test('still reports an undocumented catch after the same literals', () => {
  const source = `${prefix}
    void err
  }`
  const { hits } = scanSourceForVoidErr('cleanup.ts', source)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.kind, 'catch-void-err')
  assert.equal(hits[0]?.line, 4)
})
