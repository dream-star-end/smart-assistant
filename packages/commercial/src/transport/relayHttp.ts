import { createServer, request as httpRequest, type IncomingMessage, type RequestListener } from 'node:http'
import { request as undiciRequest } from 'undici'

/** Preserve connection pooling for live streams only. Buffered retries use
 * a fresh connection so they cannot inherit a stale upstream socket. */
export function openMasterForward(
  base: URL, method: string | undefined, path: string, headers: Record<string, string | string[]>,
  mode: 'stream' | 'buffered',
) {
  return httpRequest({
    protocol: base.protocol, hostname: base.hostname, port: base.port, method, path, headers,
    ...(mode === 'buffered' ? { agent: false as const } : {}),
  })
}

export function postSlotJson(
  port: number, path: string, signal: AbortSignal, length: number, secret: string,
  onResponse: (response: IncomingMessage) => void,
) {
  return httpRequest({
    host: '127.0.0.1', port, path, method: 'POST', signal,
    headers: {
      'content-type': 'application/json',
      'content-length': String(length),
      'x-oc-egress-secret': secret,
    },
  }, onResponse)
}

/** The commissioning coordinator validates the allowed path and body cap. */
export function postCommissionFrame(
  socketPath: string, path: string, body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath, path, method: 'POST', headers: { 'content-length': Buffer.byteLength(body) },
    }, res => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (Buffer.byteLength(data) > 2 * 1024 * 1024) req.destroy(new Error('COMMISSION_RESPONSE_LIMIT'))
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 500, body: data }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(60_000, () => req.destroy(new Error('COMMISSION_RELAY_TIMEOUT')))
    req.end(body)
  })
}

export interface SearchHttpResponse {
  status: number
  text: string
}

export type SearchRequestFn = (
  url: string,
  init: {
    method: 'POST'
    headers: Record<string, string>
    body: string
    signal?: AbortSignal
    timeoutMs: number
  },
) => Promise<SearchHttpResponse>

/** Loopback HTTP, never through the global egress proxy. */
export const requestMasterSearch: SearchRequestFn = (url, init) =>
  new Promise((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(new Error('web search aborted'))
      return
    }
    const parsed = new URL(url)
    const req = httpRequest(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        method: init.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          ...init.headers,
          'content-length': Buffer.byteLength(init.body),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)),
        )
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', reject)
      },
    )
    req.setTimeout(init.timeoutMs, () => req.destroy(new Error('web search request timed out')))
    const onAbort = () => req.destroy(new Error('web search aborted'))
    init.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => init.signal?.removeEventListener('abort', onAbort))
    req.on('error', reject)
    req.end(init.body)
  })

/** Egress direct providers explicitly override this dispatcher on individual requests. */
export async function installEgressProxyFromEnvironment(): Promise<void> {
  const { setGlobalDispatcher, EnvHttpProxyAgent } = await import('undici')
  setGlobalDispatcher(new EnvHttpProxyAgent())
}

/** Shared stream listener. A long-lived LLM stream must not hit a request timeout. */
export function createEgressStreamListener(handle: RequestListener) {
  const server = createServer(handle)
  server.requestTimeout = 0
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000
  return server
}

/** A private slot serves probes only. Inflight and drain state are read per GET. */
export function createEgressHealthListener(snapshot: () => object) {
  return createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && (path === '/internal/v5/egress-slot-health' || path === '/healthz')) {
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(snapshot()))
      return
    }
    res.statusCode = 404
    res.end()
  })
}

export type CostEventRequest = typeof undiciRequest

/** One request per event, not a batch. A failed response must leave the durable
 * receipt untouched; the queue owner handles retries and fsync. */
export async function postMasterCostEvent(
  url: string, authHeader: string, secret: string, event: unknown, timeoutMs: number,
  send: CostEventRequest = undiciRequest,
): Promise<void> {
  const response = await send(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [authHeader]: secret },
    body: JSON.stringify({ events: [event] }),
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  })
  await response.body.text().catch(() => '')
  if (response.statusCode !== 200) throw new Error(`HTTP ${response.statusCode}`)
}
