import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderCheckpointDecisions } from '../sessionCheckpointDecisions.js'

const RULES = {
  split: (text: string) =>
    text
      .split(/[。\n;；]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  negative: /禁止|不要|严禁|不可|\b(?:never|do not|forbid)\b/i,
  decision: /预算|端口|上限|方案|改为|改成|撤销|撤回|最终决定|决定/,
}

describe('renderCheckpointDecisions cross-compaction field tracking (OCV5-1729)', () => {
  it('omits historical decision and marks replacement on 2nd-compaction revision', () => {
    const firstCheckpoint = [
      '## Rolling Context Checkpoint',
      ...renderCheckpointDecisions(
        [
          { role: 'user', text: '青禾项目预算为 50万' },
          { role: 'assistant', text: '收到，已记录预算 50万。' },
        ],
        RULES,
        1200,
      ),
    ].join('\n')

    assert.match(firstCheckpoint, /\[U1 原话\] 青禾项目预算为 50万/)

    const secondLines = renderCheckpointDecisions(
      [
        {
          role: 'user',
          text: `<openclaude_rolling_checkpoint>\n${firstCheckpoint}\n</openclaude_rolling_checkpoint>\n<current_user_message>\n青禾项目预算改为 30万\n</current_user_message>`,
        },
        { role: 'assistant', text: '已更新预算为 30万。' },
      ],
      RULES,
      1200,
    ).join('\n')

    assert.doesNotMatch(secondLines, /青禾项目预算为 50万/)
    assert.match(secondLines, /\[U1 修订·替代 U1\] 青禾项目预算改为 30万/)
  })

  it('omits historical decision on 2nd-compaction withdrawal with matching value', () => {
    const firstCheckpoint = [
      '## Rolling Context Checkpoint',
      ...renderCheckpointDecisions(
        [
          { role: 'user', text: '先聊聊架构' },
          { role: 'user', text: '讨论排期' },
          { role: 'user', text: '青禾项目预算为 50万' },
        ],
        RULES,
        1200,
      ),
    ].join('\n')

    assert.match(firstCheckpoint, /\[U3 原话\] 青禾项目预算为 50万/)

    const secondLines = renderCheckpointDecisions(
      [
        {
          role: 'user',
          text: `<openclaude_rolling_checkpoint>\n${firstCheckpoint}\n</openclaude_rolling_checkpoint>\n<current_user_message>\n撤销青禾项目预算为 50万\n</current_user_message>`,
        },
      ],
      RULES,
      1200,
    ).join('\n')

    assert.doesNotMatch(secondLines, /\[历史 U3 原话\]/)
    assert.match(secondLines, /\[U1 撤回·不恢复旧值·替代 U3\] 撤销青禾项目预算为 50万/)
  })

  it('preserves historical revision replaces-ref and replaces it again on 3rd compaction', () => {
    const prior = [
      '## Rolling Context Checkpoint',
      '- **Mid-Session Decisions & Corrections**:',
      '  - [U5 修订·替代 U3] 青禾项目预算改为 30万',
    ].join('\n')

    const carried = renderCheckpointDecisions(
      [
        {
          role: 'user',
          text: `<openclaude_rolling_checkpoint>\n${prior}\n</openclaude_rolling_checkpoint>\n<current_user_message>\n继续推进接口设计\n</current_user_message>`,
        },
      ],
      RULES,
      1200,
    ).join('\n')
    assert.match(carried, /\[历史 U5 修订·替代 U3\] 青禾项目预算改为 30万/)

    const third = renderCheckpointDecisions(
      [
        {
          role: 'user',
          text: `<openclaude_rolling_checkpoint>\n${carried}\n</openclaude_rolling_checkpoint>\n<current_user_message>\n青禾项目预算改为 20万\n</current_user_message>`,
        },
      ],
      RULES,
      1200,
    ).join('\n')
    assert.doesNotMatch(third, /青禾项目预算改为 30万/)
    assert.match(third, /\[U1 修订·替代 U5\] 青禾项目预算改为 20万/)
  })

  it('registers historical conflict entries so an explicit revision omits all prior conflicting values', () => {
    const priorConflict = [
      '## Rolling Context Checkpoint',
      '- **Mid-Session Decisions & Corrections**:',
      '  - [U2 冲突·仅确认该字段] 青禾项目预算为 50万',
      '  - [U3 冲突·仅确认该字段] 青禾项目预算为 80万',
    ].join('\n')

    const resolved = renderCheckpointDecisions(
      [
        {
          role: 'user',
          text: `<openclaude_rolling_checkpoint>\n${priorConflict}\n</openclaude_rolling_checkpoint>\n<current_user_message>\n青禾项目预算改为 60万\n</current_user_message>`,
        },
      ],
      RULES,
      1200,
    ).join('\n')

    assert.doesNotMatch(resolved, /青禾项目预算为 50万/)
    assert.doesNotMatch(resolved, /青禾项目预算为 80万/)
    assert.match(resolved, /\[U1 修订·替代 U3\] 青禾项目预算改为 60万/)
  })
})
