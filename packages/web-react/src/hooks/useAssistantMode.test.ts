import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../lib/authSession'
import { useAssistantInflight } from './useAssistantInflight'
import { useAssistantSession } from './useAssistantSession'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const list = {
  ok: true, health: 'ok', runningCount: 1, needsUserCount: 0, unreadCompletedCount: 0,
  items: [{ id: 'job-1', title: '上个账号的任务', state: 'running' }], updatedAt: 1,
}
const mode = (sessionId: string, enabled: boolean) =>
  Response.json({ ok: true, sessionId, enabled, mode: enabled ? 'assistant_orchestrator' : 'normal' })

describe('助理任务的请求生命周期', () => {
  it('仅开启时轮询、补拉合并，断网保留上次快照并标记同步中，取消后立即刷新', async () => {
    vi.useFakeTimers()
    const auth = createMemoryAuthSession(() => {}, 'token')
    const fetcher = vi.fn(async () => Response.json(list))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(
      ([enabled, trigger]: [boolean, number]) => useAssistantInflight({ enabled, auth, refreshTrigger: trigger }),
      { initialProps: [false, 0] as [boolean, number] },
    )
    expect(fetcher).not.toHaveBeenCalled()
    rerender([true, 0])
    await act(async () => {})
    expect(result.current.items).toEqual(list.items)
    rerender([true, 1])
    rerender([true, 2])
    await act(() => vi.advanceTimersByTimeAsync(1999))
    expect(fetcher).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(2)
    fetcher.mockRejectedValueOnce(new Error('offline'))
    await act(() => vi.advanceTimersByTimeAsync(13000))
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(result.current.health).toBe('degraded')
    expect(result.current.items).toEqual(list.items)
    fetcher.mockResolvedValueOnce(Response.json({ ok: true, jobId: 'job-1' }))
      .mockResolvedValueOnce(Response.json({ ...list, items: [], runningCount: 0 }))
    await act(async () => { expect(await result.current.cancelWorker('job-1')).toBe(true) })
    expect(result.current.items).toEqual([])
    expect(result.current.health).toBe('ok')
    rerender([false, 3])
    await act(() => vi.advanceTimersByTimeAsync(30000))
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('换号后旧请求不得展示、旧取消按钮不能写入新账号', async () => {
    const auth = createMemoryAuthSession(() => {}, 'first')
    let resolve!: (res: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>(r => { resolve = r }))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(() => useAssistantInflight({ auth, enabled: true }))
    const cancel = result.current.cancelWorker
    const finishOld = resolve
    auth.commitToken(auth.beginIdentity(), 'second')
    rerender()
    await act(async () => { finishOld(Response.json(list)) })
    expect(result.current.items).toEqual([])
    expect(await cancel('job-1')).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
    await act(async () => { resolve(Response.json({ ...list, items: [], runningCount: 0 })) })
    expect(result.current.loading).toBe(false)
  })
})

function options() {
  return {
    auth: createMemoryAuthSession(() => {}, 'token'), setEnabled: vi.fn(), selectSession: vi.fn(),
    draftAllowed: true, draftSessionId: 'web-draft', agentId: 'main',
    sockRef: { current: { ensureServerSession: vi.fn(async () => true) } },
  }
}

describe('个人助理隔离', () => {
  it('首发前确认所有权；首发物化不重复开启，先退出再收到迟到成功，也会清理', async () => {
    const base = options()
    let resolve!: (res: Response) => void
    const fetcher = vi.fn(async (_url: string, init: RequestInit) =>
      JSON.parse(String(init.body)).enabled ? new Promise<Response>(r => { resolve = r }) : mode('web-draft', false))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(
      ({ enabled, activeId }: { enabled: boolean; activeId?: string }) => useAssistantSession({ ...base, enabled, activeId }),
      { initialProps: { enabled: true, activeId: undefined as string | undefined } },
    )
    await act(async () => {})
    expect(base.sockRef.current.ensureServerSession).toHaveBeenCalledWith('web-draft', 'main', '新对话')
    expect(result.current.canSend('web-draft')).toBe(false)
    rerender({ enabled: true, activeId: 'web-draft' })
    rerender({ enabled: false, activeId: 'web-draft' })
    await act(async () => { resolve(mode('web-draft', true)) })
    expect(fetcher.mock.calls.map(([, init]) => init.body)).toEqual(['{"enabled":true}', '{"enabled":false}'])
    expect(result.current.ready).toBe(true)
  })

  it('开启失败不放行，重试后只对当前对话放行；查看目标优先于原会话', async () => {
    const base = options()
    const fetcher = vi.fn(async (url: string, init: RequestInit) =>
      mode(url.split('/').at(-2)!, JSON.parse(String(init.body)).enabled))
    fetcher.mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook((id: string) => useAssistantSession({ ...base, enabled: true, activeId: id }),
      { initialProps: 'web-1' })
    await act(async () => {})
    expect(result.current.failed).toBe(true)
    expect(result.current.canSend('web-1')).toBe(false)
    const { retry: retryConnect } = result.current
    await act(async () => { retryConnect() })
    expect(result.current.canSend('web-1')).toBe(true)
    expect(fetcher.mock.calls.map(([, init]) => init.body)).toEqual(['{"enabled":true}', '{"enabled":true}'])
    const oldSend = result.current.canSend
    rerender('web-2')
    await act(async () => {})
    expect(oldSend('web-1')).toBe(false)
    expect(result.current.canSend('web-2')).toBe(true)
    result.current.exit()
    expect(base.selectSession).toHaveBeenCalledWith('web-1')
    result.current.exit('web-3')
    expect(base.selectSession).toHaveBeenLastCalledWith('web-3')
    expect(base.setEnabled).toHaveBeenCalledWith(false)
  })
})
