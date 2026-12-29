import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyMemoryTurnPolicy } from '@openclaude/storage'
import { extractCurrentUserText } from '../session/submitAdmission.js'
import { shouldEnableImplicitMemoryRecall } from '../sessionSubmit.js'

const ask = '帮我起草一封寄给海外渠道商的回信。'

describe('shouldEnableImplicitMemoryRecall (OCV5-1729)', () => {
  it('allows implicit recall for project-bound sessions and multimodal image+text turns', () => {
    const multimodalText = extractCurrentUserText([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
      { type: 'text', text: ask },
    ])
    assert.equal(multimodalText, ask)

    const policy = classifyMemoryTurnPolicy(multimodalText, 'webchat')
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        continuity: false,
        channel: 'webchat',
        userId: 'c:3',
        parentSessionKey: undefined,
        sessionKey: 'agent:main:webchat:dm:web-project-1',
        turnUserText: multimodalText,
        memoryTurnPolicy: policy,
        decisionAvailable: true,
      }),
      true,
    )
  })

  it('keeps security and authorization gates intact', () => {
    const policy = classifyMemoryTurnPolicy(ask, 'webchat')
    const base = {
      continuity: false,
      channel: 'webchat',
      userId: 'c:3',
      parentSessionKey: undefined as string | undefined,
      sessionKey: 'agent:main:webchat:dm:web-1',
      turnUserText: ask,
      memoryTurnPolicy: policy,
      decisionAvailable: true,
    }

    assert.equal(shouldEnableImplicitMemoryRecall(base), true)
    // Image-only turn (empty extracted text) must stay off
    const emptyText = extractCurrentUserText([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
    ])
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        ...base,
        turnUserText: emptyText,
        memoryTurnPolicy: classifyMemoryTurnPolicy(emptyText, 'webchat'),
      }),
      false,
    )
    // Child / delegated session stays isolated
    assert.equal(shouldEnableImplicitMemoryRecall({ ...base, parentSessionKey: 'agent:main:webchat:dm:parent' }), false)
    // Missing userId, group chat, or non-personal channel stays off
    assert.equal(shouldEnableImplicitMemoryRecall({ ...base, userId: '' }), false)
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        ...base,
        channel: 'telegram',
        sessionKey: 'agent:main:telegram:group:g1',
      }),
      false,
    )
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        ...base,
        channel: 'telegram',
        sessionKey: 'agent:main:telegram:dm:tg-1',
        memoryTurnPolicy: classifyMemoryTurnPolicy(ask, 'telegram'),
      }),
      true,
    )
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        ...base,
        channel: 'wechat',
        sessionKey: 'agent:main:wechat:dm:wx-1',
        memoryTurnPolicy: classifyMemoryTurnPolicy(ask, 'wechat'),
      }),
      true,
    )
    assert.equal(shouldEnableImplicitMemoryRecall({ ...base, channel: 'cron', sessionKey: 'agent:main:cron:job-1' }), false)
    // Explicit continuity already handled via continuity lane
    assert.equal(shouldEnableImplicitMemoryRecall({ ...base, continuity: true }), false)
    // Opt-out / ignore history stays off
    const optOut = `忽略以前的偏好，${ask}`
    assert.equal(
      shouldEnableImplicitMemoryRecall({
        ...base,
        turnUserText: optOut,
        memoryTurnPolicy: classifyMemoryTurnPolicy(optOut, 'webchat'),
      }),
      false,
    )
    // Unavailable decision service stays off
    assert.equal(shouldEnableImplicitMemoryRecall({ ...base, decisionAvailable: false }), false)
  })
})
