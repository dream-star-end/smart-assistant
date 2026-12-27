import { Agent, request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'

export type BridgeRequest = typeof httpRequest

/** API, file and internal traffic share the IPv4 bridge, not the TLS tunnel.
 * Callers authorize the endpoint and retain their own stream/idle policies. */
export function openContainerBridge(
  injected: BridgeRequest | undefined,
  endpoint: { boundIp: string; port: number },
  method: string, path: string, headers: RequestOptions['headers'], connectMs: number,
) {
  return (injected ?? httpRequest)({
    host: endpoint.boundIp, port: endpoint.port, method, path, headers, family: 4, timeout: connectMs,
  })
}

export function openLocalPreview(options: RequestOptions, hostname: string, port: number) {
  return httpRequest({ ...options, hostname, port, family: 4 })
}

/** One verified TLS socket per preview request; never return it to a shared pool. */
export function openTunnelPreview(
  options: RequestOptions, hostname: string, port: number, path: string,
  headers: Record<string, string | string[]>, socket: TLSSocket,
) {
  let consumed = false
  const createConnection = (): TLSSocket => {
    if (consumed) throw new Error('preview tunnel TLS socket already consumed')
    consumed = true
    return socket
  }
  try {
    return httpsRequest({
      ...options,
      hostname,
      port,
      path,
      headers,
      agent: false,
      createConnection,
    })
  } catch (err) {
    if (!consumed) socket.destroy()
    throw err
  }
}

/** One keep-alive pool per channel transport; only validated bridge targets
 * enter this path. Hosts, header signatures and absolute deadlines stay with the broker. */
export function createChannelBridgePool(
  injected: BridgeRequest | undefined, keepAliveMsecs: number, maxSockets: number,
) {
  const send = injected ?? httpRequest
  const agent = new Agent({ keepAlive: true, keepAliveMsecs, maxSockets })
  return (
    target: { host: string; port: number; method: 'GET' | 'POST'; path: string; headers: Record<string, string> },
    onResponse: (response: IncomingMessage) => void,
  ) => send({ ...target, agent }, onResponse)
}
