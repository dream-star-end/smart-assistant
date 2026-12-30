import type {
  SystemActionDetail,
  SystemActionState,
  SystemActionSummary,
} from '@openclaude/protocol/systemActions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../authSession'
import { AuthEpochStaleError } from './http'
import {
  type SystemReceiptUiBindings,
  classifySystemReceiptOperation,
  createSystemActionsApi,
  createSystemReceiptObserver,
  isCompletedSystemActionReceipt,
  resolveSystemReceiptRefreshCategories,
} from './systemActionsApi'

const ACTION_ID_1 = '11111111-1111-4111-8111-111111111111'
const ACTION_ID_2 = '22222222-2222-4222-8222-222222222222'
const DEVICE_ID = 'a5be0795-e604-45ee-bd8b-a519324b5cf4'
const NONCE = 'n'.repeat(43)
const PREVIEW_HASH = 'a'.repeat(64)

function jsonReply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function baseDetail(overrides: Partial<SystemActionDetail> = {}): SystemActionDetail {
  return {
    id: ACTION_ID_1,
    operationId: 'preferences.update',
    title: '更改通知偏好',
    state: 'prepared',
    executor: 'master',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    expiresAt: Date.now() + 60_000,
    result: null,
    previewHash: PREVIEW_HASH,
    preview: {
      title: '更改通知偏好',
      description: '更新站内通知设置',
      scope: '当前账号',
      before: [],
      after: [],
      consequences: [],
      price: { kind: 'none', label: '无费用' },
      destructive: false,
    },
    ...overrides,
  }
}

function completedReceipt(overrides: Partial<SystemActionSummary> = {}): SystemActionSummary {
  return {
    id: ACTION_ID_1,
    operationId: 'preferences.update',
    title: '更改通知偏好',
    state: 'succeeded',
    executor: 'master',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    expiresAt: Date.now() + 60_000,
    result: { summary: '已更新', completion: 'done' },
    ...overrides,
  }
}

function createObserverHarness(overrides?: {
  getPreferencesSnapshot?: () => Promise<{ prefs: Record<string, unknown> }>
  getInboxUnreadCountSnapshot?: () => Promise<number>
  getSessionMetadataSnapshot?: (id: string) => Promise<{
    id: string
    title: string
    pinned: boolean
    updatedAt: number
  }>
  ui?: Partial<SystemReceiptUiBindings>
}) {
  const applyPreferences = vi.fn()
  const setTheme = vi.fn()
  const syncThemeFromServer = vi.fn().mockReturnValue(true)
  const applyInboxUnreadCount = vi.fn()
  const applySessionMetadata = vi.fn()
  const refreshSessions = vi.fn()
  const refreshProjects = vi.fn()
  const notifyPluginsChanged = vi.fn()

  const preferencesChanged = vi.fn()
  const inboxChanged = vi.fn()
  const sessionsChanged = vi.fn()
  const projectsChanged = vi.fn()
  const pluginsChanged = vi.fn()

  const getPreferencesSnapshot =
    overrides?.getPreferencesSnapshot ??
    vi.fn(async () => ({ prefs: { theme: 'dark', notify_email: false } }))
  const getInboxUnreadCountSnapshot = overrides?.getInboxUnreadCountSnapshot ?? vi.fn(async () => 4)
  const getSessionMetadataSnapshot =
    overrides?.getSessionMetadataSnapshot ??
    vi.fn(async (id: string) => ({
      id,
      title: '已重命名会话',
      pinned: true,
      updatedAt: 4_000,
    }))

  const ui: SystemReceiptUiBindings = {
    applyPreferences,
    setTheme,
    syncThemeFromServer,
    applyInboxUnreadCount,
    applySessionMetadata,
    refreshSessions,
    refreshProjects,
    notifyPluginsChanged,
    ...overrides?.ui,
  }

  const observer = createSystemReceiptObserver({
    getClient: async () => ({
      getPreferencesSnapshot,
      getInboxUnreadCountSnapshot,
      getSessionMetadataSnapshot,
    }),
    currentUi: () => ui,
    preferencesChanged,
    inboxChanged,
    sessionsChanged,
    projectsChanged,
    pluginsChanged,
  })

  // The API dispatches observer work without awaiting it. Wait for the actual
  // callbacks, including those which should be no-ops, not a wall-clock delay.
  const observed = vi.fn(observer)
  async function settleReceipts(count: number) {
    expect(observed).toHaveBeenCalledTimes(count)
    await Promise.all(observed.mock.results.map((result) => result.value))
  }

  return {
    observer: observed,
    settleReceipts,
    ui,
    getPreferencesSnapshot,
    getInboxUnreadCountSnapshot,
    getSessionMetadataSnapshot,
    preferencesChanged,
    inboxChanged,
    sessionsChanged,
    projectsChanged,
    pluginsChanged,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('W4 §6.4.4 single-tab deterministic refresh contract', () => {
  it('exports pure classification and completion predicates matching W4 semantics', () => {
    expect(classifySystemReceiptOperation('preferences.update')).toBe('preferences')
    expect(classifySystemReceiptOperation('plugins.toggle')).toBe('preferences')
    expect(classifySystemReceiptOperation('notifications.mark-read')).toBe('notifications')
    expect(classifySystemReceiptOperation('notifications.read-all')).toBe('notifications')
    expect(classifySystemReceiptOperation('sessions.metadata.update')).toBe('session_metadata')
    expect(classifySystemReceiptOperation('sessions.archive.update')).toBe('session_list')
    expect(classifySystemReceiptOperation('sessions.project.move')).toBe('session_list')
    expect(classifySystemReceiptOperation('sessions.model.update')).toBe('session_list')
    expect(classifySystemReceiptOperation('sessions.delete')).toBe('session_list')
    expect(classifySystemReceiptOperation('projects.create')).toBe('project')
    expect(classifySystemReceiptOperation('projects.update')).toBe('project')
    expect(classifySystemReceiptOperation('projects.restore')).toBe('project')
    expect(classifySystemReceiptOperation('projects.delete')).toBe('project')
    expect(classifySystemReceiptOperation('mcp.remote.create')).toBe('plugin')
    expect(classifySystemReceiptOperation('mcp.remote.update')).toBe('plugin')
    expect(classifySystemReceiptOperation('mcp.remote.toggle')).toBe('plugin')
    expect(classifySystemReceiptOperation('mcp.remote.delete')).toBe('plugin')
    expect(classifySystemReceiptOperation('devapi.keys.revoke')).toBe('devapi')
    expect(classifySystemReceiptOperation('devapi.keys.create')).toBe('devapi')
    expect(classifySystemReceiptOperation('admin.pools.flow-enable')).toBe('admin')
    expect(classifySystemReceiptOperation('admin.pools.antigravity-reverify')).toBe('admin')
    expect(classifySystemReceiptOperation('feedback.submit')).toBeNull()
    expect(classifySystemReceiptOperation('unknown.operation')).toBeNull()

    expect(
      resolveSystemReceiptRefreshCategories({
        operationId: 'brand.new.op',
        result: { summary: 'ok', completion: 'done', refreshCategories: ['skills', 'org', 'skills'] },
      }),
    ).toEqual(['skills', 'org'])
    expect(
      resolveSystemReceiptRefreshCategories({
        operationId: 'preferences.update',
        result: { summary: 'ok', completion: 'done', refreshCategories: [] },
      }),
    ).toEqual([])
    expect(
      resolveSystemReceiptRefreshCategories({
        operationId: 'devapi.keys.revoke',
        result: { summary: 'ok', completion: 'done' },
      }),
    ).toEqual(['devapi'])

    expect(
      isCompletedSystemActionReceipt({
        state: 'succeeded',
        result: { summary: 'ok', completion: 'done' },
      }),
    ).toBe(true)
    expect(
      isCompletedSystemActionReceipt({
        state: 'succeeded',
        result: { summary: 'accepted', completion: 'accepted' },
      }),
    ).toBe(false)
    expect(
      isCompletedSystemActionReceipt({
        state: 'succeeded',
        result: { summary: 'awaiting', completion: 'awaiting_user' },
      }),
    ).toBe(false)
    expect(isCompletedSystemActionReceipt({ state: 'succeeded', result: null })).toBe(false)
    expect(
      isCompletedSystemActionReceipt({
        state: 'unknown',
        result: { summary: 'done?', completion: 'done' },
      }),
    ).toBe(false)
  })

  it.each<SystemActionState>([
    'prepared',
    'approved_waiting_browser',
    'executing',
    'unknown',
    'failed',
    'denied',
    'expired',
  ])('never triggers completion refresh when receipt state is %s', async (nonCompletedState) => {
    const h = createObserverHarness()
    const ctx = { assertCurrent: vi.fn() }
    const receipts: SystemActionSummary[] = [
      completedReceipt({
        operationId: 'preferences.update',
        state: nonCompletedState,
        result:
          nonCompletedState === 'prepared' ||
          nonCompletedState === 'approved_waiting_browser' ||
          nonCompletedState === 'executing'
            ? null
            : { summary: '非完成态', completion: 'accepted' },
      }),
      completedReceipt({
        id: ACTION_ID_2,
        operationId: 'sessions.archive.update',
        state: nonCompletedState,
        result:
          nonCompletedState === 'prepared'
            ? null
            : { summary: '非完成态', completion: 'done', effectReference: 'session:s-1' },
      }),
    ]

    for (const receipt of receipts) {
      await h.observer(receipt, ctx)
    }

    expect(h.getPreferencesSnapshot).not.toHaveBeenCalled()
    expect(h.getInboxUnreadCountSnapshot).not.toHaveBeenCalled()
    expect(h.getSessionMetadataSnapshot).not.toHaveBeenCalled()
    expect(h.ui.applyPreferences).not.toHaveBeenCalled()
    expect(h.ui.refreshSessions).not.toHaveBeenCalled()
    expect(h.ui.refreshProjects).not.toHaveBeenCalled()
    expect(h.ui.notifyPluginsChanged).not.toHaveBeenCalled()
    expect(h.preferencesChanged).not.toHaveBeenCalled()
    expect(h.sessionsChanged).not.toHaveBeenCalled()
    expect(h.projectsChanged).not.toHaveBeenCalled()
    expect(h.pluginsChanged).not.toHaveBeenCalled()
    expect(h.inboxChanged).not.toHaveBeenCalled()
  })

  it.each(['accepted', 'awaiting_user'] as const)(
    'never triggers completion refresh for state=succeeded with completion=%s, and still refreshes once when completion=done arrives later',
    async (nonDoneCompletion) => {
      const h = createObserverHarness()
      const ctx = { assertCurrent: vi.fn() }

      await h.observer(
        completedReceipt({
          operationId: 'preferences.update',
          state: 'succeeded',
          result: { summary: '已受理', completion: nonDoneCompletion },
        }),
        ctx,
      )
      expect(h.getPreferencesSnapshot).not.toHaveBeenCalled()
      expect(h.preferencesChanged).not.toHaveBeenCalled()

      // Same actionId later completes with completion="done" -> must refresh once (was not poisoned by accepted)
      await h.observer(
        completedReceipt({
          operationId: 'preferences.update',
          state: 'succeeded',
          result: { summary: '已完成', completion: 'done' },
        }),
        ctx,
      )
      expect(h.getPreferencesSnapshot).toHaveBeenCalledTimes(1)
      expect(h.preferencesChanged).toHaveBeenCalledTimes(1)
    },
  )

  it('ignores succeeded receipts for operations without view bindings', async () => {
    const h = createObserverHarness()
    await h.observer(
      completedReceipt({
        operationId: 'feedback.submit',
        result: { summary: '已提交反馈', completion: 'done', effectReference: 'feedback:1' },
      }),
      { assertCurrent: () => {} },
    )

    expect(h.getPreferencesSnapshot).not.toHaveBeenCalled()
    expect(h.preferencesChanged).not.toHaveBeenCalled()
    expect(h.sessionsChanged).not.toHaveBeenCalled()
  })

  it('deduplicates repeated succeeded receipts sequentially and concurrently by actionId', async () => {
    let releaseSnapshot!: (v: { prefs: Record<string, unknown> }) => void
    let calls = 0
    const h = createObserverHarness({
      getPreferencesSnapshot: () => {
        calls += 1
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseSnapshot = resolve
          })
        }
        return Promise.resolve({ prefs: { theme: 'light' } })
      },
    })
    const ctx = { assertCurrent: () => {} }
    const receipt = completedReceipt({ id: ACTION_ID_1, operationId: 'preferences.update' })

    // Concurrent duplicate observations share a single in-flight refresh
    const p1 = h.observer(receipt, ctx)
    const p2 = h.observer(receipt, ctx)
    expect(p1).toBe(p2)
    await vi.waitFor(() => expect(releaseSnapshot).toBeTypeOf('function'))
    releaseSnapshot({ prefs: { theme: 'dark' } })
    await Promise.all([p1, p2])

    // Sequential duplicate observation after completion is a no-op
    await h.observer(receipt, ctx)

    expect(calls).toBe(1)
    expect(h.ui.applyPreferences).toHaveBeenCalledTimes(1)
    expect(h.preferencesChanged).toHaveBeenCalledTimes(1)

    // A distinct actionId for the same operationId triggers its own single refresh
    await h.observer(completedReceipt({ id: ACTION_ID_2, operationId: 'preferences.update' }), ctx)
    expect(calls).toBe(2)
    expect(h.ui.applyPreferences).toHaveBeenCalledTimes(2)
    expect(h.preferencesChanged).toHaveBeenCalledTimes(2)
  })

  it('deduplicates across confirm -> getResult -> getDetail end-to-end in createSystemActionsApi', async () => {
    const auth = createMemoryAuthSession(() => {}, 'access-token-1')
    const h = createObserverHarness()
    const onReceiptError = vi.fn()
    const client = createSystemActionsApi({
      auth,
      currentAuth: () => auth,
      deviceId: DEVICE_ID,
      onReceipt: h.observer,
      onReceiptError,
    })

    const d = baseDetail({ operationId: 'sessions.archive.update' })
    const succeeded = {
      ...d,
      state: 'succeeded',
      preview: null,
      result: { summary: '已归档', completion: 'done', effectReference: 'session:sess-100' },
    }

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonReply(d)) // getConfirmation -> getDetail (prepared: 0 refreshes)
      .mockResolvedValueOnce(jsonReply({ detail: d, nonce: NONCE })) // challenge
      .mockResolvedValueOnce(jsonReply(succeeded)) // confirm -> succeeded (1st refresh)
      .mockResolvedValueOnce(jsonReply(succeeded)) // getResult -> duplicate (0 extra)
      .mockResolvedValueOnce(jsonReply(succeeded)) // getDetail -> duplicate (0 extra)
    vi.stubGlobal('fetch', fetcher)

    const confirmation = await client.getConfirmation(ACTION_ID_1)
    expect(h.ui.refreshSessions).not.toHaveBeenCalled()

    const confirmed = await client.confirm(ACTION_ID_1, {
      nonce: confirmation.nonce,
      previewHash: confirmation.detail.previewHash,
    })
    expect(confirmed.state).toBe('succeeded')
    await vi.waitFor(() => expect(h.sessionsChanged).toHaveBeenCalledTimes(1))

    await client.getResult(ACTION_ID_1)
    await client.getDetail(ACTION_ID_1)
    await Promise.resolve()

    expect(h.ui.refreshSessions).toHaveBeenCalledTimes(1)
    expect(h.ui.refreshSessions).toHaveBeenCalledWith({
      operationId: 'sessions.archive.update',
      sessionId: 'sess-100',
    })
    expect(h.sessionsChanged).toHaveBeenCalledTimes(1)
    expect(onReceiptError).not.toHaveBeenCalled()
  })

  it('discards stale receipts on identity switch before and during async refresh with 0 refreshes', async () => {
    const h = createObserverHarness()
    const staleError = new AuthEpochStaleError()
    await expect(
      h.observer(completedReceipt({ operationId: 'preferences.update' }), {
        assertCurrent: () => {
          throw staleError
        },
      }),
    ).rejects.toThrow(AuthEpochStaleError)

    expect(h.getPreferencesSnapshot).not.toHaveBeenCalled()
    expect(h.ui.applyPreferences).not.toHaveBeenCalled()
    expect(h.preferencesChanged).not.toHaveBeenCalled()

    // Same actionId with a valid context later was NOT blocked by the rejected stale call
    await h.observer(completedReceipt({ operationId: 'preferences.update' }), {
      assertCurrent: () => {},
    })
    expect(h.getPreferencesSnapshot).toHaveBeenCalledTimes(1)
    expect(h.preferencesChanged).toHaveBeenCalledTimes(1)

    // End-to-end: identity switches while refreshProjects is in flight -> 0 revision bumps / follow-ups
    const auth = createMemoryAuthSession(() => {}, 'access-a')
    let currentSession: typeof auth | null = auth
    let releaseProjects!: () => void
    const projectPending = new Promise<void>((resolve) => {
      releaseProjects = resolve
    })
    const h2 = createObserverHarness({
      ui: {
        refreshProjects: vi.fn(() => projectPending),
      },
    })
    const onReceiptError = vi.fn()
    const client = createSystemActionsApi({
      auth,
      currentAuth: () => currentSession,
      deviceId: DEVICE_ID,
      onReceipt: h2.observer,
      onReceiptError,
    })

    const projectReceipt = completedReceipt({
      id: ACTION_ID_2,
      operationId: 'projects.delete',
      result: { summary: '已删除项目', completion: 'done', effectReference: 'project:p-9' },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => jsonReply(projectReceipt)),
    )

    const actual = await client.getResult(ACTION_ID_2)
    expect(actual.state).toBe('succeeded')
    await vi.waitFor(() => expect(h2.ui.refreshProjects).toHaveBeenCalledTimes(1))

    // Switch user/session while refreshProjects is in flight
    currentSession = null
    auth.beginIdentity()
    releaseProjects()
    await expect(h2.settleReceipts(1)).rejects.toThrow(AuthEpochStaleError)

    expect(h2.projectsChanged).not.toHaveBeenCalled()
    expect(h2.ui.refreshSessions).not.toHaveBeenCalled()
    expect(h2.sessionsChanged).not.toHaveBeenCalled()
    expect(onReceiptError).not.toHaveBeenCalled()
  })

  it('fault recovery: unknown (0 refreshes) -> reconcile/getResult succeeded (1 refresh) -> repeated observe (still 1)', async () => {
    const auth = createMemoryAuthSession(() => {}, 'access-recovery')
    const h = createObserverHarness()
    const client = createSystemActionsApi({
      auth,
      currentAuth: () => auth,
      deviceId: DEVICE_ID,
      onReceipt: h.observer,
    })

    const unknownDetail = baseDetail({
      id: ACTION_ID_1,
      operationId: 'notifications.read-all',
      state: 'unknown',
      preview: null,
      result: {
        summary: '执行结果待核对，请勿重复执行。',
        completion: 'accepted',
        code: 'RECONCILIATION_REQUIRED',
      },
    })
    const recoveredSummary: SystemActionSummary = {
      id: ACTION_ID_1,
      operationId: 'notifications.read-all',
      title: '全部标记已读',
      state: 'succeeded',
      executor: 'master',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_002_000,
      expiresAt: Date.now() + 60_000,
      result: { summary: '已全部标为已读', completion: 'done' },
    }

    const recoveredDetail: SystemActionDetail = {
      ...recoveredSummary,
      preview: null,
      previewHash: PREVIEW_HASH,
    }

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonReply(unknownDetail)) // getDetail -> unknown
      .mockResolvedValueOnce(jsonReply(unknownDetail)) // first reconcile -> still unknown
      .mockResolvedValueOnce(jsonReply(recoveredSummary)) // second reconcile -> succeeded/done (补刷 1 次)
      .mockResolvedValueOnce(jsonReply(recoveredSummary)) // getResult -> duplicate (0 extra)
      .mockResolvedValueOnce(jsonReply(recoveredDetail)) // getDetail -> duplicate (0 extra)
    vi.stubGlobal('fetch', fetcher)

    const initial = await client.getDetail(ACTION_ID_1)
    expect(initial.state).toBe('unknown')
    await h.settleReceipts(1)
    expect(h.getInboxUnreadCountSnapshot).not.toHaveBeenCalled()
    expect(h.inboxChanged).not.toHaveBeenCalled()

    const firstReconcile = await client.reconcile(ACTION_ID_1)
    expect(firstReconcile.state).toBe('unknown')
    await h.settleReceipts(2)
    expect(h.getInboxUnreadCountSnapshot).not.toHaveBeenCalled()
    expect(h.inboxChanged).not.toHaveBeenCalled()

    const secondReconcile = await client.reconcile(ACTION_ID_1)
    expect(secondReconcile.state).toBe('succeeded')
    await h.settleReceipts(3)
    expect(h.inboxChanged).toHaveBeenCalledTimes(1)
    expect(h.getInboxUnreadCountSnapshot).toHaveBeenCalledTimes(1)
    expect(h.ui.applyInboxUnreadCount).toHaveBeenCalledExactlyOnceWith(4)

    // Further getResult / getDetail observations must not re-refresh
    await client.getResult(ACTION_ID_1)
    await client.getDetail(ACTION_ID_1)
    await h.settleReceipts(5)
    expect(h.getInboxUnreadCountSnapshot).toHaveBeenCalledTimes(1)
    expect(h.inboxChanged).toHaveBeenCalledTimes(1)
  })

  it('fault recovery via getResult after unknown getDetail refreshes once', async () => {
    const auth = createMemoryAuthSession(() => {}, 'access-recovery-getresult')
    const h = createObserverHarness()
    const client = createSystemActionsApi({
      auth,
      currentAuth: () => auth,
      deviceId: DEVICE_ID,
      onReceipt: h.observer,
    })

    const unknownDetail = baseDetail({
      id: ACTION_ID_2,
      operationId: 'mcp.remote.toggle',
      state: 'unknown',
      preview: null,
      result: {
        summary: '执行结果待核对，请勿重复执行。',
        completion: 'accepted',
        code: 'EXECUTOR_LOST',
      },
    })
    const recoveredSummary: SystemActionSummary = {
      id: ACTION_ID_2,
      operationId: 'mcp.remote.toggle',
      title: '切换远程 MCP',
      state: 'succeeded',
      executor: 'master',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_002_000,
      expiresAt: Date.now() + 60_000,
      result: { summary: '已启用', completion: 'done', effectReference: 'remote-mcp:srv-9' },
    }

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonReply(unknownDetail))
      .mockResolvedValueOnce(jsonReply(recoveredSummary))
      .mockResolvedValueOnce(jsonReply(recoveredSummary))
    vi.stubGlobal('fetch', fetcher)

    await client.getDetail(ACTION_ID_2)
    await h.settleReceipts(1)
    expect(h.ui.notifyPluginsChanged).not.toHaveBeenCalled()
    expect(h.pluginsChanged).not.toHaveBeenCalled()

    await client.getResult(ACTION_ID_2)
    await h.settleReceipts(2)
    expect(h.pluginsChanged).toHaveBeenCalledTimes(1)
    expect(h.ui.notifyPluginsChanged).toHaveBeenCalledTimes(1)

    await client.getResult(ACTION_ID_2)
    await h.settleReceipts(3)
    expect(h.pluginsChanged).toHaveBeenCalledTimes(1)
  })
})
