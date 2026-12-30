import type { ServerResponse } from 'node:http'
import { createLimitRegistry } from '@openclaude/kernel'

// Selfhost only. One queue owns both transfer and decode capacity. Acquiring a
// second semaphore while holding a transfer would starve interactive downloads.
const limits = createLimitRegistry()
function budget(name: string, value: number, unit: string, rationale: string) {
  const id = `commercial.selfhost_download.${name}`
  limits.register({
    id, value, unit, rationale, domain: 'commercial.selfhost_download',
    tier: 'L2_budget', owner: 'commercial-http', onHit: 'backpressure',
  })
  return limits.resolve(id)
}
const transfers = budget('transfers', 16, 'requests', 'Concurrent streams per user on personal installations')
const waiters = budget('waiters', 32, 'requests', 'Bound queued user requests retained by the file proxy')
const waitMs = budget('wait_ms', 2_500, 'ms', 'Short download burst smoothing before a retryable response')
const thumbnails = budget('thumbnails', 4, 'jobs', 'Bound simultaneous source buffering and image decoding per process')

type Priority = 'download' | 'prefetch' | 'thumbnail'
type Release = () => void
interface Waiter {
  uid: string
  priority: Priority
  ready(): void
}

export function rejectDownloadsBusy(res: ServerResponse, requestId: string): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Retry-After': '2',
  })
  res.end(JSON.stringify({
    error: { code: 'TOO_MANY_DOWNLOADS', message: 'concurrent downloads per user limit reached', request_id: requestId },
  }))
}

const running = new Map<string, number>()
const pending = new Set<Waiter>()
let decoding = 0

function available(uid: string, priority: Priority): boolean {
  return (running.get(uid) ?? 0) < transfers && (priority !== 'thumbnail' || decoding < thumbnails)
}

function reserve(uid: string, priority: Priority): Release {
  running.set(uid, (running.get(uid) ?? 0) + 1)
  if (priority === 'thumbnail') decoding++
  let active = true
  return () => {
    if (!active) return
    active = false
    const count = (running.get(uid) ?? 1) - 1
    if (count === 0) running.delete(uid)
    else running.set(uid, count)
    if (priority === 'thumbnail') decoding--
    // Set order is FIFO within priority. A completed thumbnail can free a
    // transfer for one user and a decoder for a different user.
    for (const lane of ['download', 'prefetch', 'thumbnail']) {
      for (const next of pending) {
        if (next.priority === lane && available(next.uid, next.priority)) next.ready()
      }
    }
  }
}

/** Do not await on the fast path: the proxy installs its close handler synchronously. */
export function acquireDownload(
  uid: string, priority: Priority, res: ServerResponse, requestId: string,
): Release | null | Promise<Release | null> {
  if (res.destroyed || res.writableEnded) return null
  if (available(uid, priority)) return reserve(uid, priority)
  let waiting = 0
  for (const other of pending) if (other.uid === uid) waiting++
  if (waiting >= waiters) {
    rejectDownloadsBusy(res, requestId)
    return null
  }
  return new Promise((resolve) => {
    const deadline = Date.now() + waitMs
    const entry = { uid, priority, ready: () => settle('ready') }
    const close = () => settle('closed')
    const timer = setTimeout(() => settle('timeout'), waitMs)
    function settle(reason: 'ready' | 'closed' | 'timeout') {
      if (!pending.delete(entry)) return
      clearTimeout(timer)
      res.removeListener('close', close)
      if (reason === 'closed' || res.destroyed || res.writableEnded) return resolve(null)
      if (reason === 'timeout' || Date.now() >= deadline) {
        rejectDownloadsBusy(res, requestId)
        return resolve(null)
      }
      resolve(reserve(uid, priority))
    }
    pending.add(entry)
    res.once('close', close)
  })
}

// Only a synthetic sink capturing an already admitted thumbnail may borrow
// its slot. Never infer admission from a URL, request header, or cache key.
const captures = new WeakMap<ServerResponse, string>()

export function isAdmittedCapture(sink: ServerResponse, uid: string): boolean {
  return captures.get(sink) === uid
}

export async function withThumbnailCapacity<T>(
  selfhost: boolean | undefined, uid: string, res: ServerResponse, requestId: string,
  run: (markSink: (sink: ServerResponse) => void) => Promise<T>,
): Promise<T | undefined> {
  if (!selfhost) return run(() => {})
  const release = await acquireDownload(uid, 'thumbnail', res, requestId)
  if (!release) return undefined
  let captured: ServerResponse | undefined
  try {
    if (res.destroyed || res.writableEnded) return undefined
    return await run(sink => {
      captured = sink
      captures.set(sink, uid)
    })
  } finally {
    if (captured) captures.delete(captured)
    release()
  }
}
