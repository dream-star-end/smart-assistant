import { hostIdentitySettings } from '../settings/containerRuntime.js'
import { hasContainerIdentity } from '../contracts/containerIdentity.js'

/**
 * v3/v5 商业版用户容器判定。双信号 OR 兜底(自 subprocessRunner 收口迁此,单一权威):
 *  - OC_CONTAINER_ID:私有 env,v3supervisor 仅在 bridgeSecret 就位时注入(语义最清晰)。
 *  - CLAUDE_CONFIG_DIR === '/run/oc/claude-config':v3supervisor.ts 无条件注入,
 *    即使 bridgeSecret 缺失(降级模式,容器无 OC_CONTAINER_ID)依然能识别为容器。
 * 个人版 master / dev 都不会出现这两条之一,信号空间不重叠。
 */
export function isV3ContainerRuntime(env: NodeJS.ProcessEnv = hostIdentitySettings()): boolean {
  return hasContainerIdentity(env)
}
