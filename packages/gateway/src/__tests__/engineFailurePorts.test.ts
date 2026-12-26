import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngine, registerEngine, type EngineCreateOpts } from '../engine/registry.js'
import { engineFailureJournal } from '../engine/failureJournal.js'
import { paths } from '@openclaude/storage/paths'

// The registry can fail before a SessionManager or any adapter has installed a hook.
// Exercise its default journal, not an injected test sink.
test('early constructor failures use the isolated test spool and ordered classifier', async () => {
  const { paths: storagePaths } = await import('@openclaude/storage')
  assert.strictEqual(paths, storagePaths)
  const engine = 'startup-journal-test'
  const secret = 'private-startup-fixture'
  const opts = { sessionKey: 'test:' + secret, agentId: 'test', agentBaseDir: paths.home } as EngineCreateOpts
  const messages = [
    'CODEX_CHATGPT_WS_DIRECT: Network unreachable',
    'BODY_FIELD_TOO_LARGE; Network unreachable',
  ]
  for (const message of messages) {
    const failure = new Error(message + ': ' + secret)
    registerEngine(engine, () => { throw failure })
    assert.throws(() => createEngine(engine, opts), err => err === failure)
  }
  await engineFailureJournal.drain()
  assert.notEqual(engineFailureJournal.directory, join(storagePaths.logsDir, 'engine-failures'))
  const raw = await readFile(join(engineFailureJournal.directory, 'failures.0.jsonl'), 'utf8')
  assert.ok(!raw.includes(secret))
  const rows = raw.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.engine === engine)
  assert.deepEqual(rows.map(row => [row.stage, row.causes[0].classification]), [
    ['create', 'upstream_failed'],
    ['create', 'request_too_large'],
  ])
  assert.notEqual(rows[0].attemptId, rows[1].attemptId)
})
