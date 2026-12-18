import type { RemoteCcGatewayPort } from '../remotePool/types.js'

let remoteCcGatewayPort: RemoteCcGatewayPort | null = null

/** Injects `@openclaude/gateway` runtime helpers from `sandboxAndRemotePoolModule` (or test setup). */
export function configureRemoteCcGatewayPort(port: RemoteCcGatewayPort | null): void {
  remoteCcGatewayPort = port
}

export function getRemoteCcGatewayPort(): RemoteCcGatewayPort {
  if (!remoteCcGatewayPort) {
    throw new Error(
      'REMOTE_CC_GATEWAY_PORT_UNCONFIGURED: configureRemoteCcGatewayPort must be called during bootstrap or test setup',
    )
  }
  return remoteCcGatewayPort
}

export type { RemoteCcGatewayPort }
