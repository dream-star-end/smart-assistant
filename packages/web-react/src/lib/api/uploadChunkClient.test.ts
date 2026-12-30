import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../authSession'
import { AuthEpochStaleError } from './http'
import { uploadChunkedFile } from './uploadChunkClient'

const uploadId = 'a'.repeat(32)
const chunkBytes = 8 * 1024 * 1024
const file = new File(['abc'], 'upload.txt')
const layout = { uploadId, chunkBytes, chunkCount: 1, size: file.size, received: [] as number[] }
const complete = { url: '/api/media/upload.txt' }
const session = () => createMemoryAuthSession(() => {}, 'fixture-upload')
const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(value), { status, headers })

function arrange(...replies: Array<Response | Error>) {
  const send = vi.fn(async (_url: string, _opts: RequestInit) => {
    const next = replies.shift()
    if (!next || next instanceof Error) throw next ?? new Error('unexpected extra request')
    return next
  })
  vi.stubGlobal('fetch', send)
  return () => send.mock.calls.map(([url, opts]) => [opts.method, url].join(' '))
}

const init = 'POST /api/uploads/init'
const status = `GET /api/uploads/${uploadId}`
const put = `PUT /api/uploads/${uploadId}/chunks/0`
const done = `POST /api/uploads/${uploadId}/complete`

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-01T12:00:00Z'))
  vi.stubGlobal('XMLHttpRequest', undefined)
  vi.stubGlobal('sessionStorage', {
    getItem: vi.fn().mockReturnValue(null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('after a lost acknowledgement, checks the committed parts instead of sending another PUT', async () => {
  const calls = arrange(json(layout), new TypeError('Failed to fetch'), json({ ...layout, received: [0] }), json(complete))
  const pending = uploadChunkedFile(session(), file)
  await vi.advanceTimersByTimeAsync(499)
  expect(calls()).toEqual([init, put])
  await vi.advanceTimersByTimeAsync(251)
  await expect(pending).resolves.toEqual(complete)
  expect(calls()).toEqual([init, put, status, done])
})

test.each([429, 502, 503, 504])('HTTP %i respects Retry-After, rechecks status and only sends a missing part', async (code) => {
  const retry = code === 429 ? new Date(Date.now() + 3000).toUTCString() : '3'
  const calls = arrange(
    json(layout), json({}, code, { 'Retry-After': retry }), json(layout), new Response(null, { status: 204 }), json(complete),
  )
  const pending = uploadChunkedFile(session(), file)
  await vi.advanceTimersByTimeAsync(2999)
  expect(calls()).toEqual([init, put])
  await vi.advanceTimersByTimeAsync(251)
  await expect(pending).resolves.toEqual(complete)
  expect(calls()).toEqual([init, put, status, put, done])
})

test('status and PUT retries share a bound; a failed status never authorizes another PUT', async () => {
  const calls = arrange(json(layout), json({}, 502), json({}, 503), json({}, 504))
  const result = expect(uploadChunkedFile(session(), file, { maxRetries: 2 })).rejects.toMatchObject({ status: 504 })
  await vi.advanceTimersByTimeAsync(5000)
  await result
  expect(calls()).toEqual([init, put, status, status])
})

test('does not shorten a server wait longer than the allowance, or retry a persistent 4xx', async () => {
  for (const code of [429, 413]) {
    const calls = arrange(json(layout), json({}, code, code === 429 ? { 'Retry-After': '90' } : {}))
    await expect(uploadChunkedFile(session(), file)).rejects.toMatchObject({ status: code })
    expect(calls()).toEqual([init, put])
  }
})

test.each(['init', 'complete'])('does not replay an ambiguous %s POST even on 503', async (stage) => {
  const replies = stage === 'init' ? [] : [json(layout), json({})]
  const calls = arrange(...replies, json({}, 503, { 'Retry-After': '2' }))
  await expect(uploadChunkedFile(session(), file)).rejects.toMatchObject({ status: 503 })
  expect(calls()).toEqual(stage === 'init' ? [init] : [init, put, done])
})

test('an explicit pre-allocation refusal preserves cold-container recovery', async () => {
  const calls = arrange(
    json({ code: 'upload_not_started', error: 'not ready' }, 503, { 'Retry-After': '2' }),
    json(layout), json({}), json(complete),
  )
  const pending = uploadChunkedFile(session(), file)
  await vi.advanceTimersByTimeAsync(1999)
  expect(calls()).toEqual([init])
  await vi.advanceTimersByTimeAsync(251)
  await expect(pending).resolves.toEqual(complete)
  expect(calls()).toEqual([init, init, put, done])
})

test('resume GET retries a disconnect and skips received chunks', async () => {
  vi.mocked(sessionStorage.getItem).mockReturnValue(uploadId)
  const calls = arrange(new TypeError('offline'), json({ ...layout, received: [0] }), json(complete))
  const pending = uploadChunkedFile(session(), file)
  await vi.advanceTimersByTimeAsync(1000)
  await expect(pending).resolves.toEqual(complete)
  expect(calls()).toEqual([status, status, done])
  expect(sessionStorage.removeItem).toHaveBeenCalledOnce()
})

test('a stale identity during retry cannot start even a status GET with the new credentials', async () => {
  const auth = session()
  const calls = arrange(json(layout), json({}, 502))
  const result = expect(uploadChunkedFile(auth, file)).rejects.toBeInstanceOf(AuthEpochStaleError)
  await vi.advanceTimersByTimeAsync(200)
  auth.beginIdentity()
  await vi.advanceTimersByTimeAsync(1000)
  await result
  expect(calls()).toEqual([init, put])
})

test('a session switch while reading the init response cannot persist or continue that upload', async () => {
  const auth = session()
  const response = json(layout)
  vi.spyOn(response, 'json').mockImplementation(async () => {
    auth.beginIdentity()
    return layout
  })
  const calls = arrange(response)
  await expect(uploadChunkedFile(auth, file)).rejects.toBeInstanceOf(AuthEpochStaleError)
  expect(sessionStorage.setItem).not.toHaveBeenCalled()
  expect(calls()).toEqual([init])
})

test('does not trust another upload’s receipt as permission to complete', async () => {
  const calls = arrange(json(layout), json({}, 504), json({ ...layout, uploadId: 'f'.repeat(32), received: [0] }))
  const result = expect(uploadChunkedFile(session(), file)).rejects.toThrow('upload session changed')
  await vi.advanceTimersByTimeAsync(1000)
  await result
  expect(calls()).toEqual([init, put, status])
})

test('aborting during backoff stops the probe', async () => {
  const controller = new AbortController()
  const calls = arrange(json(layout), json({}, 503))
  const result = expect(uploadChunkedFile(session(), file, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(200)
  controller.abort()
  await result
  expect(calls()).toEqual([init, put])
})

test('a permanent chunk failure cancels its sibling and never starts a third PUT or complete', async () => {
  const large = new File([new Uint8Array(chunkBytes * 2 + 1)], 'two-lanes.bin')
  const abort = vi.fn()
  const send = vi.fn(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/init')) return json({ ...layout, size: large.size, chunkCount: 3 })
    if (url.endsWith('/0')) return json({}, 403)
    if (url.endsWith('/1')) return new Promise<Response>((_, reject) => {
      opts.signal?.addEventListener('abort', () => {
        abort()
        reject(new DOMException('aborted', 'AbortError'))
      })
    })
    throw new Error('unexpected extra request')
  })
  vi.stubGlobal('fetch', send)
  await expect(uploadChunkedFile(session(), large)).rejects.toMatchObject({ status: 403 })
  expect(send).toHaveBeenCalledTimes(3)
  expect(abort).toHaveBeenCalledOnce()
})
