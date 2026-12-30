import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { OutboundContentBlock, SwarmSnapshot } from '@openclaude/protocol'
import { RoundtableLeaderProgress } from '../leaderProgress.js'

function harness() {
  const live: OutboundContentBlock[] = []
  let ordinal = 0
  const leader = new RoundtableLeaderProgress('parent', () => ordinal++, (b) => live.push(b))
  return { live, leader }
}

it('streams only public planner lines across chunk boundaries, then opens one board', () => {
  const { live, leader } = harness()
  leader.accept({ kind: 'text', text: '进展：不属于主模型', parentToolUseId: 'nested' })
  leader.accept({ kind: 'thinking', text: 'private' })
  for (const text of ['进', '展：先查', '入口。\n进展', ': 已查到。\n', '```json\n{', '"members":', '\n进展：不可见']) {
    leader.accept({ kind: 'text', text })
  }
  assert.equal(live.map((b) => b.kind === 'text' && b.text).join(''), '先查入口。\n已查到。\n')
  const board = { roundtable: { stage: 'opening', planningRationale: '按职责分工。' } } as SwarmSnapshot
  leader.openBoard(board)
  leader.openBoard(board)
  leader.accept({ kind: 'text', text: '进展：迟到' })
  assert.equal(live.filter((b) => b.kind === 'text' && b.text.includes('按职责')).length, 1)
  assert.equal(leader.finalMessageId, 'parent-s1')
  assert.equal(leader.board?.eventOrdinal, 1)
  assert.equal(leader.withFinalText('决议')?.at(-1)?.eventOrdinal, 2)
})

it('keeps a tool-only stop on the parent turn with no invented answer or board', () => {
  const { live, leader } = harness()
  leader.accept({ kind: 'tool_use', toolName: 'Read', blockId: 'read', messageId: 'child' })
  leader.accept({ kind: 'tool_output_tail', toolUseBlockId: 'read', tail: 'a', totalBytes: 1, truncatedHead: false })
  leader.accept({ kind: 'tool_result', toolName: 'Read', toolUseBlockId: 'foreign', isError: false })
  assert.equal(live.length, 2)
  assert.ok(live[0]?.kind === 'tool_use' && live[0].messageId === 'parent-tool-read')
  assert.equal(leader.tools.get('read')?.completed, false)
  assert.equal(leader.board, undefined)
  assert.equal(leader.withFinalText('暂停'), undefined)
  assert.equal(leader.finalMessageId, 'parent')
})
