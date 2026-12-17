import { type IncomingMessage, type ServerResponse } from 'node:http'

function writeProxyResponseHeaders(
  res: ServerResponse,
  upRes: IncomingMessage,
  noIndex?: boolean,
): number {
  const status = upRes.statusCode ?? 502
  const ct = String(upRes.headers['content-type'] ?? 'application/json; charset=utf-8')
  const isSse = ct.toLowerCase().includes('text/event-stream')
  res.statusCode = status
  res.setHeader('Content-Type', ct)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (isSse) {
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders?.()
  } else {
    res.setHeader('Cache-Control', 'no-store')
  }
  return status
}

export function pipeProxyUpstreamResponse(
  upRes: IncomingMessage,
  res: ServerResponse,
  noIndex: boolean | undefined,
  finish: (status: number) => void,
  onActivity?: () => void,
): void {
  const status = writeProxyResponseHeaders(res, upRes, noIndex)
  if (res.writableEnded || res.destroyed) {
    upRes.destroy()
    finish(499)
    return
  }

  let waitingDrain = false
  const onDrain = () => {
    waitingDrain = false
    if (!upRes.destroyed) upRes.resume()
  }
  const cleanup = () => {
    res.removeListener('drain', onDrain)
    res.removeListener('close', onDownstreamClose)
    res.removeListener('error', onDownstreamClose)
  }
  const onDownstreamClose = () => {
    cleanup()
    if (!res.writableEnded) {
      upRes.destroy()
      finish(499)
    }
  }
  res.once('close', onDownstreamClose)
  res.once('error', onDownstreamClose)

  upRes.on('data', (chunk: Buffer) => {
    onActivity?.()
    if (res.writableEnded || res.destroyed) {
      upRes.destroy()
      return
    }
    if (!res.write(chunk) && !waitingDrain && !res.writableEnded && !res.destroyed) {
      waitingDrain = true
      upRes.pause()
      res.once('drain', onDrain)
    }
  })
  upRes.once('end', () => {
    cleanup()
    if (!res.writableEnded && !res.destroyed) res.end()
    finish(status)
  })
  upRes.once('error', () => {
    cleanup()
    if (!res.writableEnded && !res.destroyed) res.destroy()
    finish(502)
  })
}

export function handleProxyUpstreamError(res: ServerResponse, err: Error): void {
  if (!res.headersSent && !res.writableEnded) {
    res.statusCode = 502
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(
      JSON.stringify({
        error: { code: 'EDGE_UNAVAILABLE', message: `AI 代理请求失败: ${err.message}` },
      }),
    )
  } else if (!res.writableEnded) {
    res.end()
  }
}

export const DEFAULT_STREAMING_PROXY_MAX_WALL_MS = 270_000

export function createStreamingProxyTimers(
  idleTimeoutMs: number,
  maxWallMs: number,
  onTimeout: (reason: string) => void,
): { resetIdle: () => void; clearAll: () => void } {
  let cleared = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const wallTimer = setTimeout(() => onTimeout('upstream AI max duration exceeded'), maxWallMs)
  wallTimer.unref()
  const resetIdle = () => {
    if (cleared) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => onTimeout('upstream AI timeout'), idleTimeoutMs)
    idleTimer.unref()
  }
  const clearAll = () => {
    cleared = true
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    clearTimeout(wallTimer)
  }
  resetIdle()
  return { resetIdle, clearAll }
}
