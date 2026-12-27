import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type RequestListener } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { SiteDbAgentServerOptions } from '../sites/db-agent/server.js'

/** Wire lifecycle only. The edge owns routing, bind defaults, analytics and live subscribers. */
export function createSiteEdgeListener(listener: RequestListener) {
  const server = createHttpServer(listener)
  return {
    server,
    listen(bind: string, port: number): Promise<{ port: number; address: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, bind, () => {
          server.removeListener('error', reject)
          const addr = server.address()
          resolve(!addr || typeof addr === 'string' ? { port, address: bind } : { port: addr.port, address: addr.address })
        })
      })
    },
    async close(): Promise<void> {
      if (!server.listening) return
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

export function createSiteAgentListener(
  opts: Pick<SiteDbAgentServerOptions, 'tlsCertPath' | 'tlsKeyPath'>,
  listener: RequestListener,
) {
  const useTls = Boolean(opts.tlsCertPath && opts.tlsKeyPath)
  const server = useTls
    ? createHttpsServer(
        {
          cert: readFileSync(opts.tlsCertPath!),
          key: readFileSync(opts.tlsKeyPath!),
          minVersion: 'TLSv1.2',
        },
        listener,
      )
    : createHttpServer(listener)
  return { server, useTls }
}

// Choose the existing wire protocol once per request. Callers retain their
// own CA pin, deadlines, stream backpressure and response validation.
export function siteRequestOver(tls: boolean) {
  return tls ? httpsRequest : httpRequest
}
