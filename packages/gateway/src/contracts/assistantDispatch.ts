import type { AssistantRouteDecision } from '@openclaude/protocol'

function prependContext(existing: string | undefined, directive: string): string {
  return existing ? `${directive}\n\n${existing}` : directive
}

export function stripSwarmCommandPrefix(goal: string): string {
  const stripped = goal.replace(/^\/swarm\s+/, '').trim()
  return stripped || goal
}

export function shapeDispatchForExecMode(
  goal: string,
  context: string | undefined,
  decision: AssistantRouteDecision,
): { goal: string; fallbackGoal?: string; context: string | undefined } {
  if (decision.execMode === 'swarm_parallel') {
    const isAgySwarmCapable = /^antigravity-/i.test(decision.recommendedModel ?? '')
    const hasSwarmPrefix = /^\/swarm\s+/.test(goal)
    const shapedGoal = isAgySwarmCapable && !hasSwarmPrefix ? `/swarm ${goal}` : goal
    const shapedContext = prependContext(
      context,
      '[执行模式：swarm_parallel 并行协作] 请将可独立的子任务并行拆解推进，完成后汇总为一份完整结论回报给主助理。',
    )
    const fallbackGoal = /^\/swarm\s+/.test(shapedGoal) ? stripSwarmCommandPrefix(shapedGoal) : undefined
    return {
      goal: shapedGoal,
      ...(fallbackGoal && fallbackGoal !== shapedGoal ? { fallbackGoal } : {}),
      context: shapedContext,
    }
  }
  if (decision.execMode === 'roundtable_debate') {
    const shapedContext = prependContext(
      context,
      '[执行模式：roundtable_debate 多视角交叉评审] 请从多个独立视角（如支持方、反方/风控方、落地执行方）进行充分论证与交叉质询，最后收敛出清晰的综合结论、分歧点与可执行建议并回传主助理。',
    )
    return { goal, context: shapedContext }
  }
  return { goal, context }
}
