import { get as httpGet, request as httpRequest, type IncomingMessage } from 'node:http'
import { get as httpsGet, request as httpsRequest } from 'node:https'
import { createConnection } from 'node:net'

/** The caller verifies the signed preview target and strips privileged
 * headers. Both direct HTTP and upgrade requests use this same wire path. */
export function connectPreview(
  target: URL, method: string, headers: Record<string, string | string[]>, timeout: number,
) {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  return send({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method,
    path: target.pathname + target.search,
    headers,
    family: target.hostname === '::1' ? 6 : 4,
    rejectUnauthorized: false,
    timeout,
  })
}

export function probePreview(parsed: URL, receive: (response: IncomingMessage) => void) {
  const get = parsed.protocol === 'https:' ? httpsGet : httpGet
  return get(parsed, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'User-Agent': 'OpenClaude-Preview-Probe/1',
    },
    ...(parsed.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
  }, receive)
}

/** Test the local proxy's unauthenticated response without crawling a site. */
export function probeBrowserProxy(host: string, port: number) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      host, port, method: 'GET', path: 'http://example.com/', timeout: 2_000,
    }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('timeout', () => req.destroy(new Error('proxy health probe timed out')))
    req.on('error', reject)
    req.end()
  })
}

/** A single bounded daemon RPC. Accumulate bytes before decoding UTF-8;
 * ignore notifications until the exact request id is received. */
export function runBrowserRpc(
  endpoint: { socketPath: string; version: string },
  args: Record<string, unknown>,
  opts: { cwd: string; timeoutMs: number },
  maxBytes: number,
): Promise<{ text: string; isError?: boolean }> {
  const reqId = 1
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socketPath)
    let settled = false
    const chunks: Buffer[] = []
    let totalBytes = 0
    const finish = (err: Error | null, res?: { text: string; isError?: boolean }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(res ?? { text: '' })
    }
    const timer = setTimeout(() => {
      finish(new Error('playwright daemon rpc timed out'))
    }, opts.timeoutMs)

    socket.once('error', (err) => finish(err))
    socket.once('close', () => {
      if (!settled) finish(new Error('daemon socket closed'))
    })
    socket.once('connect', () => {
      const payload = JSON.stringify({
        id: reqId,
        method: 'run',
        params: { args, cwd: opts.cwd, version: endpoint.version },
      })
      socket.write(`${payload}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      let remaining = chunk
      while (remaining.length > 0 && !settled) {
        const nlIdx = remaining.indexOf(0x0a)
        const frameLen = nlIdx >= 0 ? totalBytes + nlIdx : totalBytes + remaining.length
        if (frameLen > maxBytes) {
          finish(new Error('playwright daemon response too large'))
          return
        }
        if (nlIdx < 0) {
          chunks.push(remaining)
          totalBytes += remaining.length
          return
        }
        if (nlIdx > 0) chunks.push(remaining.subarray(0, nlIdx))
        const line = Buffer.concat(chunks, frameLen).toString('utf8')
        chunks.length = 0
        totalBytes = 0
        remaining = remaining.subarray(nlIdx + 1)
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line) as {
            id?: unknown
            error?: unknown
            result?: { text?: unknown; isError?: unknown }
          }
          // Strictly pair on exact reqId; skip unsolicited notifications or mismatched frames
          // and keep scanning any sticky frames in the same buffer.
          if (msg.id !== reqId) {
            continue
          }
          if (msg.error) {
            finish(new Error(typeof msg.error === 'string' ? msg.error : JSON.stringify(msg.error)))
            return
          }
          const text = typeof msg.result?.text === 'string' ? msg.result.text : ''
          const isError = msg.result?.isError === true
          if (isError) {
            finish(new Error(text.slice(0, 400) || 'playwright daemon command failed'))
            return
          }
          finish(null, { text, isError: false })
          return
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)))
          return
        }
      }
    })
  })
}
