import { NativeMembers, observeNativeDelegation } from '../nativeDelegation.js'
import { recordOf, type TurnContext } from './types.js'

const turns = new WeakMap<TurnContext, Map<string, NativeMembers>>()

/** Headless step_update. The member list is a launch receipt, not a result.
 * Keep ids only in this turn; never expose role text, log_uri or workspace_uris.
 * Swarm tools keep their independent authoritative watcher. */
export function nativeTaskStep(ctx: TurnContext, id: string, step: Record<string, unknown>,
                               name: string, state: string): boolean {
  if (!observeNativeDelegation()) return false
  const rows = recordOf(step.subagent_info)?.subagents
  const prior = ctx.tools.get(id)
  const known = turns.get(ctx)?.get(id)
  if (!known && (prior || (name !== 'invoke_subagent' && (name || !Array.isArray(rows))))) return false
  if (known && name && name !== 'invoke_subagent') return false
  let members = known
  if (!members) {
    members = new NativeMembers('antigravity')
    let index = turns.get(ctx)
    if (!index) turns.set(ctx, index = new Map())
    index.set(id, members)
  }
  let changed = !prior
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const child = recordOf(row)?.conversation_id
      if (child !== ctx.conversationId && members.update(child, 'accepted')) changed = true
    }
  }
  const now = Date.now()
  const inputJson = {
    description: 'Antigravity 子任务', openclaudeOrigin: 'antigravity-native',
    nativeDelegation: members.snapshot(),
  }
  const tool = prior ?? {
    toolUseId: id, blockId: id, toolName: 'Agent', inputJson, inputPreview: inputJson.description,
    output: '', completed: false, isError: false, durationMs: 0, ts: now, arrivedAt: now,
    eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
  }
  if (!prior) {
    ctx.tools.set(id, tool)
    ctx.toolStartedAt.set(id, now)
    ctx.pendingToolIds.add(id)
    ctx.params.toolUseIdToName.set(id, tool.toolName)
  }
  if (changed) {
    tool.inputJson = inputJson
    ctx.params.onEvent({ kind: 'block', block: {
      kind: 'tool_use', blockId: id, toolName: tool.toolName, partial: false,
      inputJson, inputPreview: tool.inputPreview,
    } })
  }
  if (!prior) ctx.params.onEvent({
    kind: 'tool_use_detected', tool: { name: 'invoke_subagent', id, input: inputJson },
  })
  // A late list can enrich a completed launch, but must not fire a
  // second result or reopen the provider operation.
  if (prior?.completed) return true
  if (state === 'DONE' || state === 'ERROR' || state === 'CANCELED' || state === 'CANCELLED' || state === 'SKIPPED') {
    const failed = state === 'ERROR' || !!recordOf(recordOf(step.tool_info)?.error)
    const canceled = !failed && (state === 'CANCELED' || state === 'CANCELLED')
    const skipped = !failed && state === 'SKIPPED'
    tool.isError = failed
    tool.completed = true
    tool.durationMs = now - (ctx.toolStartedAt.get(id) ?? now)
    tool.ts = now
    const output = failed
      ? '原生委派调用失败'
      : canceled
        ? '原生委派已取消'
        : skipped
          ? '原生委派已跳过'
          : '已发起，子任务结果待确认'
    tool.output = output
    ctx.pendingToolIds.delete(id)
    ctx.params.onEvent({ kind: 'block', block: {
      kind: 'tool_result', toolUseBlockId: id, toolName: tool.toolName, isError: failed, output, preview: output,
    } })
    ctx.params.onEvent({ kind: 'tool_result_detected', result: {
      toolUseId: id, toolName: 'invoke_subagent', preview: output, isError: failed,
      durationMs: tool.durationMs, inputPreview: tool.inputPreview,
      ...(failed ? { terminationReason: 'tool_error' as const } : {}),
    } })
  }
  return true
}
