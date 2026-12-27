import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'
import { advisorSettings } from '../advisorSettings.js'
import { emptyCollaborationConfig } from '../advisorConfigStore.js'
import { gatewaySkillJobs } from '../skillGatewayJobs.js'
import { LOCAL_RELAY_BINDINGS } from '../v3LocalRelayBindings.js'

test('skill stores and recovery belong to the gateway, never to the module', () => {
  const train = gatewaySkillJobs.training()
  const evaluate = gatewaySkillJobs.evaluation()
  const generate = gatewaySkillJobs.generation()
  assert.notEqual(train, gatewaySkillJobs.training())
  assert.notEqual(evaluate, gatewaySkillJobs.evaluation())
  assert.notEqual(generate, gatewaySkillJobs.generation())
  const starts: string[] = []
  train.loadAll = async () => { starts.push('train') }
  evaluate.loadAll = async () => { starts.push('evaluate') }
  generate.loadAll = async () => { starts.push('generate') }
  gatewaySkillJobs.restore(train, evaluate, generate)
  assert.deepEqual(starts, ['train', 'evaluate', 'generate'])
})

test('only a session settings read includes engine options, not the intent response', () => {
  const doc = emptyCollaborationConfig()
  const read = advisorSettings(doc, 'session-a', true)
  const saved = advisorSettings(doc, 'session-a', false)
  assert.deepEqual(read, { ...saved, engineOptions: {} })
  assert.deepEqual(advisorSettings(doc, undefined, true), saved)
  assert.equal(Object.hasOwn(saved, 'engineOptions'), false)
})

test('each relay responds synchronously with its own unavailable code in the absence of a master', () => {
  const previous = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = ''
  try {
    const names = ['codex', 'grok', 'zcode', 'antigravity', 'marketplace']
    assert.equal(LOCAL_RELAY_BINDINGS.length, names.length)
    for (const [i, relay] of LOCAL_RELAY_BINDINGS.entries()) {
      const name = names[i]!
      const replies: unknown[] = []
      const handled = relay.handle({
        sendJson: (_res, code, body) => replies.push({ code, body }),
        log: { error: () => assert.fail('an unavailable relay must never forward') },
      }, {} as IncomingMessage, {} as ServerResponse)
      assert.equal(handled, true)
      assert.deepEqual(replies, [{
        code: 404,
        body: { error: { code: `${name.toUpperCase()}_RELAY_NOT_CONFIGURED`, message: `${name} relay not configured` } },
      }])
    }
  } finally {
    if (previous !== undefined) process.env.OPENCLAUDE_V3_MASTER_BASE_URL = previous
    else Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
  }
})
