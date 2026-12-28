// The master embeds local execution. It does not load outbound broker adapters.
import { defineGatewayRuntime, type GatewayRuntime } from './contracts/runtimeInstallation.js'
import * as turn from './turnHost.js'
import * as delegation from './delegateGatewayWork.js'
import * as schedule from './cronTaskWebhook.js'

export const gatewayRuntime: GatewayRuntime = defineGatewayRuntime({ turn, delegation, schedule })
