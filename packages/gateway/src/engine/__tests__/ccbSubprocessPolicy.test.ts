import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyOrchestratorCliArgs } from '../ccbSubprocessPolicy.js'

describe('ccbSubprocessPolicy', () => {
  it('applyOrchestratorCliArgs rewrites --tools or inserts before positional/--add-dir', () => {
    const keep = ['-p', '']
    assert.equal(applyOrchestratorCliArgs(keep, 'ccb', false, false), keep)
    assert.equal(applyOrchestratorCliArgs(keep, 'ccb', true, true), keep)
    assert.deepEqual(applyOrchestratorCliArgs(['-p', '--tools', 'Read', ''], 'ccb', true, false), [
      '-p',
      '--tools',
      '',
      '--strict-mcp-config',
      '',
    ])
    assert.deepEqual(applyOrchestratorCliArgs(['-p', ''], 'ccb', true, false), [
      '-p',
      '--tools',
      '',
      '--strict-mcp-config',
      '',
    ])
    assert.deepEqual(
      applyOrchestratorCliArgs(['-p', '--add-dir', '/w'], 'official-cc', true, false),
      ['-p', '--tools', '', '--strict-mcp-config', '--add-dir', '/w'],
    )
  })
})
