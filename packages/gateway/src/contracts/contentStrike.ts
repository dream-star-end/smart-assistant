import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.content_review.open_strikes',
  domain: 'gateway.content_review',
  tier: 'L1_protocol',
  unit: 'strikes',
  rationale: 'The account decision and the user-facing appeal notice must agree on the third open strike.',
  onHit: 'fail_loud',
  owner: 'gateway',
  tunable: false,
  value: 3,
})

/** Active or still-pending strikes that count toward an account ban. */
export const CONTENT_REVIEW_STRIKE_LIMIT = limits.resolve('gateway.content_review.open_strikes')

export function shouldBanForStrikes(activeCount: number): boolean {
  return activeCount >= CONTENT_REVIEW_STRIKE_LIMIT
}

export function violationInbox(input: {
  strikeId: string
  excerpt: string
  activeCount: number
}): { title: string; bodyMd: string } {
  const banned = shouldBanForStrikes(input.activeCount)
  const title = banned ? '账号已因累计违规被封禁' : '内容违规说明'
  const bodyMd = [
    '管理员确认了一条消息违规。本条消息本身没有被拦截。',
    '',
    `摘录：${input.excerpt}`,
    '',
    `这是第 ${input.activeCount} 次记录。累计 ${CONTENT_REVIEW_STRIKE_LIMIT} 次将封禁账号。`,
    banned ? '这次已经达到上限，账号已被封禁。' : '尚未封禁账号。',
    '',
    '如果认为这是误判，可以申诉。申诉通过后，这一次不再计入。',
    `<!-- oc-appeal:${input.strikeId} -->`,
  ].join('\n')
  return { title, bodyMd }
}
