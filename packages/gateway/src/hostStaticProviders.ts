import { findRouteProviderForModel } from '@openclaude/protocol'
import { hostIdentitySettings } from './settings/containerRuntime.js'
import { isV3ContainerRuntime } from './engine/containerIdentity.js'
import { getHostStaticProviderKeys } from './contracts/hostProviderBinding.js'

export { isV3ContainerRuntime, getHostStaticProviderKeys }
export {
  type HostStaticProviderEnv,
  setHostStaticProviderKeys,
  resolveHostStaticProviderEnv,
} from './engine/hostStaticProviderEnv.js'

/**
 * 自检(不 throw):`model` 在当前进程形态下是否可路由。
 * resolveSyntheticTurnModel 的降级决策消费 —— 兜底模型不可路由时**不降级**,保持原
 * CODEX_BILLING_GUARD fail-closed(闸的显式错误优于换一个必 401 的模型)。
 *   - 容器身份 → true(容器经 master internal proxy 按模型名路由静态 provider,恒可达);
 *   - host + seam 已注入 → 该模型对应 provider 的 key 是否存在;
 *   - host + seam 未注入(个人版/dev)→ false(个人版本就不该走到这:调用方已 gate
 *     commercial 运行时)。
 */
export function isHostRoutableStaticModel(
  model: string,
  env: NodeJS.ProcessEnv = hostIdentitySettings(),
): boolean {
  if (isV3ContainerRuntime(env)) return true
  const keys = getHostStaticProviderKeys()
  if (!keys) return false
  const spec = findRouteProviderForModel(model)
  return !!(spec && keys[spec.id])
}
