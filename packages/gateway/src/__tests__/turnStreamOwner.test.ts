import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { CcbMessageParser } from '../ccbMessageParser.js'
import { CodexAdapter } from '../engine/codexAdapter.js'
import { codexTurnProgram } from '../engine/codexTurnProgram.js'
import { openTurnExecution, openTurnStream, withPinnedProgram, withTurnStream } from '../engine/turnStreamOwner.js'
import { bindTurnAccounting } from '../turnStreamAccounting.js'
import { bindTurnAccounting as engineAccounting } from '../engine/turnStreamAccounting.js'

test('the public and parser accounting paths have a single boot owner', () => {
  assert.equal(bindTurnAccounting, engineAccounting)
})

class NewStream extends CcbMessageParser {
  override parse(message: Parameters<CcbMessageParser['parse']>[0]) {
    if (message.type === 'result') this.assistantBuf += 'new'
    super.parse(message)
  }
}

const totals = () => ({ totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 })
function options(owner = totals()) {
  return { sessionTotals: owner, toolUseIdToName: new Map<string, string>(), onEvent() {}, onFinish() {} }
}

test('an independent program keeps the boot parser and can only bind once to its exact owner', async () => {
  const a = options(), b = options()
  await withPinnedProgram(a.sessionTotals, codexTurnProgram, async () => {
    await Promise.resolve()
    assert.equal(openTurnExecution(b).codex, undefined)
    const selected = openTurnExecution(a)
    assert.equal(selected.parser.constructor, CcbMessageParser)
    assert.equal(selected.codex, codexTurnProgram)
    assert.equal(openTurnExecution(a).codex, undefined)
  })
  await withTurnStream(a.sessionTotals, NewStream, async () =>
    withPinnedProgram(a.sessionTotals, undefined, async () => {
      assert.equal(openTurnStream(a).constructor, NewStream)
    }))
})

test('the selected stream belongs only to the exact attempt, even across a renewal', async () => {
  const a = options(), b = options()
  let resume!: () => void
  const renew = new Promise<void>(resolve => { resume = resolve })
  const first = withTurnStream(a.sessionTotals, NewStream, async () => {
    await renew
    assert.equal(openTurnStream(b).constructor, CcbMessageParser)
    const selected = openTurnStream(a)
    assert.equal(openTurnStream(a).constructor, CcbMessageParser)
    return selected
  })
  const second = openTurnStream(b)
  resume()
  assert.equal((await first).constructor, NewStream)
  assert.equal(second.constructor, CcbMessageParser)
  assert.equal(openTurnStream(a).constructor, CcbMessageParser)
})

test('a cancelled attempt cannot leak its generation into a detached task or retry', async () => {
  const a = options()
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  let detached!: Promise<CcbMessageParser>
  await assert.rejects(withTurnStream(a.sessionTotals, NewStream, async () => {
    detached = done.then(() => openTurnStream(a))
    throw new Error('renewal cancelled')
  }), /renewal cancelled/)
  release()
  assert.equal((await detached).constructor, CcbMessageParser)
  assert.equal(openTurnStream(a).constructor, CcbMessageParser)
})

test('a throwing stream constructor cannot be retried on the boot implementation', async () => {
  const a = options()
  let constructions = 0
  class Broken extends CcbMessageParser {
    constructor(opts: ConstructorParameters<typeof CcbMessageParser>[0]) {
      super(opts)
      constructions++
      throw new Error('broken executor')
    }
  }
  await assert.rejects(withTurnStream(a.sessionTotals, Broken, async () => openTurnStream(a)), /broken executor/)
  assert.equal(constructions, 1)
  assert.equal(a.sessionTotals.turns, 0)
})

test('resident accounting claims once, preserves reset deltas and external charges', () => {
  const owner = totals()
  const first = bindTurnAccounting(owner, 'native')
  assert.deepEqual(first(4), { cost: 4, totalCost: 4, turn: 1 })
  assert.equal(first(99), first(4))
  assert.deepEqual(bindTurnAccounting(owner, 'native')(7), { cost: 3, totalCost: 7, turn: 2 })
  assert.deepEqual(bindTurnAccounting(owner, 'native')(2), { cost: 2, totalCost: 9, turn: 3 })
  assert.deepEqual(bindTurnAccounting(owner, 'external')(42), { cost: 0, totalCost: 9, turn: 4 })
  assert.equal(owner._lastCcbCumulativeCost, 2)
})

test('Codex keeps one listener, Stop and billing owner across a hot attempt and rollback', async () => {
  const stops: string[] = [], requests: string[] = [], bills: string[] = []
  const events: string[] = []
  const kernel = Object.assign(new EventEmitter(), {
    model: 'codex', setConsultTurn() {},
    async submit(_input: unknown, id: string) { requests.push(id) },
    interrupt() { stops.push(requests.at(-1)!); return true },
  })
  const adapter = new CodexAdapter({ sessionKey: 'agent:test:webchat:dm:x', agentId: 'test' } as never, kernel as never)
  adapter.on('billing', bill => { bills.push(bill.requestId) })
  const owner = totals()
  const begin = (requestId: string) => adapter.submitTurn({
    input: 'hello', requestId, sessionTotals: owner, toolUseIdToName: new Map(),
    onEvent: e => { if (e.kind === 'final') events.push(requestId) },
  })
  const end = (requestId: string) => kernel.emit('message', {
    requestId, type: 'result', is_error: false, result: '', num_turns: 1,
    total_cost_usd: 0, usage: { input_tokens: 7, output_tokens: 2 },
  })
  const hot = await withTurnStream(owner, NewStream, async () => begin('hot'))
  assert.equal(adapter.interrupt(), true)
  end('hot')
  assert.equal((await hot.summary)?.assistantText, 'new')
  const next = begin('boot')
  end('hot')
  assert.equal(next.finalized, false)
  end('boot')
  end('boot')
  assert.equal((await next.summary)?.assistantText, '')
  assert.deepEqual(requests, ['hot', 'boot'])
  assert.deepEqual(stops, ['hot'])
  assert.deepEqual(bills, requests)
  assert.deepEqual(events, requests)
  assert.equal(owner.turns, 2)
  assert.equal(kernel.listenerCount('message'), 1)
})

test('tools and late output remain with their original stream after the next attempt opens', async () => {
  const owner = totals()
  const emitted: string[] = []
  const create = (id: string) => openTurnStream({
    ...options(owner),
    onToolUse: () => emitted.push(id + ':use'),
    onToolResult: () => emitted.push(id + ':result'),
    onPostFinalRuntimeEvent: () => emitted.push(id + ':tail'),
    onFinish: () => emitted.push(id + ':finish'),
  })
  const first = await withTurnStream(owner, NewStream, async () => create('hot'))
  const send = (row: unknown) => first.parse(row as Parameters<typeof first.parse>[0])
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } })
  for (let i = 0; i < 2; i++) {
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } })
  }
  send({ type: 'result', usage: {}, total_cost_usd: 3 })
  const next = create('boot')
  send({ type: 'system', subtype: 'bash_output_tail', tool_use_id: 't1', tail: 'late' })
  send({ type: 'result', usage: {}, total_cost_usd: 103 })
  assert.equal(next.finalized, false)
  assert.equal(first.pendingToolCalls, 0)
  assert.equal(first.snapshotToolsForPersistence().length, 1)
  assert.deepEqual(emitted, ['hot:use', 'hot:result', 'hot:finish', 'hot:tail'])
  assert.equal(owner.turns, 1)
  assert.equal(owner.totalCostUSD, 3)
  next.finish()
  assert.equal(emitted.at(-1), 'boot:finish')
})
