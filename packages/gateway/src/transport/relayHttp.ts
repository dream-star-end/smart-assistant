import { createServer, request, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http'

/** The only two transports supported by the binding, control and SSE protocols.
 * No network fallback, redirects or shared sockets across authority domains. */
export function requestRelay(options: RequestOptions, receive: (res: IncomingMessage) => void) {
  if (options.agent !== false || (!options.socketPath && options.hostname !== '127.0.0.1')) {
    throw new Error('REMOTE_RELAY_URL_INVALID')
  }
  return request(options, receive)
}

/** Local control writes are one-shot, with no TCP agent pooling or retries.
 * Keep the original header capitalization on both socket protocols. */
export function postControlFrame(
  input: {
    socketPath: string
    path: '/admit' | '/renew' | '/interrupt' | '/stop' | '/tool/register' | '/tool/stopped'
    payload: string
  } | {
    socketPath: string
    path: '/roundtrip'
    payload: Buffer
    signal: AbortSignal
  },
  receive: (response: IncomingMessage) => void,
) {
  const { socketPath, path } = input
  if (input.path === '/roundtrip') {
    return request({
      socketPath, agent: false, method: 'POST', path,
      headers: { 'Content-Type': 'application/json', 'Content-Length': input.payload.length },
      signal: input.signal,
    }, receive)
  }
  return request({
    socketPath, agent: false, path, method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(input.payload) },
  }, receive)
}

/** The lane owns fencing and classification. Never send a second response
 * after a stream has started, including when fencing closed the connection. */
export function createControlServer(
  serve: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  fence: (error: unknown) => string,
  rejection: (error: unknown, code: string) => object,
) {
  return createServer((req, res) => {
    void serve(req, res).catch((err) => {
      const code = fence(err)
      if (!res.headersSent) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, ...rejection(err, code) }))
      } else {
        res.destroy()
      }
    })
  })
}

export function createTranscriptReader(read: (response: ServerResponse) => Promise<void>) {
  return createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/restore') { res.writeHead(404).end(); return }
    await read(res)
  })
}

/** Only complete POST frames reach the verification worker. The worker
 * owns queue admission, the reply map and assignment of request ids. */
export function createVerificationListener(
  admit: (method: string | undefined) => void,
  maxBytes: number,
  forward: (path: string, body: string) => Promise<{ status: number; body: string }>,
) {
  return createServer(async (req, res) => {
    try {
      admit(req.method)
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.length
        if (bytes > maxBytes) throw new Error('VERIFICATION_HTTP_BODY_TOO_LARGE')
        chunks.push(buf)
      }
      const reply = await forward(req.url ?? '/', Buffer.concat(chunks).toString('utf8'))
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(reply.body)
    } catch {
      if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' })
      res.end('{}')
    }
  })
}
