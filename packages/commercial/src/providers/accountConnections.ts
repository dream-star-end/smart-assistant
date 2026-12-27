import type { PeerCertificate } from 'node:tls'
import { ProxyAgent, fetch as fetchUndici, type Dispatcher } from 'undici'

type AccountProxy =
  | { kind: 'plain'; uri: string }
  | {
      kind: 'mtls'
      uri: string
      master: { ca: Buffer; cert: Buffer; key: Buffer }
      verify: (peer: PeerCertificate) => Error | undefined
      psk: Buffer
    }

/** The proxy TLS and CONNECT credentials belong only to the proxy hop.
 * Do not override requestTls for the upstream connection. */
export function makeAccountDispatcher(proxy: AccountProxy): Dispatcher {
  if (proxy.kind === 'plain') return new ProxyAgent({ uri: proxy.uri })
  const { master, verify } = proxy
  return new ProxyAgent({
    uri: proxy.uri,
    proxyTls: {
      ca: master.ca,
      cert: master.cert,
      key: master.key,
      rejectUnauthorized: true,
      servername: 'node-agent',
      checkServerIdentity: (_servername, peerCert) => verify(peerCert),
    },
    headers: { authorization: `Bearer ${proxy.psk.toString('hex')}` },
  })
}

/** A bound dispatcher belongs to the account cache. Only an unbound Sand
 * client may consult the local fallback, and only that fallback is owned. */
export function openSandTransport(
  egress: { kind: 'ready'; dispatcher: Dispatcher } | { kind: 'unbound' },
  readFallback: () => string | undefined,
) {
  const fallback = egress.kind === 'unbound' ? readFallback() : undefined
  const owned = fallback === undefined ? undefined : new ProxyAgent(fallback)
  const dispatcher = egress.kind === 'ready' ? egress.dispatcher : owned
  return {
    fetchImpl: (url: string, init: RequestInit) =>
      fetchUndici(url, { ...init, dispatcher } as Parameters<typeof fetchUndici>[1]) as unknown as Promise<Response>,
    close: async () => { await owned?.destroy() },
  }
}
