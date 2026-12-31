import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { checkPoolBehavior } from '../check-pool-behavior.js'

test('pool gate rejects undisclosed capabilities and empty adapter hooks, without requiring edits on both sides', () => {
  assert.deepEqual(checkPoolBehavior(), [])
  const errors = checkPoolBehavior(file => {
    const source = readFileSync(file, 'utf8')
    if (file.endsWith('/engineProfiles.ts')) {
      return source.replace('interface EngineCapabilities {', 'interface EngineCapabilities { supportsNewFeature?: boolean;')
    }
    if (file.endsWith('/remoteEngineAdapter.ts')) {
      return source.replace('class RemoteEngineAdapter extends EventEmitter implements EngineAdapter {',
        'class RemoteEngineAdapter extends EventEmitter implements EngineAdapter { async setGoalState() {}')
    }
    if (file.endsWith('/poolBehaviorTools.test.ts')) return "// test('comment', run)\ntest.skip('disabled', run)\ntest('placeholder', () => {})"
    return source
  })
  assert.ok(errors.some(s => s.includes('EngineCapabilities.supportsNewFeature')))
  assert.ok(errors.some(s => s.includes('RemoteEngineAdapter.setGoalState')))
  assert.ok(errors.some(s => s.includes('poolBehaviorTools.test.ts')))
})
