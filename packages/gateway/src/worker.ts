// The worker owns the two container-to-master channel adapters.
import { defineGatewayRuntime, type GatewayRuntime } from './contracts/runtimeInstallation.js'
import * as turn from './turnHost.js'
import * as delegation from './delegateGatewayWork.js'
import * as schedule from './cronTaskWebhook.js'

export const gatewayRuntime: GatewayRuntime = defineGatewayRuntime({ turn, delegation, schedule })
export { makeV3WechatOutboundAdapter, makeV3QqbotOutboundAdapter } from './v3WechatOutbound.js'
export { readV3WechatOutboundConfig } from './settings/outboundIdentity.js'
