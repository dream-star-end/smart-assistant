import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { evaluateConnectorWritePolicy } from '../connectors/writePolicy.js'
import {
  evaluateConnectorActionPolicyFromFile, evaluateConnectorWritePolicy as fromDecisions,
} from '../pendingDecisions/connectorActionPolicy.js'

const args = { provider: 'sample', action: 'publish', userId: 21, connectionId: '5' }
const request = {
  toolName: 'oc-connect', category: 'connector_write', target: args.provider,
  command: 'oc-connect sample write publish',
  args: { userId: args.userId, action: args.action, connectionId: args.connectionId },
} as const

test('decision and RPC use one fail-closed policy; a rule edit is visible on the very next read', async t => {
  assert.equal(fromDecisions, evaluateConnectorWritePolicy)
  const home = await mkdtemp(join(tmpdir(), 'oc-policy-read-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'policy.yaml')
  const read = async (file = path) => {
    const sync = evaluateConnectorActionPolicyFromFile(request, file)
    const asyncResult = await evaluateConnectorWritePolicy({ ...args, policyPath: file })
    assert.equal(asyncResult.source, sync.source)
    assert.deepEqual(asyncResult.evaluation, sync.evaluation)
    return asyncResult
  }
  assert.equal((await read()).source, 'default')
  assert.equal((await read(home)).blockPreapproval, true)
  for (const source of ['', 'invalid: [', 'version: 1\nrules: null']) {
    await writeFile(path, source)
    const res = await read()
    assert.equal(res.source, 'invalid')
    assert.equal(res.evaluation.configError, true)
    assert.equal(res.blockPreapproval, true)
  }
  for (const tier of ['human_approval', 'deny', 'ai_review']) {
    await writeFile(path, JSON.stringify({ version: 1, rules: [{
      id: 'sample-review', priority: 999, tier, reason: 'review requested',
      match: { category: 'connector_write', target: args.provider },
    }] }))
    const result = await read()
    assert.equal(result.source, 'file')
    assert.equal(result.evaluation.tier, tier)
    assert.equal(result.denied, tier === 'deny')
    assert.equal(result.blockPreapproval, true)
  }
})

test('an injected evaluator takes precedence; exceptions cannot silently authorize a write', async () => {
  await assert.rejects(evaluateConnectorWritePolicy({
    ...args, evaluator: () => { throw new Error('unavailable') },
  }), /unavailable/)
})
