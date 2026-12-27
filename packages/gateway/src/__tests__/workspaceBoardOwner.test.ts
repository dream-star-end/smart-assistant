import type { GatewayHttpHost } from '../gatewayHttp.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('workspace decisions notify the current office on the owning Gateway, only after commit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'oc-workspace-office-'))
  const previous = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = home
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const { handleHttp } = await import('../gatewayHttp.js')
  const { Gateway } = await import('../server.js')
  const { attachOffice, OfficeControl } = await import('../assistant/officeControl.js')
  const { signJwt } = await import('../auth.js')
  const board = await import('../taskboard/db/index.js')
  assert.ok(board.resolveTaskboardDbPath().startsWith(`${home}/`))
  const db = board.getTaskboardDb()
  const project = board.createProject(db, { key: 'CHECK', name: 'Office delivery' })
  const ticket = board.createTicket(db, { projectId: project.id, type: 'chore', title: 'test', reporter: 'user:fixture' })
  const accessToken = 'synthetic-board-owner-only'
  const gw = new Gateway({
    config: {
      version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: join(home, 'sessions.db') },
      defaults: { model: 'glm-5.2', permissionMode: 'default' }, channels: { webchat: { enabled: true } },
    } as never,
    agentsConfig: { agents: [{ id: 'main', model: 'glm-5.2' }], routes: [], default: 'main' },
  })
  const server = createServer((req, res) => handleHttp.call(gw as unknown as GatewayHttpHost, req, res))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/api/board/tickets/${ticket.id}/approve`
    const owner = signJwt({ userId: 'default', exp: Math.floor(Date.now() / 1000) + 600 }, accessToken)
    const approve = async (expectedVersion: number) => {
      const res = await fetch(url, {
        method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion }), signal: AbortSignal.timeout(10_000),
      })
      const body = await res.json()
      return { status: res.status, body }
    }
    const decisions: string[] = []
    const office = { uid: 'fixture', control: new OfficeControl(db), watching: () => true, react() {} }
    attachOffice(gw, { ...office, notifyDecisionChange: () => decisions.push('obsolete') })
    const stale = await approve(ticket.version + 1)
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(decisions.length, 0)
    attachOffice(gw, { ...office, notifyDecisionChange: () => {
      decisions.push(board.getTicket(db, ticket.id)?.status ?? 'missing')
    } })
    const response = await approve(ticket.version)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(board.getTicket(db, ticket.id)?.status, 'ready')
    assert.deepEqual(decisions, ['ready'])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    board.closeTaskboardDb()
  }
})
