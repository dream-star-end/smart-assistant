/** OCV5-1166 U5 D-class: de-hardcoded dogfood (selfhost) path fallbacks. */
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { describe, it } from 'node:test'
import { contentReviewDbPath } from '../contentReviewStore.js'
import { DEFAULT_DOGFOOD_TREE, computeEnvFacts } from '../envProbe.js'

describe('contentReviewDbPath default home', () => {
  it('OPENCLAUDE_HOME wins', () => {
    assert.equal(contentReviewDbPath({ OPENCLAUDE_HOME: '/x/home' }, () => true), '/x/home/content-reviews.db')
  })
  it('generic ~/.openclaude when the legacy selfhost home is absent', () => {
    assert.equal(contentReviewDbPath({}, () => false), `${homedir()}/.openclaude/content-reviews.db`)
  })
  it('legacy selfhost home still honoured when it exists', () => {
    assert.equal(contentReviewDbPath({}, (p) => p === '/root/.openclaude-v5-selfhost'),
      '/root/.openclaude-v5-selfhost/content-reviews.db')
  })
})

describe('envProbe dogfood tree', () => {
  const env = { OC_USER_ID: '3', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OPENCLAUDE_HOME: '/home/agent/.openclaude' }
  const base = { env, exists: () => false, isExecutable: () => false, readPrefix: () => null }
  it('default keeps the legacy physical path', () => {
    assert.equal(computeEnvFacts(base).tree, DEFAULT_DOGFOOD_TREE)
    assert.equal(DEFAULT_DOGFOOD_TREE, '/opt/openclaude/openclaude-v5-selfhost')
  })
  it('dogfoodTree dep overrides; invalid override falls back', () => {
    assert.equal(computeEnvFacts({ ...base, dogfoodTree: '/opt/openclaude/openclaude-v5-dogfood' }).tree,
      '/opt/openclaude/openclaude-v5-dogfood')
    assert.equal(computeEnvFacts({ ...base, dogfoodTree: 'relative/path' }).tree, DEFAULT_DOGFOOD_TREE)
  })
})
