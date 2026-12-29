import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'

process.env.OPENCLAUDE_HOME = await mkdtemp(join(tmpdir(), 'oc-dream-batch-'))
const { getSessionsDb, indexTurn, loadAutoDreamQueue, recordAutoDreamSuccessfulSession } =
  await import('@openclaude/storage')

test('history lookup yields between pages; unrelated or changed turns never enter a batch', async () => {
  const scope = { agentId: 'batch-agent', userId: 'owner', limit: 100, afterSeq: 0 }
  const db = await getSessionsDb()
  const record = async (sessionId: string, user: string) => {
    await indexTurn(sessionId, 1, user, 'reply')
    return recordAutoDreamSuccessfulSession({
      agentId: scope.agentId, sessionId, completedAt: Date.now(), channel: 'webchat',
      source: { userId: scope.userId, projectId: null, turnIdx: 1, userHash: sha256Hex(user) },
    })
  }
  const first = await record('one', 'alpha')
  for (let i = 0; i < 240; i++) await indexTurn('noise', i, 'unrelated', 'response')
  const second = await record('two', 'beta')
  const third = await record('three', 'gamma')
  await indexTurn('two', 1, 'duplicate', 'response')
  const page = await loadAutoDreamQueue(scope)
  let yielded = false
  setImmediate(() => { yielded = true })
  const read = await page.locateTurns([first, second, third])
  assert.equal(yielded, true)
  assert.deepEqual(read(first), { user: 'alpha', assistant: 'reply' })
  assert.equal(read(second), null)
  assert.equal(read(-1), null)
  db.prepare("DELETE FROM sessions_fts WHERE session_id='one' AND role='user'").run()
  assert.equal(read(first), null)
  await indexTurn('three', 1, 'replaced', 'replacement')
  assert.equal(read(third), null)
  const restricted = await page.locateTurns([first])
  assert.equal(restricted(third), null)
})
