import { createServer, type RequestListener } from 'node:http'
import { type Dispatcher, Agent } from 'undici'

/** Keep the direct streaming pool private. Tests that supply their own
 * fetch implementation must not allocate (or receive) a real dispatcher. */
let dispatcher: Dispatcher | undefined
export function sandStreamRequest(init: RequestInit, fetchImpl: typeof fetch, headersTimeout: number) {
  const request: RequestInit & { dispatcher?: Dispatcher } = { ...init }
  if (fetchImpl === fetch) {
    dispatcher ??= new Agent({
      headersTimeout,
      // The relay's stall watchdog, not an arbitrary inter-chunk timeout,
      // owns stream liveness while SSE keepalives continue.
      bodyTimeout: 0,
      keepAliveTimeout: 30_000,
    })
    request.dispatcher = dispatcher
  }
  return request
}

export async function bindSandLoopback(handle: RequestListener) {
  const server = createServer(handle)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('CURSOR_SAND_RELAY_BIND_FAILED')
  }
  return { server, origin: `http://127.0.0.1:${address.port}` }
}
