import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindBoardAutomation } from '../hostBindings.js'
import { enqueuePatrolExecution, type PatrolExecutionJob } from '../http.js'

test('manual patrol belongs to the active listener and preserves the enqueued job', async (t) => {
  const first = bindBoardAutomation()
  const second = bindBoardAutomation()
  t.after(() => {
    first.stop()
    second.stop()
  })
  const delivered: string[] = []
  const job: PatrolExecutionJob = {
    ticketId: 't', runId: 'r', stageId: 's', agentId: null, sessionKey: 'k', trigger: 'manual',
  }
  first.setPatrolExecutionHandler((queued) => delivered.push(`first:${queued.runId}`))
  enqueuePatrolExecution(job)
  second.setPatrolExecutionHandler((queued) => delivered.push(`second:${queued.runId}`))
  first.stop()
  first.stop()
  enqueuePatrolExecution({ ...job, runId: 'r2' })
  assert.equal(delivered.length, 0)
  await Promise.resolve()
  assert.deepEqual(delivered, ['first:r', 'second:r2'])
  second.stop()
  enqueuePatrolExecution(job)
  await Promise.resolve()
  assert.equal(delivered.length, 2)
})

test('late stop cannot unbind a reused callback on the new listener', async () => {
  const a = bindBoardAutomation()
  const b = bindBoardAutomation()
  let received = 0
  const handle = () => { received++ }
  a.setPatrolExecutionHandler(handle)
  b.setPatrolExecutionHandler(handle)
  a.stop()
  try {
    enqueuePatrolExecution({
      ticketId: 't', runId: 'r', stageId: 's', agentId: null, sessionKey: 'k', trigger: 'manual',
    })
    await Promise.resolve()
    assert.equal(received, 1)
  } finally {
    b.stop()
  }
})
