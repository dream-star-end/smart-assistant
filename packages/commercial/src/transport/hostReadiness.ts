import { get } from 'node:http'
import { createConnection, isIPv4 } from 'node:net'
import type { V3ContainerStatus } from '../agent-sandbox/v3supervisor/types.js'

// Read-only signal, not retirement authority. A timeout or unknown response
// proves neither an exhausted generation cache nor activation of a new one.
// Never send credentials, follow redirects or probe a remote host.
export function probeTurnHost(status: V3ContainerStatus, base: string,
  matches: (lane: Record<string, unknown>) => boolean): Promise<boolean> {
  if (!status.boundIp || !isIPv4(status.boundIp) || !status.port) return Promise.resolve(false);
  return new Promise(resolve => {
    const req = get({ host: status.boundIp, port: status.port, path: "/healthz",
      signal: AbortSignal.timeout(1_000) }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("error", () => resolve(false));
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 65536) { resolve(false); res.destroy(); }
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(data);
          const lane = body?.turnRuntime;
          resolve(res.complete && res.statusCode === 200 && body?.ok === true &&
            String(body.containerId) === String(status.containerId) &&
            lane?.base === base && matches(lane));
        } catch { resolve(false); }
      });
    });
    req.on("error", () => resolve(false));
  });
}

export function probeTcpEndpoint(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('container link recovery stopped'))
  return new Promise<void>((resolve, reject) => {
    const conn = createConnection({ host, port })
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      conn.off('connect', onConnect)
      conn.off('error', onError)
      conn.destroy()
      if (err) reject(err)
      else resolve()
    }
    const onConnect = () => finish()
    const onError = (err: Error) => finish(err)
    const onAbort = () => finish(new Error('container link recovery stopped'))
    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`container link readiness probe timeout ${host}:${port}`), { code: 'ETIMEDOUT' }))
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    conn.once('connect', onConnect)
    conn.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
