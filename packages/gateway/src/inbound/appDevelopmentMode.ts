import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import type { TurnUserInput } from '../session/types.js'
import { userSentTurnFrames } from '../turnFrames.js'
import type { ExtendedInboundMessage } from './types.js'

const marker = /^\[应用开发模式\](?:\r?\n|$)/

// The marker is only a workflow choice. Never infer permission or reuse
// session state; check the raw admitted message, not quotes or history.
export function isAppDevelopmentRequest(
  frame: ExtendedInboundMessage, sessionKey: string, agentId: string,
): boolean {
  const text = frame.content.text
  if (typeof text !== 'string' || !marker.test(text)) return false
  return frame.channel === 'webchat' && frame.peer.kind === 'dm' &&
    userSentTurnFrames.has(frame) && isTopLevelCollabAgent(agentId) &&
    isTopLevelInteractiveSessionKey(sessionKey) &&
    /^(?:webh?|prompt-queue):/.test(frame.idempotencyKey) &&
    frame._syntheticBarrierOwner === undefined && frame._onSyntheticQueued === undefined &&
    !frame.content.recovery?.automatic && !frame.content.imageEdit
}

const workflow = [
  '本轮为应用开发对话，当前权限和只读限制不变。先读 coding-suite 的 references/app-development.md。',
  '根据需求、已有项目和上下文判断目标系统，接续工作并自行选择方案、构建和测试。不让用户填写技术栈、SDK、签名或设备配置。',
  '需求不全时优先做低风险可预览版本；只有影响成品的关键选择才用一句话询问。',
  '模式不代表授权。设备访问、签名、发布、付费须有相应授权；需本人确认或实际操作时再提示。',
  '默认只说用户能查看的成果、实测状态及必要下一步。不冒充已构建或已验证，不展示内部命令、工单或设备池日志。',
].join('')

export function appDevelopmentTitle(text: string): string {
  return text.replace(marker, '').trimStart()
}

// Append to the current text block before the history/retry builders size
// their prompts. Leave team/reply prefixes, media order and the source intact.
export function withAppDevelopmentWorkflow(input: TurnUserInput): TurnUserInput {
  const tail = '\n\n' + workflow
  if (typeof input === 'string') return input + tail
  const index = input.findIndex(b => b.type === 'text' && typeof b.text === 'string')
  if (index < 0) return input
  const block = input[index]!
  const copy = input.slice()
  copy[index] = { ...block, text: String(block.text) + tail }
  return copy
}
