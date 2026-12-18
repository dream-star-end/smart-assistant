import { isCodexLocalUltraModel, isCodexLocalPersistentModel } from '@openclaude/protocol'
import { canDelegateAtDepth } from '../delegate/depth.js'
import { isEngineLocalTurnExempt } from '../modelAuthority.js'

/** Never derive permission from a model's tool args or CLI feature toggle.
 * Only remove capabilities at the depth boundary; this is NOT a spawn grant. */
export function denyNativeAtDepth(depth?: number): boolean {
  return isEngineLocalTurnExempt() && !canDelegateAtDepth(depth === undefined ? 0 : depth)
}

// Codex 0.177 still exposes spawn_agent with only multi_agent_v2 disabled.
// Keep all three switches disabled for non-Ultra/leaf local runners. Eligible
// personal Ultra turns opt into Codex's native multi-agent v2 runtime with
// depth=1 and bounded concurrency; commercial runs stay unaffected.
export function supportsLocalUltra(model: unknown) {
  return isEngineLocalTurnExempt() && isCodexLocalUltraModel(model)
}

export function supportsLocalPersistent(model: unknown) {
  return isEngineLocalTurnExempt() && isCodexLocalPersistentModel(model)
}

export interface LocalUltraNativeMultiAgentContext {
  model: unknown
  ultra: boolean
  remote?: boolean
  readOnly?: boolean
  hermeticNoTools?: boolean
  assistantOrchestrator?: boolean
  delegationDepth?: number
}

export const CODEX_ULTRA_NATIVE_MULTI_AGENT_ARGS: readonly string[] = Object.freeze([
  'agents.enabled=true',
  'features.multi_agent=true',
  'features.multi_agent_v2=true',
  'agents.max_depth=1',
  'agents.max_threads=6',
].flatMap((setting) => ['-c', setting]))

export function allowsLocalUltraNativeMultiAgent(ctx: LocalUltraNativeMultiAgentContext): boolean {
  return ctx.ultra &&
    supportsLocalUltra(ctx.model) &&
    !ctx.remote &&
    !ctx.readOnly &&
    !ctx.hermeticNoTools &&
    !ctx.assistantOrchestrator &&
    (ctx.delegationDepth ?? 0) === 0
}

export function codexLeafRestrictions(depth?: number, platformOnly = false): string[] {
  return platformOnly || denyNativeAtDepth(depth) ? [
    '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
  ] : []
}

/** The CLI accepts Ultra but its spawn schema also exists at Max, independently
 * of multi_agent_v2. Until a hard pre-launch quota and usage/stop evidence
 * exist, refuse stale or forged requests. Never downgrade to a paid default. */
export function unavailableNativeEffort(effort: unknown): string | undefined {
  if (!isEngineLocalTurnExempt() || effort !== 'ultra') return
  return 'Ultra 暂未开放给当前会话。请使用标准速度的本地 Astra 或 Sol，退出顾问模式后再发送。'
}
