import { canDelegateAtDepth } from '../delegate/depth.js'
import { isEngineLocalTurnExempt } from '../modelAuthority.js'

/** Never derive permission from a model's tool args or CLI feature toggle.
 * Only remove capabilities at the depth boundary; this is NOT a spawn grant. */
export function denyNativeAtDepth(depth?: number): boolean {
  return isEngineLocalTurnExempt() && !canDelegateAtDepth(depth === undefined ? 0 : depth)
}

export function codexLeafRestrictions(depth?: number): string[] {
  return denyNativeAtDepth(depth) ? [
    '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
  ] : []
}

/** The CLI accepts Ultra but its spawn schema also exists at Max, independently
 * of multi_agent_v2. Until a hard pre-launch quota and usage/stop evidence
 * exist, refuse stale or forged requests. Never downgrade to a paid default. */
export function unavailableNativeEffort(effort: unknown): string | undefined {
  if (!isEngineLocalTurnExempt() || effort !== 'ultra') return
  return 'Ultra 暂未开放：还需验证独立运行环境、真实子任务用量和取消结果。请重新选择思考强度。'
}
