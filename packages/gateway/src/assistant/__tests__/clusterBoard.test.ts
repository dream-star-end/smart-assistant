import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerGatewayPort } from '../../gatewayTypes.js'
import { archiveProject, createProject, createTicket, openTaskboardDb, updateTicket } from '../../taskboard/db/index.js'
import { createClusterBoardLookup } from '../clusterBoard.js'

test('cluster ticket lookup requires the canonical personal owner before opening a handle', () => {
  let opened = 0
  const open = () => {
    opened++
    return null
  }
  const lookup = createClusterBoardLookup('42', open)
  for (const other of ['43', 'default', 'c:43', '']) assert.equal(lookup(other, ['QA-1']), null)
  assert.equal(createClusterBoardLookup('default', open)('default', ['QA-1']), null)
  assert.equal(opened, 0)
  assert.equal(lookup('42', []), null)
  assert.equal(opened, 1)
  assert.equal(createClusterBoardLookup('42', () => {
    throw new Error('board unavailable')
  })('42', ['QA-1']), null)
})

test('cluster reads exact active-project links in one board snapshot without mutating or disclosing task bodies', t => {
  const db = openTaskboardDb(':memory:')
  t.after(() => db.close())
  const active = createProject(db, { key: 'QA', name: '验证' })
  const retired = createProject(db, { key: 'OLD', name: '旧项目' })
  const issue = (projectId: string, title: string) =>
    createTicket(db, { projectId, title, type: 'chore', reporter: 'user', body: 'private details' })
  const first = issue(active.id, '复核发布')
  const second = issue(active.id, '核验 token=placeholder')
  issue(active.id, '无关单')
  const old = issue(retired.id, '归档单')
  archiveProject(db, retired.id)
  let opened = 0
  registerGatewayPort('assistantBoard', {
    open: () => {
      opened++
      return db
    },
  })
  const lookup = createClusterBoardLookup('42')
  const batch = [first.identifier, first.identifier, second.identifier, old.identifier, "' OR 1=1 --", 'QA-999']
  db.pragma('query_only = ON')
  const rows = lookup('42', batch)
  assert.equal(opened, 1)
  assert.deepEqual(rows?.slice().sort((a, b) => a.identifier.localeCompare(b.identifier)), [
    { id: first.id, identifier: first.identifier, title: '复核发布', status: 'backlog' },
    { id: second.id, identifier: second.identifier, title: '核验 token=[REDACTED]', status: 'backlog' },
  ])
  assert.deepEqual(lookup('42', [old.identifier]), [])
  assert.deepEqual(lookup('42', []), [])
  db.pragma('query_only = OFF')
  let ticket = first
  for (const status of ['ready', 'running', 'blocked', 'waiting_human', 'done', 'canceled'] as const) {
    ticket = updateTicket(db, ticket.id, ticket.version, { status })
    assert.equal(lookup('42', [ticket.identifier])?.[0]?.status, status)
  }
  db.exec('UPDATE tb_ticket SET id=\'replacement\' WHERE identifier=\'QA-1\'')
  assert.equal(lookup('42', [first.identifier])?.[0]?.id, 'replacement')
})
