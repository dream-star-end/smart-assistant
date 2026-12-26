import type { OutboundMessage } from '@openclaude/protocol'

/** Keep the legacy visible notification and agentId, but identify its origin
 * independently of the wording. A crash may precede the very first model token. */
export function buildSessionCrashNotice(
  ev: { sessionKey: string; peerId: string; agentId: string },
): OutboundMessage & { agentId: string } {
  return {
    type: 'outbound.message',
    sessionKey: ev.sessionKey,
    channel: 'webchat',
    peer: { id: ev.peerId, kind: 'dm' },
    agentId: ev.agentId,
    systemNotice: 'session_crashed',
    blocks: [{ kind: 'text', text: '⚠️ AI 进程异常退出，下一条消息将自动恢复上下文。' }],
    isFinal: true,
  }
}
