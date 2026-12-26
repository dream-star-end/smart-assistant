import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type RequestListener } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { SiteDbAgentServerOptions } from '../sites/db-agent/server.js'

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
