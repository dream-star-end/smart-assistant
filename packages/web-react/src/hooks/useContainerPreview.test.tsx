import { encodeContainerPreviewFrame } from '@openclaude/protocol/containerPreview'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createMemoryAuthSession } from '../lib/authSession'
import { useContainerPreview } from './useContainerPreview'

const apiMock = vi.hoisted(() => ({
  createContainerPreviewTicket: vi.fn(),
  heartbeatContainerPreview: vi.fn(),
  revokeContainerPreview: vi.fn(),
}))

vi.mock('../lib/api', () => ({
  api: apiMock,
  apiErrorMessage: (error: unknown, fallback = 'failed') =>
    error instanceof Error ? error.message : fallback,
}))

const viewport = {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  isMobile: false,
} as const
const auth = createMemoryAuthSession(() => {}, 'token')
const sessionId = 'a'.repeat(32)
const directUrl =
  'https://alpha-preview.trycloudflare.com/__oc_preview_bootstrap?ticket=abcdefghijklmnopqrstuvwxABCDEFGH'

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly instances: FakeWebSocket[] = []

  readonly url: string
  readonly protocols: string[]
  protocol = 'preview-v1'
  readyState = FakeWebSocket.CONNECTING
  binaryType = 'blob'
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  readonly send = vi.fn()

  constructor(url: string | URL, protocols?: string | string[]) {
    this.url = String(url)
    this.protocols = typeof protocols === 'string' ? [protocols] : (protocols ?? [])
    FakeWebSocket.instances.push(this)
  }

  close(code = 1000, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason } as CloseEvent)
  }
}

beforeEach(() => {
  FakeWebSocket.instances.length = 0
  vi.stubGlobal('WebSocket', FakeWebSocket)
  apiMock.createContainerPreviewTicket.mockReset()
  apiMock.heartbeatContainerPreview.mockReset().mockResolvedValue(undefined)
  apiMock.revokeContainerPreview.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useContainerPreview native transport', () => {
  const url = 'http://127.0.0.1:3000/'
  const original = { ticket: 'first', url, viewport, protocol: 'preview-v1' }
  const fresh = { ...original, ticket: 'second', resumeOnly: true }
  const ready = JSON.stringify({ type: 'preview.ready', protocolVersion: 1, url, title: 'page', viewport })
  const restart = 'selfhost_preview_restart'
  const begin = async () => {
    apiMock.createContainerPreviewTicket.mockResolvedValueOnce(original)
    const iframeRef = { current: null }
    const onFrame = vi.fn()
    const hook = renderHook(() => useContainerPreview({
      auth, url, viewport, enabled: true, reconnectKey: 0, iframeRef, onFrame,
    }))
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const first = FakeWebSocket.instances[0]!
    act(() => {
      first.readyState = FakeWebSocket.OPEN
      first.onopen?.()
      first.onmessage?.({ data: ready } as MessageEvent)
    })
    return { ...hook, first, onFrame }
  }
  test('on a confirmed restart only, mint a non-replacing ticket and reset frame cursor without replaying input', async () => {
    const { result, first, onFrame } = await begin()
    const packet = (sequence: number) => ({
      data: encodeContainerPreviewFrame({
        pageRevision: 1, frameSequence: sequence, highQuality: true, pixelWidth: 1, pixelHeight: 1,
      }, new Uint8Array([1])).buffer,
    }) as MessageEvent
    act(() => {
      first.onmessage?.(packet(90))
      expect(result.current.send({ type: 'preview.text', text: 'once' })).toBe(true)
    })
    apiMock.createContainerPreviewTicket.mockResolvedValueOnce(fresh)
    act(() => first.close(1012, restart))
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2))
    expect(apiMock.createContainerPreviewTicket).toHaveBeenLastCalledWith(auth, url, viewport, {
      direct: false, resumeOnly: true,
    })
    expect(onFrame.mock.calls[0]![0].isCurrent()).toBe(false)
    const second = FakeWebSocket.instances[1]!
    expect(second.protocols).toEqual(['preview-v1', 'second'])
    act(() => {
      first.onmessage?.(packet(95))
      first.onerror?.()
      first.close(1012, restart)
      second.readyState = FakeWebSocket.OPEN
      second.onopen?.()
      second.onmessage?.({ data: ready } as MessageEvent)
      second.onmessage?.(packet(1))
      second.onmessage?.(packet(1))
    })
    expect(result.current.phase).toBe('ready')
    expect(result.current.error).toBeNull()
    expect(onFrame).toHaveBeenCalledTimes(2)
    expect(onFrame.mock.calls[1]![0].header.frameSequence).toBe(1)
    expect(first.send).toHaveBeenCalledTimes(1)
    expect(second.send).not.toHaveBeenCalled()
    expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
  })

  test.each([[1000, 'preview replaced'], [1001, 'server restart'], [1008, restart], [1012, 'other']] as const)(
    'does not recover an unconfirmed close %s', async (code, reason) => {
      const { first, result } = await begin()
      act(() => first.close(code, reason))
      expect(result.current.phase).toBe('closed')
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(1)
    },
  )

  test('A7: 已建连后非主动 1006 断连按 1s / 2.5s 指数退避最多重连 2 次，耗尽后落入 closed', async () => {
    const { first, result } = await begin()
    vi.useFakeTimers()
    try {
      apiMock.createContainerPreviewTicket
        .mockResolvedValueOnce({ ...original, ticket: 'retry-1' })
        .mockResolvedValueOnce({ ...original, ticket: 'retry-2' })

      // 首次 1006 断连：立即进入 connecting，1000ms 后发起第 1 次重连
      act(() => {
        first.onerror?.()
        first.close(1006, '')
      })
      expect(result.current.phase).toBe('connecting')
      expect(result.current.error).toBeNull()
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(999)
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
      expect(FakeWebSocket.instances).toHaveLength(2)

      // 第 1 次重连再次 1006：2500ms 后发起第 2 次重连
      act(() => FakeWebSocket.instances[1]!.close(1006, ''))
      expect(result.current.phase).toBe('connecting')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2499)
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(3)
      expect(FakeWebSocket.instances).toHaveLength(3)

      // 第 2 次重连再失败：2 次配额耗尽，落入 closed
      act(() => FakeWebSocket.instances[2]!.close(1006, ''))
      expect(result.current.phase).toBe('closed')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(3)

      // 若后续网络恢复 online，瞬断耗尽态可自动唤醒重连
      apiMock.createContainerPreviewTicket.mockResolvedValueOnce({ ...original, ticket: 'online-retry' })
      await act(async () => {
        window.dispatchEvent(new Event('online'))
        await Promise.resolve()
      })
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(4)
      expect(FakeWebSocket.instances).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  test('A7: 离线 1006 暂停等待 online 立即恢复；未建连或主动关闭的 1006 不自动重连', async () => {
    const onLineDescriptor = Object.getOwnPropertyDescriptor(navigator, 'onLine')
    const setOnLine = (online: boolean) => {
      Object.defineProperty(navigator, 'onLine', { value: online, configurable: true })
    }
    try {
      setOnLine(true)
      const { first, result, unmount } = await begin()

      // 离线 1006：不耗配额、等待 online 立即重连
      setOnLine(false)
      act(() => first.close(1006, ''))
      expect(result.current.phase).toBe('connecting')
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(1)

      apiMock.createContainerPreviewTicket.mockResolvedValueOnce({ ...original, ticket: 'after-online' })
      setOnLine(true)
      act(() => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2))
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)

      // 主动 preview.close 后 1006 不自动重连
      const second = FakeWebSocket.instances[1]!
      act(() => {
        second.readyState = FakeWebSocket.OPEN
        second.onopen?.()
        second.onmessage?.({ data: ready } as MessageEvent)
        result.current.send({ type: 'preview.close' })
        second.close(1006, '')
      })
      expect(result.current.phase).toBe('closed')
      expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
      unmount()
    } finally {
      if (onLineDescriptor) {
        Object.defineProperty(navigator, 'onLine', onLineDescriptor)
      } else {
        Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
      }
    }
  })

  test('never redials after closure while the replacement ticket is in flight', async () => {
    const { first, unmount } = await begin()
    let resolve!: (ticket: typeof fresh) => void
    apiMock.createContainerPreviewTicket.mockReturnValueOnce(new Promise(r => { resolve = r }))
    act(() => first.close(1012, restart))
    expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
    unmount()
    await act(async () => { resolve(fresh) })
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  test('an old master not acknowledging resume-only cannot displace a newer preview', async () => {
    const { first, result } = await begin()
    apiMock.createContainerPreviewTicket.mockResolvedValueOnce({ ...original, ticket: 'ordinary' })
    act(() => first.close(1012, restart))
    await waitFor(() => expect(result.current.phase).toBe('closed'))
    expect(result.current.error).toBeTruthy()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  test('a rejected re-authentication never retries or reuses the original ticket', async () => {
    const { first, result } = await begin()
    apiMock.createContainerPreviewTicket.mockRejectedValueOnce(new Error('denied'))
    act(() => first.close(1012, restart))
    await waitFor(() => expect(result.current.phase).toBe('closed'))
    expect(result.current.error?.message).toBe('denied')
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
  })

  test('user close racing a restart takes precedence', async () => {
    const { first, result } = await begin()
    act(() => {
      result.current.send({ type: 'preview.close' })
      first.close(1012, restart)
    })
    expect(result.current.phase).toBe('closed')
    expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(1)
  })

  test('a second restart before ready ends recovery', async () => {
    const { first, result } = await begin()
    apiMock.createContainerPreviewTicket.mockResolvedValueOnce(fresh)
    act(() => first.close(1012, restart))
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2))
    act(() => FakeWebSocket.instances[1]!.close(1012, restart))
    expect(result.current.phase).toBe('closed')
    expect(apiMock.createContainerPreviewTicket).toHaveBeenCalledTimes(2)
  })

  test('accepts only the isolated frame bridge and mints a fresh legacy ticket on fallback', async () => {
    apiMock.createContainerPreviewTicket
      .mockResolvedValueOnce({
        ticket: 'initial-legacy-ticket',
        expiresAt: Date.now() + 30_000,
        url: 'http://127.0.0.1:3000/',
        viewport,
        protocol: 'preview-v1',
        direct: { sessionId, url: directUrl, expiresAt: Date.now() + 1_800_000 },
      })
      .mockResolvedValueOnce({
        ticket: 'fresh-legacy-ticket',
        expiresAt: Date.now() + 30_000,
        url: 'http://127.0.0.1:3000/',
        viewport,
        protocol: 'preview-v1',
      })

    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    const iframeRef = { current: iframe }
    const { result } = renderHook(() =>
      useContainerPreview({
        auth,
        url: 'http://127.0.0.1:3000/',
        viewport,
        enabled: true,
        reconnectKey: 0,
        iframeRef,
        onFrame: vi.fn(),
      }),
    )

    await waitFor(() => expect(result.current.transport).toBe('direct'))
    expect(result.current.directUrl).toBe(directUrl)

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://alpha-preview.trycloudflare.com',
          source: iframe.contentWindow,
          data: {
            source: 'oc-direct-preview-v1',
            type: 'preview.ready',
            protocolVersion: 1,
            url: 'https://alpha-preview.trycloudflare.com/dashboard?q=1',
            title: 'Native app',
            viewport,
          },
        }),
      )
    })
    await waitFor(() => expect(result.current.phase).toBe('ready'))
    expect(result.current.ready?.url).toBe('http://127.0.0.1:3000/dashboard?q=1')

    apiMock.revokeContainerPreview.mockReturnValueOnce(new Promise(() => {}))
    act(() => result.current.useLegacyFallback())
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    expect(apiMock.revokeContainerPreview).toHaveBeenCalledWith(auth, sessionId)
    expect(apiMock.createContainerPreviewTicket).toHaveBeenNthCalledWith(
      2,
      auth,
      'http://127.0.0.1:3000/',
      viewport,
      { direct: false },
    )
    expect(FakeWebSocket.instances[0]?.protocols).toContain('fresh-legacy-ticket')
    expect(result.current.transport).toBe('legacy')
  })

  test('revokes a direct session returned after the preview was already closed', async () => {
    let resolveTicket!: (value: Record<string, unknown>) => void
    apiMock.createContainerPreviewTicket.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTicket = resolve
      }),
    )
    const iframe = document.createElement('iframe')
    const iframeRef = { current: iframe }
    const { unmount } = renderHook(() =>
      useContainerPreview({
        auth,
        url: 'http://127.0.0.1:3000/',
        viewport,
        enabled: true,
        reconnectKey: 0,
        iframeRef,
        onFrame: vi.fn(),
      }),
    )
    unmount()
    resolveTicket({
      ticket: 'unused',
      expiresAt: Date.now() + 30_000,
      url: 'http://127.0.0.1:3000/',
      viewport,
      protocol: 'preview-v1',
      direct: { sessionId, url: directUrl, expiresAt: Date.now() + 1_800_000 },
    })
    await waitFor(() =>
      expect(apiMock.revokeContainerPreview).toHaveBeenCalledWith(auth, sessionId),
    )
  })
})
