import { createConnection } from 'node:net'

// Route Node's native fetch() through HTTP_PROXY when set so gateway-internal
// OAuth token exchange / refresh (handleOAuthCallback / _refreshToken hits
// platform.claude.com / auth.openai.com) goes through the residential proxy.
// CCB and MCP subprocesses already pick up HTTP_PROXY via env inheritance and
// their own proxy-aware HTTP clients; this closes the gap for the gateway
// process itself, since Node fetch() does NOT auto-read HTTP_PROXY.
// EnvHttpProxyAgent reads HTTP_PROXY/HTTPS_PROXY/NO_PROXY (and lowercase)
// itself; with no proxy env it is effectively a normal Agent.
export async function installGatewayHttpProxy() {
  const { setGlobalDispatcher, EnvHttpProxyAgent } = await import('undici')
  setGlobalDispatcher(new EnvHttpProxyAgent())
}

/** TCP 探测 gateway 端口是否在监听(bind 0.0.0.0/:: 时用回环地址探测)。 */
export function probeGatewayPort(bind: string, port: number): Promise<boolean> {
  const host = bind === '0.0.0.0' || bind === '::' || bind === '' ? '127.0.0.1' : bind
  return new Promise((resolveProbe) => {
    const sock = createConnection({ host, port })
    const done = (ok: boolean) => {
      sock.removeAllListeners()
      sock.destroy()
      resolveProbe(ok)
    }
    sock.setTimeout(1500)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}
