import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import * as full from '@openclaude/protocol'
import * as nodeUnits from '@openclaude/protocol/liveUnits'
import * as portable from '@openclaude/protocol/portable'
import * as pureUnits from '../liveUnits.js'
import { scrubToolBrokerEnv } from '../exec-env/brokerChannel.js'

const src = dirname(dirname(fileURLToPath(import.meta.url)))

test('root and Node subpath read the live flag lazily; explicit projections always win', () => {
  const prev = process.env.OC_LIVE_FRAMES_UNITS
  try {
    assert.equal(full.isLiveUnitsEnabled, nodeUnits.isLiveUnitsEnabled)
    for (const [value, expected] of [
      [undefined, true], ['0', false], ['', true], ['FalSe', false], ['1', true], [' false ', true],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, 'OC_LIVE_FRAMES_UNITS')
      else process.env.OC_LIVE_FRAMES_UNITS = value
      for (const read of [full.isLiveUnitsEnabled, nodeUnits.isLiveUnitsEnabled]) {
        assert.equal(read(), expected)
        assert.equal(read(undefined), expected)
        assert.equal(read({}), true)
        assert.equal(read({ OC_LIVE_FRAMES_UNITS: 'false' }), false)
      }
      assert.equal(pureUnits.isLiveUnitsEnabled(), true)
      assert.equal(pureUnits.isLiveUnitsEnabled({ OC_LIVE_FRAMES_UNITS: value }), expected)
    }
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, 'OC_LIVE_FRAMES_UNITS')
    else process.env.OC_LIVE_FRAMES_UNITS = prev
  }
})

test('no split protocol identity: host re-exports reducers and portable shares the original operations', () => {
  assert.deepEqual(Object.keys(nodeUnits).sort(), Object.keys(pureUnits).sort())
  for (const [key, value] of Object.entries(pureUnits)) {
    if (key === 'isLiveUnitsEnabled') continue
    assert.equal(Reflect.get(nodeUnits, key), value, key)
    assert.equal(Reflect.get(full, key), value, key)
  }
  for (const [key, value] of Object.entries(portable)) {
    const expected = key === 'scrubToolBrokerEnv' ? scrubToolBrokerEnv : Reflect.get(full, key)
    assert.notEqual(expected, undefined, key)
    assert.equal(value, expected, key)
  }
  for (const key of ['verifyAuthority', 'verifyTurnLease', 'keyringFingerprint', 'remoteCanonicalSha256']) {
    assert.equal(typeof Reflect.get(full, key), 'function', key)
    assert.equal(key in portable, false, key)
  }
})

/** This host is a single input, not a general-purpose process or configuration API. */
function assertSingleProjection(source: string) {
  const compact = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/[\s;]/g, '')
  // The adapter may re-export pure reducers, but no other effect or source.
  const [reader, projections, ...extra] = compact(source).split('export{')
  assert.equal(compact(`
    import process from 'node:process'
    import { isLiveUnitsEnabled as readPolicy } from '../liveUnits.js'
    export function isLiveUnitsEnabled(
      env: NodeJS.ProcessEnv = { OC_LIVE_FRAMES_UNITS: process.env.OC_LIVE_FRAMES_UNITS },
    ): boolean {
      return readPolicy(env)
    }
  `), reader)
  assert.match(projections ?? '', /^[\w,]*\}from'\.\.\/liveUnits\.js'$/)
  assert.equal(extra.length, 0)
}

test('only the complete Node entry can route to the single-key host input', () => {
  const text = readFileSync(join(src, 'node/liveUnits.ts'), 'utf8')
  assertSingleProjection(text)
  for (const replacement of [
    'process.env',
    'process.env.OTHER_SETTING',
    'process.env.OC_LIVE_FRAMES_UNITS ?? process.env.OC_LIVE_FRAMES_UNITS',
  ]) {
    assert.throws(() => assertSingleProjection(text.replace('process.env.OC_LIVE_FRAMES_UNITS', replacement)))
  }
  const consumers = new Set<string>()
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    const rel = file.replaceAll('\\', '/')
    if (!rel.endsWith('.ts') || rel.includes('__tests__/') || /\.(?:test|spec)\.ts$/.test(rel)) continue
    const contents = readFileSync(join(src, file), 'utf8')
    for (const [, spec] of contents.matchAll(/['"]([.][^'"\n]+|@openclaude\/protocol\/liveUnits)['"]/g)) {
      if (!spec) continue
      const target = posix.join(posix.dirname(rel), spec).replace(/\.[jt]s$/, '')
      if (target === 'node/liveUnits' || spec === '@openclaude/protocol/liveUnits') consumers.add(rel)
    }
  }
  assert.deepEqual([...consumers], ['index.ts'])
})
