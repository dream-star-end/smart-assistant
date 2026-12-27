import { isIPv4 } from 'node:net'
import { createServer as createHttpServer, type RequestListener } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'

type Certificate = { key: string | Buffer; cert: string | Buffer }

/** The desktop and baseline listeners require a verified peer. Only the
 * protocol floor differs; neither route may downgrade to a public listener. */
export function createMutualTlsListener(
  profile: 'desktop' | 'baseline', tls: Certificate & { ca: string | Buffer }, handler: RequestListener,
) {
  return createHttpsServer({
    key: tls.key, cert: tls.cert, ca: tls.ca,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: profile === 'baseline' ? 'TLSv1.2' : 'TLSv1.3',
  }, handler)
}

export function createMuseListener(tls: Certificate, headersMs: number, requestMs: number) {
  const server = createHttpsServer({ cert: tls.cert, key: tls.key })
  server.headersTimeout = headersMs
  server.requestTimeout = requestMs
  server.keepAliveTimeout = 5_000
  return server
}

/** The caller binds the control-plane address and owns slot transitions. */
export function createControlServer(handler: RequestListener, report: (err: unknown) => void) {
  return createHttpServer((req, res) => {
    try {
      handler(req, res)
    } catch (err) {
      report(err)
      if (!res.headersSent) {
        try {
          res.statusCode = 500
          res.end()
        } catch { /* socket gone */ }
      }
    }
  })
}

/** Socket primitives supplied together to the HTTP ingress and external mTLS
 * bootstrap. Authentication and certificate policy stay with each listener. */
export const internalProxyListeners = Object.freeze({ createHttpServer, createHttpsServer, isIPv4 })
