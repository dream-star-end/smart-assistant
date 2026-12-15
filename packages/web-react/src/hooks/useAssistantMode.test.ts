import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../lib/authSession'
import { clearCachedAssistantPreferences } from '../lib/assistantDesktopNotify'
import { type AssistantPendingDecisionItem, readAssistantReturnTarget } from '../lib/assistantMode'
import { emitAssistantInflightPush } from '../lib/assistantPush'
import { dispatchOpenInWorkbench } from '../lib/workbenchOpen'
import { useAssistantInflight } from './useAssistantInflight'
import {
  filterAndDedupeAssistantPendingDecisions,
  useAssistantPendingDecisions,
} from './useAssistantPendingDecisions'
import { useAssistantSession } from './useAssistantSession'
import { useWorkbenchBridge } from './useWorkbenchBridge'

afterEach(() => {
  cleanup()
  clearCachedAssistantPreferences()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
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

  it('WS 已连放宽兜底轮询至 60s，推帧与重连立即刷新，断连即时回退 5s', async () => {
    vi.useFakeTimers()
    const auth = createMemoryAuthSession(() => {}, 'token')
    const fetcher = vi.fn(async () => Response.json(list))
    vi.stubGlobal('fetch', fetcher)

    const { rerender } = renderHook(
      ({ wsConnected }: { wsConnected: boolean }) =>
        useAssistantInflight({ enabled: true, auth, wsConnected }),
      { initialProps: { wsConnected: true } },
    )
    await act(async () => {})
    expect(fetcher).toHaveBeenCalledTimes(1)

    // WS 已连接：5s / 15s / 59.9s 都不轮询，60s 才兜底轮询
    await act(() => vi.advanceTimersByTimeAsync(59_999))
    expect(fetcher).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(2)

    // 收到 WS 推帧或重连(null)：立即刷新
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'milestone',
        jobId: 'job-1',
        updatedAt: Date.now(),
      })
    })
    expect(fetcher).toHaveBeenCalledTimes(3)
    await act(async () => {
      emitAssistantInflightPush(null)
    })
    expect(fetcher).toHaveBeenCalledTimes(4)

    // WS 断开：立即重排为 5s 活跃轮询
    rerender({ wsConnected: false })
    await act(() => vi.advanceTimersByTimeAsync(4999))
    expect(fetcher).toHaveBeenCalledTimes(4)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('Phase 3B-5: 后台标签页收到 confirmation/callback 推帧发 1 条去重原生通知，免打扰与前台均抑制', async () => {
    vi.useFakeTimers()
    const dayUtcMs = Date.UTC(2026, 11, 13, 2, 30, 0) // 10:30 UTC+8
    const nightUtcMs = Date.UTC(2026, 11, 13, 15, 30, 0) // 23:30 UTC+8
    vi.setSystemTime(dayUtcMs)

    let hidden = true
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    })
    const notices: Array<{
      title: string
      body?: string
      onclick: (() => void) | null
      close: ReturnType<typeof vi.fn>
    }> = []
    class MockNotification {
      static permission: NotificationPermission = 'granted'
      title: string
      body?: string
      onclick: (() => void) | null = null
      close = vi.fn()
      constructor(title: string, options?: NotificationOptions) {
        this.title = title
        this.body = options?.body
        notices.push(this)
      }
    }
    vi.stubGlobal('Notification', MockNotification)
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})

    const auth = createMemoryAuthSession(() => {}, 'token')
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/assistant/preferences') {
        return Response.json({
          ok: true,
          preferences: {
            defaultNotifyPolicy: 'immediate',
            quietHoursEnabled: true,
            quietHoursStart: '23:00',
            quietHoursEnd: '08:00',
            timezoneOffsetMinutes: 480,
            budgetNoticeEnabled: true,
            chatAppsSyncEnabled: false,
            adaptiveRoutingEnabled: true,
            desktopNotificationsEnabled: true,
            updatedAt: dayUtcMs,
          },
        })
      }
      return Response.json({
        ...list,
        needsUserCount: 1,
        items: [
          ...list.items,
          { ...list.items[0], id: 'conf-99', confirmationId: 'conf-99', state: 'needs_user' },
          ...['job-night', 'job-visible'].map((jobId) => ({ ...list.items[1], id: jobId, jobId })),
        ],
      })
    })
    vi.stubGlobal('fetch', fetcher)

    renderHook(() => useAssistantInflight({ enabled: true, auth, wsConnected: true }))
    await act(async () => {})
    expect(notices).toHaveLength(0)

    // 后台收到 callback 推帧：懒拉偏好后发出 1 条含任务标题的原生通知
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'callback',
        jobId: 'job-2',
        updatedAt: dayUtcMs,
      })
    })
    expect(notices).toHaveLength(1)
    expect(notices[0]!.title).toBe('个人助理 · 任务已完成')
    expect(notices[0]!.body).toContain('竞品分析报告')

    // 点击通知聚焦窗口并关闭通知
    notices[0]!.onclick?.()
    expect(focusSpy).toHaveBeenCalledOnce()
    expect(notices[0]!.close).toHaveBeenCalledOnce()

    // 同 jobId + reason 重复推帧去重，不发第二条
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'callback',
        jobId: 'job-2',
        updatedAt: dayUtcMs + 1000,
      })
    })
    expect(notices).toHaveLength(1)

    // 后台收到 confirmation 推帧触发待确认通知
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'confirmation',
        jobId: 'conf-99',
        updatedAt: dayUtcMs + 2000,
      })
    })
    expect(notices).toHaveLength(2)
    expect(notices[1]!.title).toBe('个人助理 · 待你确认')

    // 免打扰时段内抑制新通知
    vi.setSystemTime(nightUtcMs)
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'callback',
        jobId: 'job-night',
        updatedAt: nightUtcMs,
      })
    })
    expect(notices).toHaveLength(2)

    // 回到非免打扰但标签页在前台：不发原生通知
    vi.setSystemTime(dayUtcMs)
    hidden = false
    await act(async () => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight',
        reason: 'callback',
        jobId: 'job-visible',
        updatedAt: dayUtcMs + 3000,
      })
    })
    expect(notices).toHaveLength(2)
  })

  it('推帧须等后发请求；不串任务、不把失败或取消报成完成，静默、撤销、未终态与断网不弹', async () => {
    vi.useFakeTimers()
    const auth = createMemoryAuthSession(() => {}, 'token')
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const notices: string[] = []
    vi.stubGlobal('Notification', class {
      static permission = 'granted'
      constructor(title: string, options: NotificationOptions) {
        notices.push(`${title} ${options.body}`)
      }
    })
    const emit = (jobId: string, reason = 'callback') =>
      emitAssistantInflightPush({ type: 'sys.assistant_inflight', reason, jobId, updatedAt: Date.now() })
    let finishOld!: (res: Response) => void
    const terminal = (jobId: string, state: string, title: string) =>
      ({ ...list.items[1], id: jobId, jobId, state, title })
    const fresh = {
      ...list,
      items: [
        terminal('other', 'completed', '无关任务'),
        terminal('job-2', 'completed', '旧结果'),
        { ...terminal('job-2', 'failed', '日报'), updatedAt: 20_000 },
        terminal('stop', 'cancelled', '周报'),
        { ...terminal('quiet', 'completed', '静默任务'), notifyPolicy: 'quiet_pill' },
        { ...terminal('digest', 'completed', '汇总任务'), notifyPolicy: 'digest' },
        terminal('live', 'running', '进行中'),
        { ...terminal('resolved', 'completed', '已处理'), confirmationId: 'resolved' },
      ],
    }
    const fetcher = vi.fn(async (url: string) => url === '/api/assistant/preferences'
      ? Response.json({ ok: true, preferences: { desktopNotificationsEnabled: true } })
      : Response.json(fresh))
    fetcher.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishOld = resolve }))
    vi.stubGlobal('fetch', fetcher)
    renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {
      emit('job-2')
      emit('stop')
      finishOld(Response.json(list))
    })
    expect(notices).toEqual([])
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('任务失败')
    expect(notices[0]).toContain('日报')
    expect(notices[1]).toContain('「周报」已取消')
    for (const key of ['quiet', 'digest', 'live', 'missing', 'resolved', 'withdrawn']) {
      await act(async () => emit(key, ['resolved', 'withdrawn'].includes(key) ? 'confirmation' : 'callback'))
    }
    fetcher.mockRejectedValueOnce(new Error('offline'))
    await act(async () => emit('other'))
    expect(notices).toHaveLength(2)
    // 重试收到有效快照才可占用去重键。
    await act(async () => emit('other'))
    expect(notices[2]).toContain('「无关任务」已处理完成')
  })

  it('偏好读取未返回时确认被撤销，不得从上一张快照补发；换号后丢弃旧响应', async () => {
    const auth = createMemoryAuthSession(() => {}, 'first')
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const notices: string[] = []
    vi.stubGlobal('Notification', class {
      static permission = 'granted'
      constructor(title: string) { notices.push(title) }
    })
    let finishPrefs!: (res: Response) => void
    const withConfirm = {
      ...list,
      items: [{ ...list.items[0], id: 'confirm', confirmationId: 'confirm', state: 'needs_user' }],
    }
    let payload: unknown = withConfirm
    const fetcher = vi.fn(async (url: string) => url === '/api/assistant/preferences'
      ? new Promise<Response>((resolve) => { finishPrefs = resolve })
      : Response.json(payload))
    vi.stubGlobal('fetch', fetcher)
    const { rerender } = renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    const push = () => emitAssistantInflightPush({
      type: 'sys.assistant_inflight', reason: 'confirmation', jobId: 'confirm', updatedAt: Date.now(),
    })
    await act(async () => push())
    payload = list
    await act(async () => push())
    await act(async () => finishPrefs(Response.json({ ok: true, preferences: { desktopNotificationsEnabled: true } })))
    expect(notices).toEqual([])
    payload = withConfirm
    await act(async () => push())
    expect(notices).toEqual(['个人助理 · 待你确认'])
    let late!: (res: Response) => void
    fetcher.mockImplementationOnce(() => new Promise<Response>((resolve) => { late = resolve }))
    act(() => {
      emitAssistantInflightPush({
        type: 'sys.assistant_inflight', reason: 'callback', jobId: 'job-2', updatedAt: Date.now(),
      })
    })
    auth.commitToken(auth.beginIdentity(), 'second')
    rerender()
    await act(async () => late(Response.json(list)))
    expect(notices).toHaveLength(1)
  })

  it('steerWorker 支持执行中插话与 409 自动刷新，confirm_light 触发即刷', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    let steerStatus = 200
    let inflightPayload: unknown = {
      ...list,
      needsUserCount: 1,
      items: [
        ...list.items,
        {
          id: 'budget-1',
          kind: 'worker',
          jobId: 'job-budget',
          confirmationId: 'conf-budget-1',
          confirmationKind: 'budget',
          agentId: 'main',
          title: '全网深度行业调研',
          state: 'needs_user',
          liveHint: '预计消耗较高',
          needsUserReason: '预计耗时约 6 分钟',
          riskAlert: false,
          startedAt: 1000,
          updatedAt: 2000,
        },
      ],
    }
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/assistant/workers/job-1/steer') {
        if (steerStatus !== 200) {
          return new Response(JSON.stringify({ error: 'already ended' }), {
            status: steerStatus,
            headers: { 'content-type': 'application/json' },
          })
        }
        return Response.json({
          ok: true,
          mode: 'native_steer',
          jobId: 'job-1',
          agentId: 'main',
          status: 'running',
          message: 'steered',
        })
      }
      if (url === '/api/assistant/confirmations/conf-budget-1/resolve') {
        inflightPayload = { ...list, runningCount: 2, needsUserCount: 0 }
        return Response.json({ ok: true, confirmationId: 'conf-budget-1', action: 'confirm_light' })
      }
      return Response.json(inflightPayload)
    })
    vi.stubGlobal('fetch', fetcher)

    const { result } = renderHook(() => useAssistantInflight({ enabled: true, auth }))
    await act(async () => {})
    const initialInflightCalls = fetcher.mock.calls.filter(([u]) => u === '/api/assistant/inflight').length

    await act(async () => {
      expect(await result.current.steerWorker('job-1', '  补充海外竞品数据  ', 'web-assistant-u1')).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/workers/job-1/steer',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: '补充海外竞品数据', parentSessionId: 'web-assistant-u1' }),
      }),
    )
    expect(fetcher.mock.calls.filter(([u]) => u === '/api/assistant/inflight').length).toBe(initialInflightCalls + 1)

    // 409 自动刷新并返回 false
    steerStatus = 409
    await act(async () => {
      expect(await result.current.steerWorker('job-1', '追加要求')).toBe(false)
    })
    expect(fetcher.mock.calls.filter(([u]) => u === '/api/assistant/inflight').length).toBe(initialInflightCalls + 2)

    // confirm_light 乐观移除并立即刷新拉取轻量执行任务
    await act(async () => {
      expect(await result.current.resolveConfirmation('conf-budget-1', 'confirm_light')).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/confirmations/conf-budget-1/resolve',
      expect.objectContaining({ method: 'POST', body: '{"action":"confirm_light"}' }),
    )
    expect(result.current.runningCount).toBe(2)
    expect(result.current.needsUserCount).toBe(0)
  })

  it('useAssistantPendingDecisions 过滤交互式答题、按 confirmationId/sourceId 去重，404 静默降级、409 自动刷新', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const decisions: AssistantPendingDecisionItem[] = [
      {
        id: 'turn_permission:conf-1',
        source: 'turn_permission',
        sourceId: 'conf-1',
        sessionId: 'web-assistant-u1',
        title: '重复的确认项',
        summary: '已在 inflight 存在',
        riskLevel: 'high',
        status: 'pending',
        metadata: { confirmationId: 'conf-1' },
        createdAt: '2026-12-13T00:00:00Z',
        expiresAt: null,
        allowedActions: ['approve', 'deny'],
      },
      {
        id: 'turn_permission:ask-1',
        source: 'turn_permission',
        sourceId: 'ask-1',
        sessionId: 'web-assistant-u1',
        title: '需要文本回答',
        summary: 'ask_user 问题',
        riskLevel: 'low',
        status: 'pending',
        metadata: { requiresInteractiveAnswer: true },
        createdAt: '2026-12-13T00:00:00Z',
        expiresAt: null,
        allowedActions: ['deny'],
      },
      {
        id: 'connector_write:cw-1',
        source: 'connector_write',
        sourceId: 'cw-1',
        sessionId: 'web-assistant-u1',
        title: '写入 Notion 日程',
        summary: '新建项目里程碑条目',
        riskLevel: 'medium',
        status: 'pending',
        metadata: {},
        createdAt: '2026-12-13T00:00:00Z',
        expiresAt: null,
        allowedActions: ['approve', 'deny'],
      },
      {
        id: 'browser_handoff:bh-1',
        source: 'browser_handoff',
        sourceId: 'bh-1',
        sessionId: 'web-assistant-u1',
        title: '登录航司官网',
        summary: '需要手机验证码登录',
        riskLevel: 'high',
        status: 'pending',
        metadata: { url: 'https://airline.example/login' },
        createdAt: '2026-12-13T00:00:00Z',
        expiresAt: null,
        allowedActions: ['approve', 'deny'],
      },
    ]

    const deduped = filterAndDedupeAssistantPendingDecisions(decisions, [
      {
        id: 'row-conf-1',
        kind: 'worker',
        jobId: 'job-c1',
        confirmationId: 'conf-1',
        agentId: 'main',
        title: '已有确认项',
        state: 'needs_user',
        liveHint: '待确认',
        startedAt: 1,
        updatedAt: 2,
      },
    ])
    expect(deduped.map((d) => d.id)).toEqual(['connector_write:cw-1', 'browser_handoff:bh-1'])

    let mode: 'ok' | '404' | '409' = 'ok'
    const onResolved = vi.fn()
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/me/pending-decisions?status=pending') {
        if (mode === '404') return new Response('{}', { status: 404 })
        return Response.json({ items: mode === '409' ? [] : [decisions[2]!] })
      }
      if (mode === '409') return new Response(JSON.stringify({ error: 'already resolved' }), { status: 409 })
      return Response.json({
        id: 'connector_write:cw-1',
        source: 'connector_write',
        sourceId: 'cw-1',
        decision: 'approve',
        status: 'approved',
      })
    })
    vi.stubGlobal('fetch', fetcher)

    const { result } = renderHook(() =>
      useAssistantPendingDecisions({ enabled: true, auth, wsConnected: true, onResolved }),
    )
    await act(async () => {})
    expect(result.current.items.map((i) => i.id)).toEqual(['connector_write:cw-1'])

    // 409 冲突自动刷新并通知 onResolved
    mode = '409'
    await act(async () => {
      const res = await result.current.resolvePendingDecision('connector_write:cw-1', 'approve')
      expect(res).toEqual({ ok: false, conflict: true })
    })
    expect(result.current.items).toEqual([])
    expect(onResolved).toHaveBeenCalled()

    // 404 静默降级为 []
    mode = '404'
    await act(async () => {
      emitAssistantInflightPush(null)
    })
    expect(result.current.items).toEqual([])

    // 高频 milestone / mark_read 推帧不触发 pending-decisions 冗余拉取；confirmation 推帧立即触发
    mode = 'ok'
    const callsBefore = fetcher.mock.calls.filter(([u]) => u === '/api/me/pending-decisions?status=pending').length
    await act(async () => {
      emitAssistantInflightPush({ type: 'sys.assistant_inflight', reason: 'milestone', jobId: 'job-1', updatedAt: Date.now() })
      emitAssistantInflightPush({ type: 'sys.assistant_inflight', reason: 'mark_read', jobId: 'job-1', updatedAt: Date.now() })
    })
    expect(fetcher.mock.calls.filter(([u]) => u === '/api/me/pending-decisions?status=pending').length).toBe(callsBefore)
    await act(async () => {
      emitAssistantInflightPush({ type: 'sys.assistant_inflight', reason: 'confirmation', jobId: 'job-1', updatedAt: Date.now() })
    })
    expect(fetcher.mock.calls.filter(([u]) => u === '/api/me/pending-decisions?status=pending').length).toBe(callsBefore + 1)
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
