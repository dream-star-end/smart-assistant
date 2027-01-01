import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../lib/authSession'
import { __resetStudioProbeCache, probeStudio, useStudioAvailability } from './useStudioProviders'

const before = { kinds: [] }
const restored = { kinds: [], creative: { sound: { voice: true } } }

function deferred() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const auth = createMemoryAuthSession(vi.fn(), 'first')
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
  return { auth, request, clock }
}

afterEach(() => {
  cleanup()
  __resetStudioProbeCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('OCV5-1615: preflight without Sound paints immediately and revalidates on stale entry', async () => {
  const { auth, request, clock } = setup()
  const next = deferred()
  request.mockResolvedValueOnce(Response.json(before)).mockReturnValueOnce(next.promise)
  await probeStudio(auth)
  clock.mockReturnValue(20_001)
  const frames: string[] = []
  const { result } = renderHook(() => {
    const status = useStudioAvailability(auth)
    frames.push(status.state)
    return status
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(result.current).toEqual({ state: 'available', providers: before })
  await act(async () => { next.resolve(Response.json(restored)) })
  expect(result.current).toEqual({ state: 'available', providers: restored })
  expect(new Set(frames)).toEqual(new Set(['available']))
  expect(await probeStudio(auth)).toEqual(restored)
  expect(request).toHaveBeenCalledTimes(2)
})

test('freshness starts at successful response, not at request; foreground still forces a refresh', async () => {
  const { auth, request, clock } = setup()
  const slow = deferred()
  request.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(Response.json(restored))
  const pending = probeStudio(auth)
  clock.mockReturnValue(30_000)
  slow.resolve(Response.json(before))
  await pending
  clock.mockReturnValue(49_999)
  const { result } = renderHook(() => useStudioAvailability(auth))
  expect(result.current).toEqual({ state: 'available', providers: before })
  expect(request).toHaveBeenCalledTimes(1)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(request).toHaveBeenCalledTimes(1)
  visibility.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(request).toHaveBeenCalledTimes(2)
  expect(result.current).toEqual({ state: 'available', providers: restored })
})

test('two mounts, foreground and explicit recheck share one in-flight refresh', async () => {
  const { auth, request, clock } = setup()
  const next = deferred()
  request.mockResolvedValueOnce(Response.json(before)).mockReturnValue(next.promise)
  await probeStudio(auth)
  clock.mockReturnValue(20_000)
  const first = renderHook(() => useStudioAvailability(auth))
  const second = renderHook(() => useStudioAvailability(auth))
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  const manual = probeStudio(auth, true)
  expect(request).toHaveBeenCalledTimes(2)
  expect(second.result.current).toEqual({ state: 'available', providers: before })
  await act(async () => {
    next.resolve(Response.json(restored))
    await manual
  })
  for (const hook of [first, second]) {
    expect(hook.result.current).toEqual({ state: 'available', providers: restored })
  }
})

test('failed or malformed refresh keeps the mounted draft and last successful cache, then retries', async () => {
  const { auth, request, clock } = setup()
  const next = deferred()
  request.mockResolvedValueOnce(Response.json(before))
    .mockReturnValueOnce(next.promise)
    .mockResolvedValueOnce(Response.json({ kinds: null }))
    .mockResolvedValueOnce(Response.json(restored))
  await probeStudio(auth)
  clock.mockReturnValue(30_000)
  function Editor() {
    const status = useStudioAvailability(auth)
    return status.state === 'available' ? <input aria-label="draft" /> : null
  }
  const editor = render(<Editor />)
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'unfinished' } })
  await act(async () => { next.resolve(new Response(null, { status: 503 })) })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(screen.getByRole('textbox')).toBe(input)
  expect(input).toHaveValue('unfinished')
  expect(await probeStudio(auth)).toEqual(before)
  editor.unmount()
  const { result } = renderHook(() => useStudioAvailability(auth))
  expect(result.current).toEqual({ state: 'available', providers: before })
  await act(async () => {})
  expect(result.current).toEqual({ state: 'available', providers: restored })
  expect(request).toHaveBeenCalledTimes(4)
})

test('account change drops the old frame and fences a late refresh', async () => {
  const { auth, request, clock } = setup()
  const old = deferred()
  const current = deferred()
  request.mockResolvedValueOnce(Response.json(before))
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  await probeStudio(auth)
  clock.mockReturnValue(25_000)
  const frames: string[] = []
  const { result, rerender } = renderHook(() => {
    const status = useStudioAvailability(auth)
    frames.push(status.state)
    return status
  })
  expect(request).toHaveBeenCalledTimes(2)
  auth.commitToken(auth.beginIdentity(), 'second')
  frames.length = 0
  rerender()
  expect(frames[0]).toBe('checking')
  await act(async () => { current.resolve(Response.json(before)) })
  await act(async () => { old.resolve(Response.json(restored)) })
  expect(result.current).toEqual({ state: 'available', providers: before })
  expect(await probeStudio(auth)).toEqual(before)
  expect(request).toHaveBeenCalledTimes(3)
})

test('a cold miss remains unavailable; resetting during a probe discards its late write', async () => {
  const { auth, request } = setup()
  const old = deferred()
  request.mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockReturnValueOnce(old.promise).mockResolvedValueOnce(Response.json(restored))
  const { result, unmount } = renderHook(() => useStudioAvailability(auth))
  expect(result.current.state).toBe('checking')
  await act(async () => {})
  expect(result.current.state).toBe('unavailable')
  unmount()
  const pending = probeStudio(auth)
  __resetStudioProbeCache()
  expect(await probeStudio(auth)).toEqual(restored)
  old.resolve(Response.json(before))
  await pending
  expect(await probeStudio(auth)).toEqual(restored)
  expect(request).toHaveBeenCalledTimes(3)
})
