import {
  PERSONAL_CHAT_LABELS,
  PERSONAL_CHAT_PLATFORMS,
  PersonalChatContext,
} from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'

const statuses = {
  online: '在线',
  connecting: '连接中',
  retrying: '重连中',
  failed: '连接失败',
  paused: '已暂停',
}

/** This suffix is added after history, titles and the user's text have been
 * prepared. It is not a session preference or a claim of push authorization. */
export function personalChatSuffix(context: unknown): string {
  if (!context || !Value.Check(PersonalChatContext, context)) return ''
  const source = context.platform ? PERSONAL_CHAT_LABELS[context.platform] : ''
  if (context.group) {
    return `\n\n<message-channel>本轮来自${source}群聊。仅向群内回复可公开的简短正文，不披露个人渠道或私聊信息，不输出网页控件。</message-channel>`
  }
  const states: string[] = []
  for (const key of PERSONAL_CHAT_PLATFORMS) {
    const state = context.states[key]
    if (state) states.push(`${PERSONAL_CHAT_LABELS[key]}（${statuses[state]}）`)
  }
  const origin = source ? `来自${source}私聊，请直接回复简短正文，不输出网页控件。` : ''
  const snapshot = states.length ? `${states.join('、')}。在线不代表可主动推送。` : '无。'
  return `\n\n<message-channel>本轮${origin}个人配对渠道（不含共享机器人）：${snapshot}</message-channel>`
}
