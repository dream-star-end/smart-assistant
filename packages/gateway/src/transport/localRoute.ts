import http, { type IncomingMessage, type OutgoingHttpHeaders, type RequestListener } from 'node:http'

export async function bindLocalRoute(handler: RequestListener) {
  const server = http.createServer(handler)
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('ANTIGRAVITY_ROUTE_PROXY_BIND_FAILED'))
        return
      }
      resolve(addr.port)
    })
  })
  return { server, port }
}

export function postLocalRoute(
  targetUrl: URL, method: string | undefined, headers: OutgoingHttpHeaders,
  receive: (response: IncomingMessage) => void,
) {
  return http.request({
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port,
    path: targetUrl.pathname + targetUrl.search,
    method: method ?? 'POST',
    headers,
  }, receive)
}
