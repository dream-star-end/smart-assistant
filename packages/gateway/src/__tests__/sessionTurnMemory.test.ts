import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryDir, closeSessionsDb, getSessionsDb } from '@openclaude/storage'
import { resolveOptionalGatewayPort } from '../gatewayTypes.js'
import { beginMemoryTurnTracking, recordProvidedMemoryHints } from '../session/turnMemory.js'
import { pendingMemoryTurns } from '../turnMemoryJournal.js'

test('a standalone submit survives observer installation, with one journal and one terminal claim', async t => {
  t.after(() => closeSessionsDb())
  const sessionKey = 'agent:main:webchat:dm:standalone-tracking'
  const agentId = 'main'
  const turnIndex = 1
  const event = { sessionKey, agentId, turnIndex }
  const dir = new MemoryDir(agentId).dirPath()
  await mkdir(dir, { recursive: true })
  assert.equal(resolveOptionalGatewayPort('memoryControls'), undefined)
  await beginMemoryTurnTracking({ ...event, userText: 'hello' })
  await recordProvidedMemoryHints(sessionKey, agentId, turnIndex, 1)
  await writeFile(join(dir, 'created.md'), 'new')
  assert.deepEqual(pendingMemoryTurns(sessionKey), [turnIndex])
  assert.deepEqual(pendingMemoryTurns(sessionKey.slice(0, -1)), [])

  const observer = await import('../memoryTurnObserver.js')
  assert.ok(resolveOptionalGatewayPort('memoryControls'))
  await Promise.all([observer.recordSnapshotDiff(event), observer.recordSnapshotDiff(event)])
  assert.deepEqual(pendingMemoryTurns(sessionKey), [])
  const db = await getSessionsDb()
  const events = db.prepare(
    'SELECT operation FROM memory_usage_events WHERE session_key=? ORDER BY operation',
  ).all(sessionKey)
  assert.deepEqual(events, [{ operation: 'core_write' }, { operation: 'index_injected' }])
})
