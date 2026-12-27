import { request as httpRequest } from 'node:http'

type MemoryHttpOptions = {
  headers: Record<string, string | number>
  body?: string
  timeoutMs: number
  signal?: AbortSignal
  freshConnection?: true
}

/**
 * POST JSON to the in-container gateway over node:http. We deliberately avoid
 * global fetch / undici here: the only knob we need is "wait long enough for the
 * gateway to answer", and a socket-inactivity timeout gives exactly that without
 * pulling in undici's separate 5min headersTimeout (the original bug) or a new
 * runtime dependency for this spawned MCP subprocess.
 */
function requestJson(
  method: 'GET' | 'POST',
  url: string,
  opts: MemoryHttpOptions,
  purpose: 'gateway' | 'semantic',
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method, headers: opts.headers, signal: opts.signal,
      agent: opts.freshConnection ? false : undefined,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(chunk as Buffer))
      res.on('end', () =>
        resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      )
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(opts.timeoutMs, () => {
      if (purpose === 'semantic') {
        req.destroy(new Error('core memory semantic rank timeout'))
        return
      }
      const err: any = new Error(
        `delegate client timeout after ${Math.round(opts.timeoutMs / 1000)}s`,
      )
      err.code = 'ETIMEDOUT'
      req.destroy(err)
    })
    req.end(opts.body)
  })
}

export function requestGatewayJson(
  method: 'GET' | 'POST',
  url: string,
  opts: MemoryHttpOptions & { headers: Record<string, string> },
) {
  return requestJson(method, url, opts, 'gateway')
}

export function postSemanticBatch(
  url: string, token: string, body: string, timeoutMs: number, signal?: AbortSignal,
) {
  return requestJson('POST', url, {
    body,
    timeoutMs,
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Content-Length': Buffer.byteLength(body),
    },
  }, 'semantic')
}

export function postRerankChat(baseUrl: string, apiKey: string, body: string, signal: AbortSignal) {
  return fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body, signal,
  })
}
