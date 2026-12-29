import './helpers/subprocessRunnerSpawnEnvIsolate.js'

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  assertCcbSpawnWiring,
  builderSource,
  assertNotInheritedWrongValues,
  inspectCcbSpawnWiring,
  spawnAndReadChildEnv,
  variantProviderAfterSession,
  variantWrongSessionAlias,
} from './helpers/subprocessRunnerSpawnWiring.js'

const src = readFileSync(new URL('../subprocessRunner.ts', import.meta.url), 'utf8')

test('CCB spawn stamps both session aliases from its own session, after provider overrides', () => {
  const wiring = assertCcbSpawnWiring(src)
  assert.equal(wiring.ocSessionKeyCount, 1)
  assert.ok(wiring.providerSpreadIndex < wiring.ocSessionKeyIndex)
  assert.ok(wiring.providerSpreadIndex < wiring.openclaudeSessionKeyIndex)
})

test('oracle rejects a wrong session alias source', () => {
  const mutated = variantWrongSessionAlias(builderSource)
  const result = inspectCcbSpawnWiring(src, mutated)
  if (result.ok) assert.fail('expected oracle to reject wrong session alias')
  assert.match(result.reason, /opts\.sessionKey/)
})

test('oracle rejects provider spread after session aliases', () => {
  const mutated = variantProviderAfterSession(builderSource)
  const result = inspectCcbSpawnWiring(src, mutated)
  if (result.ok) assert.fail('expected oracle to reject provider-after-session')
  assert.match(result.reason, /finalizedProviderEnv must spread before both session aliases/)
})

test('real LocalBackend child receives runner session aliases, not parent or provider values', async () => {
  const sessionKey = 'a9-runner-session-aliases'
  const { probe, childPid } = await spawnAndReadChildEnv({
    sessionKey,
    traceId: 'a9-trace-session-case',
    caseMarker: 'session-aliases',
  })
  assert.ok(childPid !== process.pid)
  assert.equal(probe.OC_SESSION_KEY, sessionKey)
  assert.equal(probe.OPENCLAUDE_SESSION_KEY, sessionKey)
  assertNotInheritedWrongValues(probe)
})


test('oracle rejects a second default spawn object even when hidden in a dead branch', () => {
  const mutated = src.replace('spawnOpts = assembled.spawnOpts', 'if (false) { spawnOpts = {} }\n        spawnOpts = assembled.spawnOpts')
  assert.notEqual(mutated, src)
  const result = inspectCcbSpawnWiring(mutated)
  if (result.ok) assert.fail('expected ambiguous default spawn objects to be rejected')
  assert.match(result.reason, /exactly one default spawnOpts object/)
})

test('oracle rejects a disconnected builder or a foreign options source', () => {
  for (const mutated of [
    src.replace('spawnOpts = assembled.spawnOpts', 'spawnOpts = unrelated.spawnOpts'),
    src.replace('...launch,\n          opts: this.opts,', '...launch,\n          opts: foreign,'),
  ]) {
    assert.notEqual(mutated, src)
    assert.equal(inspectCcbSpawnWiring(mutated).ok, false)
  }
  const detached = builderSource.replace('env: envMap', 'env: {}')
  assert.notEqual(detached, builderSource)
  assert.equal(inspectCcbSpawnWiring(src, detached).ok, false)
})
