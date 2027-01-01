import { afterEach, describe, expect, test, vi } from 'vitest'

vi.mock('../api', () => ({
  callWithRefresh: async (_a: unknown, make: (t: string) => Promise<Response>) => make('t'),
  bearerHeaders: (_t: string, json?: boolean) =>
    json ? { 'content-type': 'application/json' } : {},
  assertAuthResponseCurrent: () => {},
}))

import { StudioApiError, studioApi, studioErrorText, voiceFailureText } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const auth = {} as never

describe('studio GET deadline', () => {
  test.each(['headers', 'body'])('releases a stalled %s after 30s and permits the next read', async (phase) => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn()
      .mockImplementationOnce(() => phase === 'headers'
        ? new Promise(() => {})
        : Promise.resolve(new Response(new ReadableStream())))
      .mockResolvedValueOnce(new Response('{"project":{"id":"p"}}'))
    vi.stubGlobal('fetch', fetchSpy)
    const result = expect(studioApi.project(auth, 'p')).rejects.toMatchObject({ name: 'TimeoutError' })
    const signal = fetchSpy.mock.calls[0]![1].signal as AbortSignal
    await vi.advanceTimersByTimeAsync(29_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(signal.aborted).toBe(true)
    await expect(studioApi.project(auth, 'p')).resolves.toEqual({ project: { id: 'p' } })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('forwards cancellation but imposes no read timeout or replay on a generation POST', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(new Response('{}')), 45_000)))
    vi.stubGlobal('fetch', fetchSpy)
    const ac = new AbortController()
    const read = studioApi.project(auth, 'p', ac.signal)
    ac.abort()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchSpy.mock.calls[0]![1].signal.aborted).toBe(true)
    const write = studioApi.start(auth, 'p')
    await vi.advanceTimersByTimeAsync(45_000)
    await expect(write).resolves.toEqual({})
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(fetchSpy.mock.calls[1]![1].method).toBe('POST')
  })
})

describe('studioApi.uploadAsset (OCV5-593 FE-2c)', () => {
  test('refuses a non-image or an oversize file before any request', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(
      studioApi.uploadAsset(auth, 'p', new File(['x'], 'a.txt', { type: 'text/plain' })),
    ).rejects.toMatchObject({
      code: 'STUDIO_UNSUPPORTED_MEDIA',
    })
    const big = new File([new Uint8Array(1)], 'b.png', { type: 'image/png' })
    Object.defineProperty(big, 'size', { value: 26 * 1024 * 1024 })
    await expect(studioApi.uploadAsset(auth, 'p', big)).rejects.toMatchObject({
      code: 'STUDIO_UPLOAD_TOO_LARGE',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('project MP4 uploads allow a 42 MiB master but not 129 MiB', async () => {
    const fetchSpy = vi.fn(async () => new Response('{"asset":{"id":"film"}}', { status: 201 }))
    vi.stubGlobal('fetch', fetchSpy)
    const upload = (megabytes: number) => {
      const f = new File(['v'], 'film.mp4', { type: 'video/mp4' })
      Object.defineProperty(f, 'size', { value: megabytes * 1024 * 1024 })
      return studioApi.uploadAsset(auth, 'p', f, ['video/mp4'])
    }
    await expect(upload(42)).resolves.toEqual({ id: 'film' })
    await expect(upload(129)).rejects.toMatchObject({ code: 'STUDIO_UPLOAD_TOO_LARGE' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('sends the bytes with their own content type and an encoded file name', async () => {
    const fetchSpy = vi.fn(
      async () => new Response(JSON.stringify({ asset: { id: 'u1' } }), { status: 201 }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    const f = new File([new Uint8Array([1])], '狐狸.png', { type: 'image/png' })
    expect(await studioApi.uploadAsset(auth, 'p', f)).toEqual({ id: 'u1' })
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/studio/projects/p/uploads')
    expect(init.body).toBe(f)
    expect(init.headers).toMatchObject({
      'content-type': 'image/png',
      'x-filename': encodeURIComponent('狐狸.png'),
    })
  })

  test.each([
    ['FLOW_NOT_ENABLED', '未开通'],
    ['FLOW_BRIDGE_OFFLINE', '连接已断开'],
    ['FLOW_INSUFFICIENT_CREDITS', '积分不足'],
    ['FLOW_BUSY', '正忙'],
    ['FLOW_QUOTE_EXCEEDS_CAP', '报价超过单次生成上限'],
  ])('explains %s without exposing a raw error code', (code, message) => {
    expect(studioErrorText(new StudioApiError(503, code, 'raw error'))).toContain(message)
  })

  test('error text by code', () => {
    const raw = new StudioApiError(422, 'STUDIO_UNKNOWN', '文件读取失败：ENOENT /home/worker/private')
    expect(studioErrorText(raw)).toBe('操作未完成，请先检查项目状态。')
    expect(raw.message).toContain('/home/worker/private')
    expect(studioErrorText(new StudioApiError(422, 'STUDIO_UNKNOWN', '先选择一张参考图。'))).toBe('先选择一张参考图。')
    expect(voiceFailureText('VOICE_PROVIDER_UNKNOWN')).toBe('声音生成未完成，请检查声音样本后再试。')
    expect(studioErrorText(new StudioApiError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'x'))).toBe(
      '文件格式不支持（图片用 PNG、JPEG、WebP；声音样本用 MP3、WAV）',
    )
    expect(studioErrorText(new StudioApiError(409, 'STUDIO_NOT_DRAFT', 'x'))).toBe(
      '项目已开拍，需求和画幅不能再改',
    )
    expect(studioErrorText(new Error('net'))).toBe('网络异常，请稍后再试')
  })
})

test('my music forwards a source filter on each result page, not on the combined list', async () => {
  const fetchSpy = vi.fn(async (_url: string) => Response.json({ tracks: [], next: null }))
  vi.stubGlobal('fetch', fetchSpy)
  await studioApi.musicSearch(auth, 'music-mine', { origin: 'user-generated', cursor: 'next page' })
  await studioApi.musicSearch(auth, 'music-mine', {})
  const urls = fetchSpy.mock.calls.map(([url]) => new URL(url, 'https://example.invalid'))
  expect(urls[0]?.searchParams.get('origin')).toBe('user-generated')
  expect(urls[0]?.searchParams.get('cursor')).toBe('next page')
  expect(urls[1]?.searchParams.has('origin')).toBe(false)
})
