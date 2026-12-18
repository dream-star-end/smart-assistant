import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { handleCreateReminder, handleListReminders, handleUpdateReminder } from '../memoryServerReminders.js'
import type { McpMemorySession } from '../memoryServerSession.js'

async function fixture(t: TestContext, unavailable = false) {
  const jobs: Array<{ id: string; prompt: string }> = []
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET') {
      res.end(JSON.stringify(unavailable ? { ok: false } : { jobs }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.method === 'POST') {
      const job = { ...body, id: `remind-${jobs.length}` }
      jobs.push(job)
      res.end(JSON.stringify({ ok: true, job }))
      return
    }
    const job = jobs.find(row => req.url === `/api/cron/${row.id}`)
    if (job && req.method === 'PUT') Object.assign(job, body)
    else res.statusCode = 404
    res.end(JSON.stringify({ ok: res.statusCode === 200 }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const session = {
    ctx: { gatewayPort: addr.port, env: { OPENCLAUDE_GATEWAY_TOKEN: 'test-token' } },
  } as unknown as McpMemorySession
  return { session, jobs }
}

test('isolated scheduled tasks preserve the selected model, not a hidden default', async t => {
  const { session, jobs } = await fixture(t)
  const created = await handleCreateReminder(session, {
    schedule: '0 9 * * *', message: '准备摘要', kind: 'task', model: 'k3.1-pro',
  })
  assert.ok(!('isError' in created))
  assert.equal(Reflect.get(jobs[0], 'model'), 'k3.1-pro')
})

test('a model-only repair leaves the schedule, disabled state and instruction untouched', async t => {
  const { session, jobs } = await fixture(t)
  const job = { id: 'weekly', prompt: '既有内容', schedule: '0 8 * * 1', enabled: false }
  jobs.push({ ...job })
  for (const model of ['', 'bad name']) {
    const result = await handleUpdateReminder(session, { id: job.id, model })
    assert.ok('isError' in result && result.isError)
    assert.deepEqual(jobs[0], job)
  }
  const ok = await handleUpdateReminder(session, { id: job.id, model: 'k3.1-pro' })
  assert.ok(!('isError' in ok))
  assert.deepEqual(jobs[0], { ...job, model: 'k3.1-pro' })
})

test('editing message preserves the broadcast wrapper and leaves task instructions raw', async t => {
  const { session, jobs } = await fixture(t)
  for (const kind of ['reminder', 'task'] as const) {
    const created = await handleCreateReminder(session, {
      schedule: '0 9 * * *', message: '周一晨会', kind,
    })
    assert.ok(!('isError' in created))
  }
  for (const { id } of jobs) {
    const updated = await handleUpdateReminder(session, { id, message: '检查日程' })
    assert.ok(!('isError' in updated))
  }
  assert.deepEqual(jobs.map(job => job.prompt), [
    '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 检查日程',
    '检查日程',
  ])
})

test('unavailable job list is not empty and cannot turn a reminder into a task on edit', async t => {
  const { session, jobs } = await fixture(t, true)
  jobs.push({ id: 'remind-1', prompt: '原文' })
  const list = await handleListReminders(session)
  assert.ok('isError' in list && list.isError)
  const update = await handleUpdateReminder(session, { id: 'remind-1', message: '检查日程' })
  assert.ok('isError' in update && update.isError)
  assert.equal(jobs[0]!.prompt, '原文')
})
