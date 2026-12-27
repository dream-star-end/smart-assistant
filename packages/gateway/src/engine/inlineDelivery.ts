import { isDelegateInlinePushCcbEnabled, isDelegateInlinePushCodexEnabled } from '../gatewayRuntimeSettings.js'

export function isDelegateInlinePushEnabled(
  engine: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (engine === 'ccb') return isDelegateInlinePushCcbEnabled(env)
  if (engine === 'codex') return isDelegateInlinePushCodexEnabled(env)
  return false
}
