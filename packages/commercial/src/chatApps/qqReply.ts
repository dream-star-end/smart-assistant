import type { QQBot, ReplyTarget } from '@tencent-connect/qqbot-nodejs'
import { getNextMsgSeq } from '@tencent-connect/qqbot-nodejs/protocol'

// QQ replace frames are full snapshots but the displayed prefix is immutable.
// Use the SDK's authenticated API rather than openStream(): in 1.0.4 its
// throttled writes can outlive a binding and errors in timer flushes are lost.
// The hub already coalesces, serializes and checks ownership before each call.
export function qqReply(bot: QQBot, target: ReplyTarget, signal: AbortSignal) {
  const reply = async (text: string) => {
    await bot.sendText(target, text)
  }
  if (!target.msgId || target.scope !== 'c2c') return { reply }

  const path = `/v2/users/${encodeURIComponent(target.targetId)}/stream_messages`
  const msgId = target.msgId
  let msgSeq: number | undefined
  let id: string | undefined
  let index = 0
  let prefix = ''
  let closed = false

  async function stream(text: string, final: boolean) {
    if (closed || signal.aborted) throw new Error('QQ stream closed')
    const changed = !text.startsWith(prefix)
    if (!final && text === prefix) return
    const end = changed || final
    // A failed first ACK has no stream to finish. After a known first ACK,
    // a rejected intermediate frame still allows one terminal update.
    closed = end || !id
    msgSeq ??= getNextMsgSeq(msgId)
    const ack = await bot.api.post<{ id?: string; code?: number; err_code?: number }>(path, {
      input_mode: 'replace',
      input_state: end ? 10 : 1,
      index: index++,
      content_type: 'text',
      content_raw: changed ? `${prefix}…（请以下一条完整回复为准）` : text,
      msg_id: msgId,
      msg_seq: msgSeq,
      ...(id ? { stream_msg_id: id } : {}),
    })
    if (ack?.code || ack?.err_code || typeof ack?.id !== 'string' || !ack.id)
      throw new Error('QQ stream rejected')
    if (changed) throw new Error('QQ stream prefix changed')
    id = ack.id
    prefix = text
    closed = end
  }

  async function typing(active: boolean) {
    // QQ exposes a bounded TTL only, not a cancel frame.
    if (active && !signal.aborted) await bot.sendTyping(target, 15)
  }
  return { reply, typing, stream }
}
