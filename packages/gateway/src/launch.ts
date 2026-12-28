// Parsing CLI options must not construct a session or load an engine.
import { type GatewayRuntime, installGatewayRuntime } from './contracts/runtimeInstallation.js'
import type { GatewayDeps } from './gatewayTypes.js'
import type { Gateway } from './gatewayApplication.js'
export { log } from './logger.js'
export { readV3WechatOutboundConfig } from './settings/outboundIdentity.js'
export type { CommercialHook, GatewayDeps } from './gatewayTypes.js'
export type { Gateway }

export async function prepareGateway(runtime: GatewayRuntime): Promise<(deps: GatewayDeps) => Gateway> {
  installGatewayRuntime(runtime)
  const { Gateway } = await import('./gatewayApplication.js')
  return deps => new Gateway(deps)
}
