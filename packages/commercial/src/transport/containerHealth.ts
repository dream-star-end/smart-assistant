import { request as httpRequest, type IncomingMessage } from 'node:http'
import type { Dispatcher } from 'undici'

/** Capability discovery is direct-only and reads JSON, unlike the readiness probe below. */
export function readContainerCapabilities(
  boundIp: string, port: number, timeoutMs: number, directEgressDispatcher: () => Dispatcher,
) {
  return fetch(`http://${boundIp}:${port}/healthz`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
    dispatcher: directEgressDispatcher(),
  } as RequestInit & { dispatcher: Dispatcher })
}

/**
 * 单次 HTTP GET /healthz —— 2xx → ready,其他全部 false(不抛)。
 *
 * 不暴露 fetch 实现细节;失败原因(ECONNREFUSED / 超时 / 5xx)在 caller 看来都一样。
 */
export async function probeHealthzHttp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const req = httpRequest(
      {
        host,
        port,
        path: "/healthz",
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        const ok = !!res.statusCode && res.statusCode >= 200 && res.statusCode < 300;
        // 必须 resume + drain,否则 socket 不归还(影响下次 probe 的 keepalive 池)
        res.resume();
        res.on("end", () => resolve(ok));
        res.on("error", () => resolve(false));
      },
    );
    req.on("timeout", () => {
      try { req.destroy(); } catch { /* Timeout already makes the probe fail; teardown is best effort. */ }
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

// This is the bridge-local lane only. The coordinator owns admission, the
// authenticated headers, and interpreting a truncated or conflicting reply.
export function postLocalDrain(
  endpoint: { boundIp: string; port: number }, path: string, timeoutMs: number,
  headers: Record<string, string>, onResponse: (response: IncomingMessage) => void,
  onError: () => void,
) {
  const request = httpRequest({
    host: endpoint.boundIp, port: endpoint.port, method: 'POST', path, headers,
  }, onResponse)
  request.setTimeout(timeoutMs, () => request.destroy(new Error('runtime recycle drain timeout')))
  request.once('error', onError)
  request.end()
}
