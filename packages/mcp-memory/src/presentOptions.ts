/**
 * Cursor 引擎 detached 选项卡投递。
 * 只校验并立刻返回,不 POST 网关、不等待用户。卡面由 gateway cursorAdapter
 * 把合法参数注入 ```options 围栏;点选仍是下一条普通用户消息。
 */

import { createPresentOptionsCodec } from '@openclaude/protocol/portable'

import { usesCursorQuestionBridge } from './toolEnginePolicy.js'

export type { PresentOption, PresentOptionsPayload } from '@openclaude/protocol/portable'
export { shouldListPresentOptions, usesCursorQuestionBridge } from './toolEnginePolicy.js'

export const { normalizePresentOptions, formatPresentOptionsFence } = createPresentOptionsCodec()

export type PresentOptionsHandleResult =
  | { ok: true; message: string }
  | { ok: false; message: string }

export function createPresentOptionsCallBudget(limit = 4): () => boolean {
  const maxCalls = Math.max(0, Math.floor(limit))
  let used = 0
  return () => {
    if (used >= maxCalls) return false
    used += 1
    return true
  }
}

export function handlePresentOptions(
  args: unknown,
  ctx: { engineId: string; delegationDepth: number },
): PresentOptionsHandleResult {
  if (ctx.delegationDepth > 0) {
    return {
      ok: true,
      message: JSON.stringify({
        status: 'skipped',
        reason:
          'subagent has no interactive user — decide yourself, or list numbered options in your final report',
      }),
    }
  }
  if (!usesCursorQuestionBridge(ctx.engineId)) {
    return {
      ok: false,
      message: 'present_options is only available on the Cursor engine; use the engine-native question tool',
    }
  }
  if (!normalizePresentOptions(args)) {
    return {
      ok: false,
      message: 'present_options 参数无效:需要 {question?, multi?, options:[{label, desc?}]}，options 1-12 项',
    }
  }
  return {
    ok: true,
    message:
      '选项卡已投递。立刻结束本回合，不要再写 ```options 围栏，不要轮询。用户点选会作为下一条普通消息到达。',
  }
}
