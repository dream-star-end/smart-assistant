import assert from 'node:assert/strict'
import { setImmediate as nextTick } from 'node:timers/promises'
import { test } from 'node:test'
import type { SkillOutcome } from '@openclaude/storage'
import { GatewayEventBus, createEvent } from '../eventBus.js'
import { bindSkillLearningObserver } from '../skillLearningObserver.js'

function harness() {
  const bus = new GatewayEventBus()
  const captured: SkillOutcome[] = []
  const traceId = 'a'.repeat(32)
  const turn = { sessionKey: 'agent:main:webchat:dm:userone', traceId, turnIndex: 1 }
  let toggle = (_enabled: boolean) => {}
  let projectId: string | null = null
  const stop = bindSkillLearningObserver(
    bus, () => ({ agentId: 'main', _currentTurnTraceId: traceId, projectId }),
    async item => { captured.push(item) }, cb => { toggle = cb; return () => {} },
  )
  function call(toolName: string, input: object, outputPreview?: string, isError = false) {
    bus.emit('tool.called', createEvent('tool.called', 'main', {
      ...turn, durationMs: 1, isError, toolName, inputPreview: JSON.stringify(input), outputPreview,
    }))
  }
  return {
    captured, stop, bus, call, toggle,
    bindProject: () => { projectId = 'different' },
    search: () => call('mcp__openclaude-memory__skill_search',
      { query: '月结对账核查' }, 'No matching skills found for "月结对账核查".\nTry a broader query'),
    read: (name = 'ledger') => call('codex:mcpToolCall', {
      server: 'openclaude_memory', tool: 'skill_view', arguments: { name },
    }),
    finish: (trace = traceId) => bus.emit('turn.completed', createEvent('turn.completed', 'main', {
      ...turn, traceId: trace, durationMs: 1, toolCalls: 3, terminalStatus: 'completed',
      usage: { inputTokens: 0, outputTokens: 0 },
    })),
  }
}

test('Codex completed envelopes: a bounded result is usable but an argument or unrelated output is not', async () => {
  const h = harness()
  h.toggle(true)
  const args = { type: 'mcpToolCall', server: 'openclaude_memory', tool: 'skill_search', arguments: { query: '月结对账核查' } }
  const receipt = 'No matching skills found for "月结对账核查".\n'
  for (const line of ['Try a broader query', '按需查阅线索：ledger']) {
    const text = receipt + line + '\n' + 'a'.repeat(500)
    const envelope = JSON.stringify({ ...args, status: 'completed', result: { content: [{ type: 'text', text }] } })
    h.call('codex:mcpToolCall', args, envelope.slice(0, 500))
    h.read(); h.finish()
  }
  h.call('codex:mcpToolCall', args, JSON.stringify({ ...args, text: receipt + 'fake' }))
  h.read(); h.finish()
  await nextTick()
  assert.deepEqual(h.captured.map(r => [r.query, r.hinted]), [
    ['月结对账核查', false], ['月结对账核查', true], [undefined, undefined],
  ])
  h.stop()
})

test('only an opted-in current single-skill turn can supply discovery evidence, never a business success', async () => {
  const h = harness()
  h.search(); h.read(); h.finish()
  h.toggle(true)
  h.search(); h.read(); h.finish('b'.repeat(32))
  await nextTick()
  assert.equal(h.captured.length, 0)
  h.finish()
  assert.equal(h.captured.length, 0)
  await nextTick()
  assert.equal(h.captured[0]?.query, '月结对账核查')
  assert.equal(h.captured[0]?.outcome, 'unknown')
  h.read(); h.read('other'); h.finish()
  h.search(); h.read(); h.finish()
  h.toggle(false)
  await nextTick()
  assert.equal(h.captured.length, 1)
  h.toggle(true)
  h.read(); h.call('other', { private: 'must never be saved' }, 'private result', true); h.finish()
  await nextTick()
  assert.equal(h.captured[1]?.outcome, 'issue')
  assert.doesNotMatch(JSON.stringify(h.captured), /private result|must never be saved/)
  h.bindProject(); h.search(); h.read(); h.finish()
  await nextTick()
  assert.equal(h.captured.length, 2)
  h.stop()
  assert.equal(h.bus.listenerCount('turn.completed'), 0)
  assert.equal(h.bus.listenerCount('tool.called'), 0)
})
