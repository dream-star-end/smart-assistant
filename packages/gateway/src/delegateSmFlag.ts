import { isDelegateInlinePushCcbEnabled, isDelegateInlinePushCodexEnabled } from './gatewayRuntimeSettings.js'

export {
  isDelegateSmEnabled,
  isDelegateDurableEnabled,
  isDelegateDurableEffective,
  isDelegateNotifierEnabled,
  isDelegateNotifierEffective,
  isDelegateCutoverEnabled,
  isDelegateCutoverEffective,
  isDelegateInflightSurfaceEnabled,
  isDelegateInflightSurfaceEffective,
  isDelegateInlinePushCcbEnabled,
  isDelegateInlinePushCodexEnabled,
  resolveDelegateCallbackOwner,
} from './gatewayRuntimeSettings.js'

export function isDelegateInlinePushEnabled(
  engine: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (engine === 'ccb') return isDelegateInlinePushCcbEnabled(env)
  if (engine === 'codex') return isDelegateInlinePushCodexEnabled(env)
  return false
}
