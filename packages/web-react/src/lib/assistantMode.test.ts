import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from './authSession'
import {
  ASSISTANT_MODE_STORAGE_KEY,
  ASSISTANT_RETURN_TARGET_DRAFT,
  cancelAssistantWorker,
  clearAssistantReturnTarget,
  ensureAssistantPrimarySession,
  fetchAssistantInflight,
  fetchAssistantPrimarySession,
  markAssistantInboxRead,
  mergeSyncedSidebarSessions,
  readAssistantMode,
  readAssistantReturnTarget,
  setAssistantOrchestratorMode,
  subscribeAssistantMode,
  writeAssistantMode,
  writeAssistantReturnTarget,
} from './assistantMode'

afterEach(() => {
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
})
