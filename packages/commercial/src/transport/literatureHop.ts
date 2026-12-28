import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

/** The caller has already validated and pinned the URL. This is a fresh
 * single-hop transport, even if the protocol stays the same across hops. */
export function isolatedLiteratureHop(url: URL, capture: (socket: Duplex) => void) {
  const plain = url.protocol === 'http:'
  const agent: HttpAgent = plain
    ? new HttpAgent({ keepAlive: false })
    : new HttpsAgent({ keepAlive: false })
  // Capture before Agent.oncreate assigns the socket to the request. Cancellation in that
  // window may emit request.close without ever emitting request.socket.
  const connect = agent.createConnection.bind(agent)
  agent.createConnection = (options, callback) => {
    const socket = connect(options, callback)
    if (socket) capture(socket)
    return socket
  }
  return { agent, request: plain ? httpRequest : httpsRequest }
}

/** CONNECT to the already-validated loopback proxy uses plain HTTP even
 * for TLS destinations. This selection must not consult the target URL. */
export function literatureProxyConnect(): typeof httpRequest {
  return httpRequest
}
