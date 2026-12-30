import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { fetchImageProgressiveStream } from '../chat/fetchImageProgressive'
import { projectsLazyImpl } from './projectsLazyImpl'
import { fetchMediaResponse, fetchSignedResource } from './resourceFetch'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-28T00:00:00Z'))
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const busy = (status: number, retryAfter: string) =>
  new Response(null, { status, headers: { 'Retry-After': retryAfter } })

test('progressive image honors Retry-After + jitter, re-signs once and keeps width and signal', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(busy(429, '2'))
    .mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response('image'))
  vi.stubGlobal('fetch', send)
  const signal = new AbortController().signal
  const renew = vi.fn().mockResolvedValue('/api/media-signed?t=fresh')
  const pending = fetchImageProgressiveStream({ url: '/api/media-signed?t=old', width: 640, resolveSrc: renew, signal })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(125)
  expect((await pending).size).toBe(5)
  expect(send).toHaveBeenCalledTimes(3)
  expect(renew).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith('/api/media-signed?t=fresh&w=640', { credentials: 'include', signal })
})

test('download and renewed URL share three retries even when the URL expires between attempts', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(busy(503, '1'))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockImplementation(() => Promise.resolve(busy(429, '1')))
  vi.stubGlobal('fetch', send)
  const sign = vi.fn().mockResolvedValueOnce('/old').mockResolvedValueOnce('/new')
  const pending = fetchSignedResource(sign)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await pending).toMatchObject({ response: { status: 429 }, url: '/new', resigned: true })
  expect(send).toHaveBeenCalledTimes(5) // 1 initial + 1 renewal + 3 retries
  expect(sign).toHaveBeenCalledTimes(2)
})

test('blob download honors HTTP-date; an oversized delay is not shortened into an early retry', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(busy(429, new Date(Date.now() + 4_000).toUTCString()))
    .mockResolvedValueOnce(new Response('bytes'))
    .mockResolvedValueOnce(busy(503, '16'))
  vi.stubGlobal('fetch', send)
  const pending = projectsLazyImpl.fetchSignedMedia('/signed')
  await vi.advanceTimersByTimeAsync(4_000)
  expect(send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(125)
  expect((await pending).size).toBe(5)
  expect((await fetchMediaResponse('/long-delay')).response.status).toBe(503)
  expect(send).toHaveBeenCalledTimes(3)
})

test('abort interrupts retry sleep; POST and maxRetries=0 do not retry', async () => {
  const send = vi.fn().mockImplementation(() => Promise.resolve(busy(429, '2')))
  vi.stubGlobal('fetch', send)
  const controller = new AbortController()
  const pending = fetchSignedResource(async () => '/signed', { signal: controller.signal })
  await vi.advanceTimersByTimeAsync(50)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(send).toHaveBeenCalledTimes(1)
  expect((await fetchMediaResponse('/no', undefined, { maxRetries: 0 })).response.status).toBe(429)
  expect((await fetchMediaResponse('/no', { method: 'POST' })).response.status).toBe(429)
  expect(send).toHaveBeenCalledTimes(3)
})
