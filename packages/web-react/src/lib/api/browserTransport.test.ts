import { afterEach, expect, test, vi } from 'vitest'
import { fetchWithExecutionGuard } from './browserTransport'
import { fetchResource, fetchSignedResource } from './resourceFetch'

afterEach(() => vi.unstubAllGlobals())

test('stale and cancelled guards stop the request before transport', () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const rejected = new Error('stale')
  expect(() =>
    fetchWithExecutionGuard(
      '/x',
      {},
      {
        assertCurrent: () => {
          throw rejected
        },
      },
    ),
  ).toThrow(rejected)
  const ctrl = new AbortController()
  ctrl.abort()
  expect(() =>
    fetchWithExecutionGuard('/x', {}, { signal: ctrl.signal, assertCurrent() {} }),
  ).toThrowError(/aborted/)
  expect(send).not.toHaveBeenCalled()
})

test('the execution signal wins without mutating request options or attaching credentials to public assets', async () => {
  const send = vi.fn().mockResolvedValue({ status: 200 })
  vi.stubGlobal('fetch', send)
  const asserted = vi.fn()
  const guard = new AbortController()
  const original = new AbortController()
  const init = Object.freeze({ method: 'POST', body: 'abc', signal: original.signal })
  await fetchWithExecutionGuard('/x', init, { assertCurrent: asserted, signal: guard.signal })
  expect(asserted).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith('/x', { ...init, signal: guard.signal })
  expect(send.mock.calls[0]?.[1].signal).toBe(guard.signal)
  expect(init.signal).toBe(original.signal)
  const other = vi.fn().mockResolvedValue({ status: 200 })
  vi.stubGlobal('fetch', other)
  await fetchResource('https://example.test/public')
  expect(other.mock.calls).toEqual([['https://example.test/public']])
  await fetchWithExecutionGuard('/x', init)
  expect(other.mock.calls[1]?.[1]).toBe(init)
})

test('an expired resource renews the URL once; no retry of unrelated network failures', async () => {
  const send = vi.fn().mockResolvedValueOnce({ status: 403 }).mockResolvedValueOnce({ status: 410 })
  vi.stubGlobal('fetch', send)
  const sign = vi.fn().mockResolvedValueOnce('/old').mockResolvedValueOnce('/new')
  expect(await fetchSignedResource(sign)).toMatchObject({
    resigned: true,
    url: '/new',
    response: { status: 410 },
  })
  expect(sign).toHaveBeenLastCalledWith({ forceResign: true })
  expect(send.mock.calls).toEqual([['/old'], ['/new']])
  send.mockRejectedValueOnce(new Error('offline'))
  await expect(fetchSignedResource(async () => '/third')).rejects.toThrow('offline')
  expect(send).toHaveBeenCalledTimes(3)
})
