import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-board-ports-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_TASKBOARD_ENABLED = '0'
const { paths } = await import('@openclaude/storage')
const { assistantBoard } = await import('../../contracts/featurePorts.js')
const { projectBoard } = await import('../../contracts/projectBoardPort.js')
const { installAssistantBoardPort } = await import('../hostBindings.js')
const { closeTaskboardDb, createProject, createTicket, getRun, getTaskboardDb, insertRun } =
  await import('../db/index.js')

test('project storage stays lazy and follows a reopened board independently of task automation', () => {
  installAssistantBoardPort()
  assert.equal(assistantBoard().open(), null)
  assert.equal(existsSync(paths.taskboardDb), false)
})

test('a snapshot updates only context fields and never creates a run', async (t) => {
  installAssistantBoardPort()
  t.after(() => {
    closeTaskboardDb()
    rmSync(home, { recursive: true, force: true })
  })
  const storage = projectBoard()
  const db = getTaskboardDb()
  const project = createProject(db, { key: 'PT', name: 'ports' })
  const ticket = createTicket(db, {
    projectId: project.id, type: 'chore', title: 'record metadata', reporter: 'user:default',
  })
  const run = insertRun(db, {
    ticketId: ticket.id, stageId: ticket.stageId ?? 'none', trigger: 'patrol', agentId: 'main',
  })
  const original = await storage.openProjectMemory()
  assert.deepEqual(original.listOfficial(project.id), [])
  closeTaskboardDb()
  const reopened = await storage.openProjectMemory()
  assert.notEqual(original, reopened)
  assert.deepEqual(reopened.listOfficial(project.id), [])
  const snapshot = { contextSnapshotId: 'phase', contextVersion: 9, contextSha256: 'digest' }
  const extra = { ...snapshot, summary: 'not a snapshot field' }
  storage.recordRunSnapshot(run.id, extra)
  storage.recordRunSnapshot('missing', extra)
  assert.deepEqual(getRun(getTaskboardDb(), run.id), { ...run, ...snapshot })
  assert.equal(getRun(getTaskboardDb(), 'missing'), null)
  assert.equal(assistantBoard().open(), null)
})
