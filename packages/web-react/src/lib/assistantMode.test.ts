import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from './authSession'
import {
  ASSISTANT_MODE_STORAGE_KEY,
  ASSISTANT_RETURN_TARGET_DRAFT,
  DEFAULT_ASSISTANT_PREFERENCES,
  cancelAssistantWorker,
  clearAssistantReturnTarget,
  deleteAssistantSchedule,
  ensureAssistantPrimarySession,
  fetchAssistantArtifacts,
  fetchAssistantInflight,
  fetchAssistantMetrics,
  fetchAssistantPendingDecisions,
  fetchAssistantPreferences,
  fetchAssistantPrimarySession,
  fetchAssistantSchedules,
  markAssistantInboxRead,
  mergeSyncedSidebarSessions,
  normalizeAssistantPreferences,
  patchAssistantSchedule,
  readAssistantMode,
  readAssistantReturnTarget,
  resetAssistantLearning,
  resolveAssistantConfirmation,
  resolveAssistantPendingDecision,
  setAssistantOrchestratorMode,
  steerAssistantWorker,
  subscribeAssistantMode,
  updateAssistantPreferences,
  writeAssistantMode,
  writeAssistantReturnTarget,
} from './assistantMode'
import {
  clearCachedAssistantPreferences,
  createAssistantDesktopNotifier,
  isWithinAssistantQuietHours,
} from './assistantDesktopNotify'
import { emitAssistantInflightPush, onAssistantInflightPush } from './assistantPush'

afterEach(() => {
  clearCachedAssistantPreferences()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.removeItem(ASSISTANT_MODE_STORAGE_KEY)
  sessionStorage.clear()
})

describe('个人助理偏好与网关契约', () => {
  it('默认关闭，跨标签同步，移除监听后不再改动', () => {
    expect(ASSISTANT_MODE_STORAGE_KEY).toBe('oc_v5_assistant_mode')
    expect(readAssistantMode()).toBe(false)
    writeAssistantMode(true)
    expect(readAssistantMode()).toBe(true)
    const update = vi.fn()
    const off = subscribeAssistantMode(update)
    const storage = (key: string, newValue: string | null) =>
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
    storage('unrelated', '1')
    storage(ASSISTANT_MODE_STORAGE_KEY, '1')
    storage(ASSISTANT_MODE_STORAGE_KEY, null)
    off()
    storage(ASSISTANT_MODE_STORAGE_KEY, '1')
    expect(update.mock.calls).toEqual([[true], [false]])
    writeAssistantMode(false)
    expect(readAssistantMode()).toBe(false)
  })

  it('returnTarget 按账号严格隔离，且拒绝写入助理主会话 ID', () => {
    expect(readAssistantReturnTarget('u1')).toBeNull()
    writeAssistantReturnTarget('web-normal-1', 'u1')
    writeAssistantReturnTarget(ASSISTANT_RETURN_TARGET_DRAFT, 'u2')
    expect(readAssistantReturnTarget('u1')).toBe('web-normal-1')
    expect(readAssistantReturnTarget('u2')).toBe(ASSISTANT_RETURN_TARGET_DRAFT)
    expect(readAssistantReturnTarget(undefined)).toBeNull()

    // 助理主会话 ID 不得覆盖正常返回目标
    writeAssistantReturnTarget('web-assistant-u1', 'u1')
    expect(readAssistantReturnTarget('u1')).toBe('web-normal-1')

    clearAssistantReturnTarget('u1')
    expect(readAssistantReturnTarget('u1')).toBeNull()
    expect(readAssistantReturnTarget('u2')).toBe(ASSISTANT_RETURN_TARGET_DRAFT)
  })

  it('存储拒绝时不抛错', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => writeAssistantMode(true)).not.toThrow()
    expect(() => writeAssistantReturnTarget('web-1', 'u1')).not.toThrow()
  })

  it('使用统一鉴权发送 primary-session、inflight、mark-read 与 cancel 请求', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const inflight = {
      ok: true,
      health: 'degraded',
      runningCount: 0,
      needsUserCount: 0,
      unreadCompletedCount: 0,
      items: [],
      updatedAt: 12,
    }
    const primary = {
      ok: true,
      sessionId: 'web-assistant-u1',
      agentId: 'main',
      title: '个人助理',
      mode: 'assistant_orchestrator',
      created: false,
    }
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/assistant/primary-session') return Response.json(primary)
      if (path === '/api/assistant/inbox/mark-read') return Response.json({ ok: true, markedCount: 1 })
      if (path === '/api/assistant/inflight') return Response.json(inflight)
      return Response.json({ ok: true, method: init?.method ?? 'GET' })
    })
    vi.stubGlobal('fetch', fetcher)

    expect(await fetchAssistantPrimarySession(auth)).toEqual(primary)
    expect(await ensureAssistantPrimarySession(auth)).toEqual(primary)
    expect(await fetchAssistantInflight(auth)).toEqual(inflight)
    expect(await markAssistantInboxRead(auth, { jobId: 'job-1' })).toEqual({ ok: true, markedCount: 1 })
    expect(await markAssistantInboxRead(auth, { all: true })).toEqual({ ok: true, markedCount: 1 })
    await cancelAssistantWorker(auth, 'job-1', 'web-1')
    await cancelAssistantWorker(auth, 'job-2')
    await setAssistantOrchestratorMode(auth, 'web-1', true)

    expect(fetcher.mock.calls.map(([path, init]) => [init?.method ?? 'GET', path, init?.body])).toEqual([
      ['GET', '/api/assistant/primary-session', undefined],
      ['POST', '/api/assistant/primary-session', '{}'],
      ['GET', '/api/assistant/inflight', undefined],
      ['POST', '/api/assistant/inbox/mark-read', '{"jobId":"job-1"}'],
      ['POST', '/api/assistant/inbox/mark-read', '{"all":true}'],
      ['POST', '/api/assistant/workers/job-1/cancel', '{"parentSessionId":"web-1"}'],
      ['POST', '/api/assistant/workers/job-2/cancel', '{}'],
      ['POST', '/api/assistant/sessions/web-1/orchestrator-mode', '{"enabled":true}'],
    ])
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.credentials).toBe('include')
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-token' })
      if (init?.body) expect(init.headers).toMatchObject({ 'content-type': 'application/json' })
    }
  })

  it('Phase 3A: steer、confirm_light、pendingDecisions 404 静默、503 上报与 WS push 桥接', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    let pendingStatus = 200
    const fetcher = vi.fn(async (path: string) => {
      if (path === '/api/me/pending-decisions?status=pending') {
        if (pendingStatus !== 200) {
          return new Response(JSON.stringify({ error: 'unavailable' }), {
            status: pendingStatus,
            headers: { 'content-type': 'application/json' },
          })
        }
        return Response.json({
          items: [
            {
              id: 'connector_write:c1',
              source: 'connector_write',
              sourceId: 'c1',
              sessionId: 'web-assistant-u1',
              title: '发布飞书消息',
              summary: '确认发送给研发群',
              riskLevel: 'medium',
              status: 'pending',
              metadata: {},
              createdAt: '2026-12-13T00:00:00Z',
              expiresAt: null,
              allowedActions: ['approve', 'deny'],
            },
            {
              id: 'connector_write:c2',
              source: 'connector_write',
              sourceId: 'c2',
              sessionId: null,
              title: '已完成项',
              summary: '已处理',
              riskLevel: 'low',
              status: 'approved',
              metadata: {},
              createdAt: '2026-12-13T00:00:00Z',
              expiresAt: null,
              allowedActions: ['approve', 'deny'],
            },
          ],
        })
      }
      if (path.endsWith('/steer')) {
        return Response.json({
          ok: true,
          mode: 'native_steer',
          jobId: 'job-1',
          agentId: 'research-assistant',
          status: 'running',
          message: 'steered',
        })
      }
      if (path.endsWith('/confirmations/conf-b1/resolve')) {
        return Response.json({ ok: true, confirmationId: 'conf-b1', action: 'confirm_light' })
      }
      return Response.json({
        id: 'connector_write:c1',
        source: 'connector_write',
        sourceId: 'c1',
        decision: 'approve',
        status: 'approved',
      })
    })
    vi.stubGlobal('fetch', fetcher)

    await steerAssistantWorker(auth, 'job-1', '顺便加上价格对比', 'web-assistant-u1')
    await resolveAssistantConfirmation(auth, 'conf-b1', 'confirm_light')
    const pending = await fetchAssistantPendingDecisions(auth)
    expect(pending.map((p) => p.id)).toEqual(['connector_write:c1'])

    pendingStatus = 404
    expect(await fetchAssistantPendingDecisions(auth)).toEqual([])
    pendingStatus = 503
    await expect(fetchAssistantPendingDecisions(auth)).rejects.toMatchObject({ status: 503 })

    await resolveAssistantPendingDecision(auth, 'connector_write:c1', 'approve')
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/workers/job-1/steer',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: '顺便加上价格对比', parentSessionId: 'web-assistant-u1' }),
      }),
    )
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/confirmations/conf-b1/resolve',
      expect.objectContaining({ method: 'POST', body: '{"action":"confirm_light"}' }),
    )
    expect(fetcher).toHaveBeenCalledWith(
      '/api/me/pending-decisions/connector_write%3Ac1/resolve',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"decision":"approve"'),
      }),
    )

    // WS push CustomEvent 桥接
    const seen: Array<unknown> = []
    const off = onAssistantInflightPush((detail) => seen.push(detail.frame))
    emitAssistantInflightPush({ type: 'sys.assistant_inflight', reason: 'worker_steered', jobId: 'job-1', updatedAt: 100 })
    emitAssistantInflightPush(null)
    off()
    emitAssistantInflightPush(null)
    expect(seen).toEqual([
      { type: 'sys.assistant_inflight', reason: 'worker_steered', jobId: 'job-1', updatedAt: 100 },
      null,
    ])
  })

  it('系统操作刷新会话列表时过滤跳过专属助理主会话 web-assistant-*，防止泄漏进普通侧栏', () => {
    const cur = [
      {
        id: 'web-eng-1',
        title: '旧标题',
        ownerUserId: 'u3',
        updatedAt: '2026-12-12T00:00:00.000Z',
        messageCount: 3,
      },
      {
        id: 'web-assistant-stale',
        title: '残留主会话',
        ownerUserId: 'u3',
        updatedAt: '2026-12-12T10:00:00.000Z',
        messageCount: 5,
      },
    ]
    const incoming = [
      {
        id: 'web-eng-1',
        agentId: 'main',
        title: '重命名后的工程会话',
        createdAt: Date.parse('2026-12-13T00:00:00.000Z'),
        lastAt: Date.parse('2026-12-13T01:00:00.000Z'),
        updatedAt: Date.parse('2026-12-13T01:00:00.000Z'),
        messageCount: 4,
        pinned: true,
      },
      {
        id: 'web-assistant-u3',
        agentId: 'main',
        title: '个人助理',
        createdAt: Date.parse('2026-12-13T00:00:00.000Z'),
        lastAt: Date.parse('2026-12-13T02:00:00.000Z'),
        updatedAt: Date.parse('2026-12-13T02:00:00.000Z'),
        messageCount: 9,
        pinned: false,
      },
      {
        id: 'web-eng-2',
        agentId: 'main',
        title: '新增普通会话',
        createdAt: Date.parse('2026-12-13T01:00:00.000Z'),
        lastAt: Date.parse('2026-12-13T01:30:00.000Z'),
        updatedAt: Date.parse('2026-12-13T01:30:00.000Z'),
        messageCount: 1,
        pinned: false,
      },
    ]

    const merged = mergeSyncedSidebarSessions(cur, incoming, 'u3')
    expect(merged.map((s) => s.id)).toEqual(['web-eng-2', 'web-eng-1'])
    expect(merged.find((s) => s.id === 'web-eng-1')?.title).toBe('重命名后的工程会话')
    expect(merged.find((s) => s.id === 'web-eng-1')?.pinned).toBe(true)
    expect(merged.some((s) => s.id.startsWith('web-assistant-'))).toBe(false)
  })

  it('Phase 3B: 偏好默认合并包含 chatAppsSyncEnabled，日程接口走统一鉴权路由', async () => {
    expect(DEFAULT_ASSISTANT_PREFERENCES.chatAppsSyncEnabled).toBe(false)
    expect(normalizeAssistantPreferences({ quietHoursEnabled: true })).toEqual({
      ...DEFAULT_ASSISTANT_PREFERENCES,
      quietHoursEnabled: true,
      chatAppsSyncEnabled: false,
    })
    expect(normalizeAssistantPreferences({ chatAppsSyncEnabled: true }).chatAppsSyncEnabled).toBe(true)

    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const scheduleItem = {
      id: 'rem/1',
      label: '每日早报',
      schedule: '0 9 * * *',
      enabled: true,
      oneshot: false,
      isOriginSession: true,
    }
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/assistant/preferences' && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body ?? '{}'))
        return Response.json({
          ok: true,
          preferences: {
            defaultNotifyPolicy: 'immediate',
            quietHoursEnabled: false,
            quietHoursStart: '23:00',
            quietHoursEnd: '08:00',
            timezoneOffsetMinutes: 480,
            budgetNoticeEnabled: true,
            ...patch,
            updatedAt: 200,
          },
        })
      }
      if (path === '/api/assistant/preferences') {
        return Response.json({
          ok: true,
          preferences: {
            defaultNotifyPolicy: 'immediate',
            quietHoursEnabled: false,
            quietHoursStart: '23:00',
            quietHoursEnd: '08:00',
            timezoneOffsetMinutes: 480,
            budgetNoticeEnabled: true,
            updatedAt: 100,
          },
        })
      }
      if (path === '/api/assistant/schedules') {
        return Response.json({ ok: true, items: [scheduleItem] })
      }
      if (path === '/api/assistant/schedules/rem%2F1' && init?.method === 'PATCH') {
        return Response.json({ ok: true, item: { ...scheduleItem, enabled: false } })
      }
      if (path === '/api/assistant/schedules/rem%2F1' && init?.method === 'DELETE') {
        return Response.json({ ok: true, deletedId: 'rem/1' })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetcher)

    const fetchedPrefs = await fetchAssistantPreferences(auth)
    expect(fetchedPrefs.preferences.chatAppsSyncEnabled).toBe(false)

    const updatedPrefs = await updateAssistantPreferences(auth, { chatAppsSyncEnabled: true })
    expect(updatedPrefs.preferences.chatAppsSyncEnabled).toBe(true)

    const schedules = await fetchAssistantSchedules(auth)
    expect(schedules.items).toEqual([scheduleItem])

    const patched = await patchAssistantSchedule(auth, 'rem/1', { enabled: false })
    expect(patched.item?.enabled).toBe(false)

    const deleted = await deleteAssistantSchedule(auth, 'rem/1')
    expect(deleted.deletedId).toBe('rem/1')

    expect(fetcher.mock.calls.map(([path, init]) => [init?.method ?? 'GET', path, init?.body])).toEqual([
      ['GET', '/api/assistant/preferences', undefined],
      ['PUT', '/api/assistant/preferences', '{"chatAppsSyncEnabled":true}'],
      ['GET', '/api/assistant/schedules', undefined],
      ['PATCH', '/api/assistant/schedules/rem%2F1', '{"enabled":false}'],
      ['DELETE', '/api/assistant/schedules/rem%2F1', undefined],
    ])
  })

  it('Phase 3B Batch 2: 偏好含 adaptiveRoutingEnabled/desktopNotificationsEnabled，新增 artifacts/metrics/reset-learning 客户端', async () => {
    expect(DEFAULT_ASSISTANT_PREFERENCES.adaptiveRoutingEnabled).toBe(true)
    expect(DEFAULT_ASSISTANT_PREFERENCES.desktopNotificationsEnabled).toBe(false)
    expect(normalizeAssistantPreferences({ adaptiveRoutingEnabled: false }).adaptiveRoutingEnabled).toBe(false)
    expect(normalizeAssistantPreferences({}).adaptiveRoutingEnabled).toBe(true)
    expect(
      normalizeAssistantPreferences({ desktopNotificationsEnabled: true }).desktopNotificationsEnabled,
    ).toBe(true)

    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const artifactItem = {
      path: '/home/agent/.openclaude/generated/report.md',
      name: 'report.md',
      kind: 'markdown' as const,
      jobId: 'job-9',
      taskTitle: '竞品调研',
      createdAt: 1_700_000_000_000,
    }
    const learningSummary = {
      enabled: true,
      lightPreferenceCount: 2,
      escalateRetryCount: 0,
      cancelledCount: 1,
      completed7dCount: 5,
      hintSummary: '用户近期偏好轻量快速执行',
      resetAt: null,
    }
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/assistant/artifacts')) {
        return Response.json({ ok: true, items: [artifactItem], total: 1 })
      }
      if (path.startsWith('/api/assistant/metrics')) {
        return Response.json({
          ok: true,
          windowHours: 168,
          counts: {
            dispatches: 6,
            confirmationsRequested: 2,
            confirmationsApproved: 2,
            confirmationsCancelled: 0,
            completed: 5,
            failed: 0,
            cancelled: 1,
            retries: 0,
          },
          avgDurationMs: 12000,
          learning: learningSummary,
          updatedAt: 1_700_000_000_000,
        })
      }
      if (path === '/api/assistant/preferences/reset-learning' && init?.method === 'POST') {
        return Response.json({
          ok: true,
          learning: { ...learningSummary, lightPreferenceCount: 0, hintSummary: null, resetAt: 12345 },
        })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetcher)

    const allArtifacts = await fetchAssistantArtifacts(auth)
    expect(allArtifacts.items).toEqual([artifactItem])
    await fetchAssistantArtifacts(auth, { kind: 'image', limit: 15 })
    const metrics = await fetchAssistantMetrics(auth)
    expect(metrics.learning?.completed7dCount).toBe(5)
    const reset = await resetAssistantLearning(auth)
    expect(reset.learning.lightPreferenceCount).toBe(0)

    expect(fetcher.mock.calls.map(([path, init]) => [init?.method ?? 'GET', path, init?.body])).toEqual([
      ['GET', '/api/assistant/artifacts', undefined],
      ['GET', '/api/assistant/artifacts?kind=image&limit=15', undefined],
      ['GET', '/api/assistant/metrics?windowHours=168', undefined],
      ['POST', '/api/assistant/preferences/reset-learning', '{}'],
    ])
  })

  it('Phase 3B-5: 本地免打扰时段判断与后台原生通知触发/去重/抑制/点击聚焦', () => {
    const basePrefs = {
      ...DEFAULT_ASSISTANT_PREFERENCES,
      quietHoursEnabled: true,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480, // UTC+8
      desktopNotificationsEnabled: true,
    }
    const nightUtcMs = Date.UTC(2026, 11, 13, 15, 30, 0) // 23:30 UTC+8
    const earlyMorningUtcMs = Date.UTC(2026, 11, 13, 23, 30, 0) // 07:30 UTC+8
    const dayUtcMs = Date.UTC(2026, 11, 13, 2, 30, 0) // 10:30 UTC+8
    expect(isWithinAssistantQuietHours(basePrefs, nightUtcMs)).toBe(true)
    expect(isWithinAssistantQuietHours(basePrefs, earlyMorningUtcMs)).toBe(true)
    expect(isWithinAssistantQuietHours(basePrefs, dayUtcMs)).toBe(false)
    expect(isWithinAssistantQuietHours({ ...basePrefs, quietHoursEnabled: false }, nightUtcMs)).toBe(false)
    expect(
      isWithinAssistantQuietHours(
        { ...basePrefs, quietHoursStart: '12:00', quietHoursEnd: '14:00' },
        Date.UTC(2026, 11, 13, 5, 0, 0), // 13:00 UTC+8
      ),
    ).toBe(true)

    let hidden = true
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    })
    const created: Array<{ title: string; body?: string; close: ReturnType<typeof vi.fn>; onclick: (() => void) | null }> = []
    class MockNotification {
      static permission: NotificationPermission = 'granted'
      title: string
      body?: string
      onclick: (() => void) | null = null
      close = vi.fn()
      constructor(title: string, options?: NotificationOptions) {
        this.title = title
        this.body = options?.body
        created.push(this)
      }
    }
    vi.stubGlobal('Notification', MockNotification)
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})

    const notifier = createAssistantDesktopNotifier()
    const callbackFrame = {
      type: 'sys.assistant_inflight' as const,
      reason: 'callback',
      jobId: 'job-1',
      updatedAt: dayUtcMs,
    }

    const items = [{ id: 'job-1', jobId: 'job-1', kind: 'worker', state: 'completed', title: '报告',
      agentId: 'main', liveHint: '', startedAt: dayUtcMs, updatedAt: dayUtcMs }] as const
    // 免打扰时段抑制
    expect(notifier.notify(callbackFrame, basePrefs, { items, nowMs: nightUtcMs })).toBe(false)
    expect(created).toHaveLength(0)

    // 前台标签页不打扰
    hidden = false
    expect(notifier.notify(callbackFrame, basePrefs, { items, nowMs: dayUtcMs })).toBe(false)
    expect(created).toHaveLength(0)

    // 后台非免打扰触发 + 同 jobId+reason 去重
    hidden = true
    expect(notifier.notify(callbackFrame, basePrefs, { items, nowMs: dayUtcMs })).toBe(true)
    expect(notifier.notify(callbackFrame, basePrefs, { items, nowMs: dayUtcMs })).toBe(false)
    expect(created).toHaveLength(1)
    expect(created[0]!.title).toContain('任务已完成')

    // 点击通知聚焦窗口并关闭通知
    created[0]!.onclick?.()
    expect(focusSpy).toHaveBeenCalledOnce()
    expect(created[0]!.close).toHaveBeenCalledOnce()

    // 非 callback/confirmation 原因不发通知
    expect(
      notifier.notify(
        { type: 'sys.assistant_inflight', reason: 'milestone', jobId: 'job-2', updatedAt: dayUtcMs },
        basePrefs,
        { nowMs: dayUtcMs },
      ),
    ).toBe(false)
    expect(created).toHaveLength(1)
  })
})
