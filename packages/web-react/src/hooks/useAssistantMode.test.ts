import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../lib/authSession'
import { readAssistantReturnTarget } from '../lib/assistantMode'
import { dispatchOpenInWorkbench } from '../lib/workbenchOpen'
import { useAssistantInflight } from './useAssistantInflight'
import { useAssistantSession } from './useAssistantSession'
import { useWorkbenchBridge } from './useWorkbenchBridge'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const list = {
  ok: true,
  health: 'ok',
  runningCount: 1,
  needsUserCount: 0,
  unreadCompletedCount: 1,
  items: [
    {
      id: 'job-1',
      kind: 'worker',
      jobId: 'job-1',
      agentId: 'main',
      title: '上个账号的任务',
      state: 'running',
      liveHint: '处理中',
      startedAt: 1000,
      updatedAt: 2000,
    },
    {
      id: 'job-2',
      kind: 'worker',
      jobId: 'job-2',
      agentId: 'main',
      title: '竞品分析报告',
      state: 'completed',
      liveHint: '已完成',
      resultSummary: '已整理 3 款竞品对比结论',
      unread: true,
      startedAt: 1000,
      completedAt: 16_000,
      updatedAt: 16_000,
    },
  ],
  updatedAt: 16_000,
}

const primarySession = (sessionId = 'web-assistant-u1') =>
  Response.json({
    ok: true,
    sessionId,
    agentId: 'main',
    title: '个人助理',
    mode: 'assistant_orchestrator',
    created: false,
  })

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
    await act(() => vi.advanceTimersByTimeAsync(4999))
    expect(fetcher).toHaveBeenCalledTimes(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(result.current.health).toBe('degraded')
    expect(result.current.items).toEqual(list.items)
    fetcher
      .mockResolvedValueOnce(Response.json({ ok: true, jobId: 'job-1' }))
      .mockResolvedValueOnce(Response.json({ ...list, items: [], runningCount: 0, unreadCompletedCount: 0 }))
    await act(async () => {
      expect(await result.current.cancelWorker('job-1')).toBe(true)
    })
    expect(result.current.items).toEqual([])
    expect(result.current.health).toBe('ok')
    rerender([false, 3])
    await act(() => vi.advanceTimersByTimeAsync(30000))
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('markRead 与 markAllRead 乐观清未读，且不被旧轮询回写复活', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/assistant/inbox/mark-read') {
        return Response.json({ ok: true, markedCount: 1 })
      }
      return Response.json(list)
    })
    vi.stubGlobal('fetch', fetcher)
    const { result } = renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    expect(result.current.unreadCompletedCount).toBe(1)

    await act(async () => {
      expect(await result.current.markRead('job-2')).toBe(true)
    })
    expect(result.current.unreadCompletedCount).toBe(0)
    expect(result.current.items.find((i) => i.id === 'job-2')?.unread).toBe(false)
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/inbox/mark-read',
      expect.objectContaining({ method: 'POST', body: '{"jobId":"job-2"}' }),
    )

    // Re-hydrate with 2 unread items and test markAllRead
    fetcher.mockResolvedValueOnce(
      Response.json({
        ...list,
        unreadCompletedCount: 2,
        items: [
          { ...list.items[1]!, id: 'job-2', jobId: 'job-2', unread: true },
          { ...list.items[1]!, id: 'job-3', jobId: 'job-3', unread: true },
        ],
      }),
    )
    await act(async () => {
      result.current.refresh()
    })
    expect(result.current.unreadCompletedCount).toBe(2)

    await act(async () => {
      expect(await result.current.markAllRead()).toBe(true)
    })
    expect(result.current.unreadCompletedCount).toBe(0)
    expect(result.current.items.every((i) => i.unread === false)).toBe(true)
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/inbox/mark-read',
      expect.objectContaining({ method: 'POST', body: '{"all":true}' }),
    )
  })

  it('换号后旧请求不得展示，旧取消/已读句柄不得写入新账号', async () => {
    const auth = createMemoryAuthSession(() => {}, 'first')
    let resolve!: (res: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>((r) => { resolve = r }))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(() => useAssistantInflight({ auth, enabled: true }))
    const { cancelWorker, markRead, markAllRead, resolveConfirmation, retryWorker } = result.current
    const finishOld = resolve
    auth.commitToken(auth.beginIdentity(), 'second')
    rerender()
    await act(async () => {
      finishOld(Response.json(list))
    })
    expect(result.current.items).toEqual([])
    expect(await cancelWorker('job-1')).toBe(false)
    expect(await markRead('job-2')).toBe(false)
    expect(await markAllRead()).toBe(false)
    expect(await resolveConfirmation('conf-1', 'confirm')).toBe(false)
    expect(await retryWorker('job-1', { escalateModel: true })).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
    await act(async () => {
      resolve(Response.json({ ...list, items: [], runningCount: 0, unreadCompletedCount: 0 }))
    })
    expect(result.current.loading).toBe(false)
  })

  it('自适应 5s/15s 轮询：运行且可见 5s，隐藏或空闲降回 15s，切回可见立即刷新', async () => {
    vi.useFakeTimers()
    let hidden = false
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    })
    const auth = createMemoryAuthSession(() => {}, 'token')
    const idleList = { ...list, runningCount: 0, items: [] }
    let currentPayload: typeof list = list
    const fetcher = vi.fn(async () => Response.json(currentPayload))
    vi.stubGlobal('fetch', fetcher)

    renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 运行中 + 可见：5s 后自动轮询
    await act(() => vi.advanceTimersByTimeAsync(4999))
    expect(fetcher).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(2)

    // 页面隐藏：即使 runningCount > 0 也退回 15s
    hidden = true
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(fetcher).toHaveBeenCalledTimes(2)
    await act(() => vi.advanceTimersByTimeAsync(10000))
    expect(fetcher).toHaveBeenCalledTimes(3)

    // 切回可见：立即触发刷新（返回空闲快照）
    currentPayload = idleList
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(fetcher).toHaveBeenCalledTimes(4)

    // 空闲 + 可见：按 15s 轮询，5s 不触发
    await act(() => vi.advanceTimersByTimeAsync(14999))
    expect(fetcher).toHaveBeenCalledTimes(4)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('resolveConfirmation 乐观消隐与扣减计数，confirm 成功即刷，失败自动回滚并重刷', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const confirmItem = {
      id: 'conf-item-1',
      kind: 'worker' as const,
      jobId: 'job-c1',
      confirmationId: 'conf-1',
      agentId: 'main',
      title: '外发客户邮件',
      state: 'needs_user' as const,
      liveHint: '待确认',
      needsUserReason: '将发送邮件至外部客户',
      riskAlert: true,
      startedAt: 1000,
      updatedAt: 2000,
    }
    const withConfirm = {
      ...list,
      runningCount: 0,
      needsUserCount: 1,
      unreadCompletedCount: 0,
      items: [confirmItem],
    }
    const afterConfirm = {
      ...list,
      runningCount: 1,
      needsUserCount: 0,
      unreadCompletedCount: 0,
      items: [{ ...list.items[0]!, id: 'job-c1-run', jobId: 'job-c1-run' }],
    }
    let inflightPayload: unknown = withConfirm
    let rejectNextResolve = false
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/assistant/confirmations/conf-1/resolve') {
        if (rejectNextResolve) {
          rejectNextResolve = false
          throw new Error('network down')
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string }
        if (body.action === 'confirm') inflightPayload = afterConfirm
        return Response.json({ ok: true, confirmationId: 'conf-1', action: body.action })
      }
      return Response.json(inflightPayload)
    })
    vi.stubGlobal('fetch', fetcher)

    const { result } = renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    expect(result.current.needsUserCount).toBe(1)

    // 失败场景：先乐观消隐，失败后自动回滚并触发重刷
    rejectNextResolve = true
    await act(async () => {
      expect(await result.current.resolveConfirmation('conf-1', 'cancel')).toBe(false)
    })
    expect(result.current.needsUserCount).toBe(1)
    expect(result.current.items.some((i) => i.confirmationId === 'conf-1')).toBe(true)

    // cancel 成功场景：乐观移除且不需强刷
    await act(async () => {
      expect(await result.current.resolveConfirmation('conf-1', 'cancel')).toBe(true)
    })
    expect(result.current.needsUserCount).toBe(0)
    expect(result.current.items).toHaveLength(0)

    // 恢复确认项并测试 confirm 成功 -> 调用 resolve 并立即刷新拿到新运行任务
    inflightPayload = withConfirm
    await act(async () => {
      result.current.refresh()
    })
    expect(result.current.needsUserCount).toBe(1)
    await act(async () => {
      expect(await result.current.resolveConfirmation('conf-1', 'confirm')).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/confirmations/conf-1/resolve',
      expect.objectContaining({ method: 'POST', body: '{"action":"confirm"}' }),
    )
    expect(result.current.runningCount).toBe(1)
    expect(result.current.needsUserCount).toBe(0)
  })

  it('retryWorker 支持普通重试与换强模重试，成功后立即刷新', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    let inflightPayload: unknown = {
      ...list,
      runningCount: 0,
      items: [{ ...list.items[0]!, id: 'job-fail', jobId: 'job-fail', state: 'failed' as const }],
    }
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/assistant/workers/job-fail/retry') {
        inflightPayload = { ...list, runningCount: 1, items: [list.items[0]!] }
        return Response.json({
          ok: true,
          operationId: 'op-2',
          reused: false,
          jobId: 'job-retry-1',
          agentId: 'main',
          status: 'queued',
          message: 'queued',
        })
      }
      return Response.json(inflightPayload)
    })
    vi.stubGlobal('fetch', fetcher)

    const { result } = renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    expect(result.current.runningCount).toBe(0)

    await act(async () => {
      expect(await result.current.retryWorker('job-fail', { escalateModel: true })).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/workers/job-fail/retry',
      expect.objectContaining({ method: 'POST', body: '{"escalateModel":true}' }),
    )
    expect(result.current.runningCount).toBe(1)
  })

  it('useWorkbenchBridge 在助理模式下拦截文件打开事件转入交付物浮层，不打开右侧工作台', () => {
    const setPaneRequest = vi.fn()
    const setPaneOpen = vi.fn()
    const setPaneSheetOpen = vi.fn()
    const onOpenAssistantArtifact = vi.fn()

    renderHook(() =>
      useWorkbenchBridge({
        demo: false,
        activeId: 'web-assistant-u1',
        activeIdRef: { current: 'web-assistant-u1' },
        isWideRef: { current: true },
        assistantMode: true,
        onOpenAssistantArtifact,
        setPaneRequest,
        setPaneOpen,
        setPaneSheetOpen,
        serviceTier: null,
        setServiceTier: vi.fn(),
      }),
    )

    dispatchOpenInWorkbench({ tab: 'outputs', path: '/generated/report.md', title: '调研报告.md' })
    expect(onOpenAssistantArtifact).toHaveBeenCalledWith({
      tab: 'outputs',
      path: '/generated/report.md',
      title: '调研报告.md',
    })
    expect(setPaneRequest).not.toHaveBeenCalled()
    expect(setPaneOpen).not.toHaveBeenCalled()
    expect(setPaneSheetOpen).not.toHaveBeenCalled()
  })
})

function sessionOptions() {
  return {
    auth: createMemoryAuthSession(() => {}, 'token'),
    userId: 'u1',
    setEnabled: vi.fn(),
    selectSession: vi.fn(),
    newSession: vi.fn(),
    sessions: [{ id: 'web-1' }, { id: 'web-2' }],
    serverListSettled: true,
  }
}

describe('专属个人助理主会话切换流', () => {
  it('进入助理模式走 primary-session 绝不污染工程会话，退出不发 enabled:false 且平滑恢复 returnTarget', async () => {
    const base = sessionOptions()
    const fetcher = vi.fn(async () => primarySession('web-assistant-u1'))
    vi.stubGlobal('fetch', fetcher)

    const { result, rerender } = renderHook(
      ({ enabled, activeId, sessions }: { enabled: boolean; activeId?: string; sessions: { id: string }[] }) =>
        useAssistantSession({ ...base, enabled, activeId, sessions }),
      { initialProps: { enabled: false, activeId: 'web-1' as string | undefined, sessions: base.sessions } },
    )

    // 从普通会话 web-1 点击进入助理模式
    act(() => {
      result.current.enter()
    })
    expect(base.setEnabled).toHaveBeenCalledWith(true)
    expect(readAssistantReturnTarget('u1')).toBe('web-1')

    rerender({ enabled: true, activeId: 'web-1', sessions: base.sessions })
    await act(async () => {})

    // 只调用 POST /api/assistant/primary-session，不调用 orchestrator-mode
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/primary-session',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    )
    expect(base.selectSession).toHaveBeenCalledWith('web-assistant-u1')

    // activeId 尚未切到助理主会话前拒绝发送
    expect(result.current.ready).toBe(false)
    expect(result.current.canSend('web-1')).toBe(false)

    // activeId 切到 web-assistant-u1 后放行，仅允许向专属主会话发送
    rerender({ enabled: true, activeId: 'web-assistant-u1', sessions: base.sessions })
    expect(result.current.ready).toBe(true)
    expect(result.current.primarySessionId).toBe('web-assistant-u1')
    expect(result.current.canSend('web-assistant-u1')).toBe(true)
    expect(result.current.canSend('web-1')).toBe(false)

    // 退出回到原工程会话 web-1，且绝不再发 orchestrator-mode enabled:false
    act(() => {
      result.current.exit()
    })
    expect(base.setEnabled).toHaveBeenLastCalledWith(false)
    expect(base.selectSession).toHaveBeenLastCalledWith('web-1')
    expect(readAssistantReturnTarget('u1')).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('原会话已删除或来自草稿时退出调用 newSession；指定 drilldownId 优先跳转', async () => {
    const base = sessionOptions()
    const fetcher = vi.fn(async () => primarySession('web-assistant-u1'))
    vi.stubGlobal('fetch', fetcher)

    const { result, rerender } = renderHook(
      ({ enabled, activeId, sessions }: { enabled: boolean; activeId?: string; sessions: { id: string }[] }) =>
        useAssistantSession({ ...base, enabled, activeId, sessions }),
      { initialProps: { enabled: false, activeId: 'web-1' as string | undefined, sessions: base.sessions } },
    )

    act(() => {
      result.current.enter()
    })
    rerender({ enabled: true, activeId: 'web-assistant-u1', sessions: [{ id: 'web-2' }] })
    await act(async () => {})

    // web-1 已删除 -> 退出走 newSession()
    act(() => {
      result.current.exit()
    })
    expect(base.newSession).toHaveBeenCalledTimes(1)

    // 重新进入并按 drilldownId 下钻
    rerender({ enabled: false, activeId: undefined, sessions: [{ id: 'web-2' }] })
    act(() => {
      result.current.enter()
    })
    expect(readAssistantReturnTarget('u1')).toBe('__draft__')
    rerender({ enabled: true, activeId: 'web-assistant-u1', sessions: [{ id: 'web-2' }] })
    await act(async () => {})

    act(() => {
      result.current.exit('web-worker-9')
    })
    expect(base.selectSession).toHaveBeenLastCalledWith('web-worker-9')
  })

  it('exit 拒绝以助理主会话 web-assistant-* 作为下钻目标，避免把用户踢出助理模式滞留隐藏会话', async () => {
    const base = sessionOptions()
    const fetcher = vi.fn(async () => primarySession('web-assistant-u1'))
    vi.stubGlobal('fetch', fetcher)

    const { result, rerender } = renderHook(
      ({ enabled, activeId }: { enabled: boolean; activeId?: string }) =>
        useAssistantSession({ ...base, enabled, activeId }),
      { initialProps: { enabled: false, activeId: 'web-1' as string | undefined } },
    )

    act(() => {
      result.current.enter()
    })
    rerender({ enabled: true, activeId: 'web-assistant-u1' })
    await act(async () => {})

    base.setEnabled.mockClear()
    base.selectSession.mockClear()
    base.newSession.mockClear()

    // 误传主会话 ID 必须被拦截：不退出助理模式、不清空 returnTarget、不切会话
    act(() => {
      result.current.exit('web-assistant-u1')
    })
    expect(base.setEnabled).not.toHaveBeenCalled()
    expect(base.selectSession).not.toHaveBeenCalled()
    expect(base.newSession).not.toHaveBeenCalled()
    expect(readAssistantReturnTarget('u1')).toBe('web-1')

    // 正常点击「完整工作台」无参退出仍平滑恢复 web-1
    act(() => {
      result.current.exit()
    })
    expect(base.setEnabled).toHaveBeenCalledWith(false)
    expect(base.selectSession).toHaveBeenCalledWith('web-1')
  })

  it('临时覆盖视图（如工单详情 chatOpen=false 但 preferred=true）保留助理主会话与 returnTarget', async () => {
    const base = sessionOptions()
    const fetcher = vi.fn(async () => primarySession('web-assistant-u1'))
    vi.stubGlobal('fetch', fetcher)

    const { result, rerender } = renderHook(
      ({ enabled, preferred, activeId }: { enabled: boolean; preferred: boolean; activeId?: string }) =>
        useAssistantSession({ ...base, enabled, preferred, activeId }),
      { initialProps: { enabled: false, preferred: false, activeId: 'web-1' as string | undefined } },
    )

    act(() => {
      result.current.enter()
    })
    rerender({ enabled: true, preferred: true, activeId: 'web-assistant-u1' })
    await act(async () => {})
    expect(result.current.primarySessionId).toBe('web-assistant-u1')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 模拟打开 TaskApprovalCard 工单详情：chatOpen=false => enabled=false，但 preferred 仍为 true
    rerender({ enabled: false, preferred: true, activeId: 'web-assistant-u1' })
    await act(async () => {})
    expect(result.current.primarySessionId).toBe('web-assistant-u1')
    expect(readAssistantReturnTarget('u1')).toBe('web-1')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 关闭工单详情回到对话：秒回助理态且不重复拉取，退出仍回到 web-1
    rerender({ enabled: true, preferred: true, activeId: 'web-assistant-u1' })
    expect(result.current.ready).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(1)
    act(() => {
      result.current.exit()
    })
    expect(base.selectSession).toHaveBeenLastCalledWith('web-1')
  })

  it('开启失败不放行，重试成功后放行；换号彻底 fence 丢弃迟到响应', async () => {
    const base = sessionOptions()
    const fetcher = vi.fn(async () => primarySession('web-assistant-u1'))
    fetcher.mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetcher)

    const { result, rerender } = renderHook(
      ({ userId, activeId }: { userId: string; activeId?: string }) =>
        useAssistantSession({ ...base, userId, enabled: true, activeId }),
      { initialProps: { userId: 'u1', activeId: 'web-1' as string | undefined } },
    )
    await act(async () => {})
    expect(result.current.failed).toBe(true)
    expect(result.current.canSend('web-assistant-u1')).toBe(false)

    const { retry: retryConnect } = result.current
    await act(async () => {
      retryConnect()
    })
    rerender({ userId: 'u1', activeId: 'web-assistant-u1' })
    expect(result.current.canSend('web-assistant-u1')).toBe(true)

    // 换号后旧账号迟到响应不得污染新账号
    let resolveOld: ((res: Response) => void) | undefined
    fetcher.mockImplementationOnce(() => new Promise<Response>((r) => { resolveOld = r }))
    base.auth.commitToken(base.auth.beginIdentity(), 'u2-token')
    rerender({ userId: 'u2', activeId: undefined })
    await act(async () => {})
    expect(resolveOld).toBeTypeOf('function')

    fetcher.mockResolvedValueOnce(primarySession('web-assistant-u3'))
    base.auth.commitToken(base.auth.beginIdentity(), 'u3-token')
    rerender({ userId: 'u3', activeId: undefined })
    await act(async () => {
      resolveOld?.(primarySession('web-assistant-u2-stale'))
    })
    expect(result.current.primarySessionId).toBe('web-assistant-u3')
    expect(result.current.canSend('web-assistant-u2-stale')).toBe(false)
  })

  it('跨标签关闭助理态时自动恢复原普通会话，且普通态禁止向 web-assistant-* 发送 (Astra P1-8)', async () => {
    const base = sessionOptions()
    vi.stubGlobal('fetch', vi.fn(async () => primarySession('web-assistant-u1')))

    const { result, rerender } = renderHook(
      ({ enabled, activeId }: { enabled: boolean; activeId?: string }) =>
        useAssistantSession({ ...base, userId: 'u1', enabled, activeId }),
      { initialProps: { enabled: true, activeId: 'web-1' as string | undefined } },
    )
    await act(async () => {})
    rerender({ enabled: true, activeId: 'web-assistant-u1' })
    expect(result.current.canSend('web-assistant-u1')).toBe(true)

    // 另一标签通过 storage 事件关闭助理模式：本标签 enabled 变 false，但 activeId 仍在 web-assistant-u1
    rerender({ enabled: false, activeId: 'web-assistant-u1' })
    await act(async () => {})
    expect(base.selectSession).toHaveBeenLastCalledWith('web-1')
    expect(result.current.canSend('web-assistant-u1')).toBe(false)
    expect(result.current.canSend('web-1')).toBe(true)
  })

  it('进入助理主会话时先 ensureSession 再 selectSession，防止首次发送被 authorizeSwitch 静默拦截 (OCV5-1248 P0-1)', async () => {
    const order: string[] = []
    const base = sessionOptions()
    const ensureSession = vi.fn((id: string, agentId: string, title?: string) => {
      order.push(`ensure:${id}:${agentId}:${title ?? ''}`)
    })
    const selectSession = vi.fn((id: string) => {
      order.push(`select:${id}`)
    })
    vi.stubGlobal('fetch', vi.fn(async () => primarySession('web-assistant-u1')))

    renderHook(() =>
      useAssistantSession({
        ...base,
        enabled: true,
        activeId: 'web-1',
        ensureSession,
        selectSession,
      }),
    )
    await act(async () => {})

    expect(ensureSession).toHaveBeenCalledWith('web-assistant-u1', 'main', '个人助理')
    expect(selectSession).toHaveBeenCalledWith('web-assistant-u1')
    expect(order[0]).toBe('ensure:web-assistant-u1:main:个人助理')
    expect(order[1]).toBe('select:web-assistant-u1')
  })
})
