import { request, type IncomingMessage, type RequestOptions } from 'node:http'

/** The only two transports supported by the binding, control and SSE protocols.
 * No network fallback, redirects or shared sockets across authority domains. */
export function requestRelay(options: RequestOptions, receive: (res: IncomingMessage) => void) {
  if (options.agent !== false || (!options.socketPath && options.hostname !== '127.0.0.1')) {
    throw new Error('REMOTE_RELAY_URL_INVALID')
  }
  return request(options, receive)
}
