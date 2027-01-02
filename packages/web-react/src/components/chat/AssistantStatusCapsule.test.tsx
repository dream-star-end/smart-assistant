import '@testing-library/jest-dom/vitest'
import type { AssistantArtifactRef, AssistantInflightItem } from '@openclaude/protocol/browser'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as apiModule from '../../lib/api'
import { chatAppsApi, type AppBinding } from '../../lib/api/chatApps'
import { createMemoryAuthSession } from '../../lib/authSession'
import { clearCachedAssistantPreferences } from '../../lib/assistantDesktopNotify'
import type { AssistantPendingDecisionItem } from '../../lib/assistantMode'
import { notifyLiveBrowserHandback } from '../../lib/chat/inspectorState'
import { AssistantArtifactModal } from './AssistantArtifactModal'
import { AssistantBrowserTakeoverModal } from './AssistantBrowserTakeoverModal'
import { AssistantConfirmationBanner } from './AssistantConfirmationBanner'
import { AssistantEmptyState } from './AssistantEmptyState'
import { AssistantStatusCapsule, formatElapsed } from './AssistantStatusCapsule'
import { MediaSignProvider } from './media'

afterEach(() => {
  cleanup()
  clearCachedAssistantPreferences()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const task: AssistantInflightItem = {
  id: 'job-1',
  kind: 'worker',
  jobId: 'job-1',
  parentSessionId: 'web-1',
  agentId: 'main',
  title: '竞品调研',
  state: 'running',
  phase: '正在对比三款产品的定价',
  liveHint: '已整理三款产品',
  routeSummary: '由研究助理跟进',
  startedAt: 100_000,
  updatedAt: 105_000,
}

function props() {
  return {
    health: 'ok' as const,
    items: [task],
    runningCount: 1,
    needsUserCount: 0,
    unreadCompletedCount: 0,
    onView: vi.fn(),
    cancelWorker: vi.fn().mockResolvedValue(true),
    markRead: vi.fn().mockResolvedValue(true),
    markAllRead: vi.fn().mockResolvedValue(true),
    refresh: vi.fn(),
  }
}

describe('个人助理微状态胶囊与欢迎态', () => {
  it('空闲时不占位，已读历史不让胶囊常驻', () => {
    const view = render(<AssistantStatusCapsule {...props()} items={[]} runningCount={0} />)
    expect(view.container).toBeEmptyDOMElement()
    view.rerender(
      <AssistantStatusCapsule
        {...props()}
        items={[{ ...task, state: 'completed', unread: false, completedAt: 145_000 }]}
        runningCount={0}
        unreadCompletedCount={0}
      />,
    )
    expect(view.container).toBeEmptyDOMElement()
  })

  it('进行中显示呼吸点、实时 1s 计时（不可见暂停）、优先中文阶段并过滤原始命令噪音', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(112_000)
    let hidden = false
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    })

    const p = props()
    render(
      <AssistantStatusCapsule
        {...p}
        items={[
          {
            ...task,
            phase: 'env SECRET=1 ls -la',
            liveHint: '正在汇总三款产品差异',
          },
        ]}
      />,
    )

    const trigger = screen.getByTestId('assistant-status-capsule')
    expect(trigger.querySelector('.oc-status-breathe')).not.toBeNull()
    expect(screen.getByTestId('assistant-capsule-pill')).toHaveClass('overflow-hidden')
    expect(screen.getByTestId('assistant-capsule-elapsed')).toHaveClass('hidden', 'min-[360px]:inline')
    expect(trigger).toHaveTextContent('后台处理中（1）')
    expect(trigger).toHaveTextContent('12s')
    expect(trigger).toHaveTextContent('正在汇总三款产品差异')
    expect(trigger).not.toHaveTextContent('env SECRET=1')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(screen.getByTestId('assistant-capsule-elapsed')).toHaveTextContent('14s')

    // 页面不可见时暂停计时
    hidden = true
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(screen.getByTestId('assistant-capsule-elapsed')).toHaveTextContent('14s')

    // 恢复可见立即校准
    hidden = false
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByTestId('assistant-capsule-elapsed')).toHaveTextContent('19s')

    await act(async () => {
      fireEvent.click(trigger)
      await vi.dynamicImportSettled()
    })
    const dialog = screen.getByRole('dialog', { name: '后台任务' })
    expect(dialog).toHaveClass('oc-surface-popover', 'z-[var(--z-popover-portal)]')
    expect(within(dialog).getByText('正在汇总三款产品差异')).toBeVisible()
    for (const button of screen.getAllByRole('button')) expect(button).toHaveAttribute('data-product-control')

    fireEvent.click(within(dialog).getByRole('button', { name: '查看详情' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '停止' }))
    expect(p.cancelWorker).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '继续处理' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '停止' }))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '确认停止' }))
    })
    expect(p.cancelWorker).toHaveBeenCalledWith('job-1', 'web-1')
    fireEvent.click(within(dialog).getByRole('button', { name: '查看' }))
    expect(p.onView).toHaveBeenCalledWith('web-1')
  })

  it('仅有审批时入口可见数量，任务和成果保留各自状态，不重复加载或误报空闲', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const project = {
      id: 'taskboard:A@v7', source: 'taskboard', sourceId: 'A@v7', title: '核对季度报表',
      summary: '本次要核对存量', userId: '42', sessionId: null, status: 'pending',
      riskLevel: 'low', metadata: {}, createdAt: '2026-12-17T00:00:00Z', expiresAt: null,
      allowedActions: ['approve', 'deny'],
    }
    const fetcher = vi.fn(async (url: string) =>
      url.startsWith('/api/me/pending-decisions')
        ? Response.json({ items: [project, { ...project, id: 'taskboard:B@v3', allowedActions: ['deny'] }] })
        : Response.json({ ok: true, items: [], total: 0 }),
    )
    vi.stubGlobal('fetch', fetcher)
    render(<AssistantStatusCapsule {...props()} auth={auth} items={[]} runningCount={0} />)
    fireEvent.click(await screen.findByRole('button', { name: /项目待确认（1）/ }))
    const queue = await screen.findByTestId('assistant-decision-queue')
    expect(screen.queryByText('暂无进行中的任务')).toBeNull()
    fireEvent.click(within(queue).getByRole('button', { name: /项目待确认/ }))
    fireEvent.click(within(queue).getByRole('button', { name: project.title }))
    expect(screen.getByText(project.summary)).toBeVisible()
    const pane = screen.getByTestId('assistant-task-pane')
    fireEvent.click(screen.getByTestId('assistant-drawer-tab-artifacts'))
    expect(pane).not.toBeVisible()
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
    expect(await screen.findByTestId('assistant-artifacts-empty')).toBeVisible()
    fireEvent.click(screen.getByTestId('assistant-artifacts-filter-image'))
    fireEvent.click(screen.getByTestId('assistant-drawer-tab-tasks'))
    expect(screen.getByTestId('assistant-task-pane')).toBe(pane)
    expect(screen.getByText(project.summary)).toBeVisible()
    fireEvent.click(screen.getByTestId('assistant-drawer-tab-artifacts'))
    expect(screen.getByTestId('assistant-artifacts-filter-image')).toHaveAttribute('aria-pressed', 'true')
    expect(fetcher.mock.calls.filter(([url]) => url.startsWith('/api/assistant/artifacts'))).toHaveLength(1)
    expect(fetcher.mock.calls.filter(([url]) => url.startsWith('/api/me/pending-decisions'))).toHaveLength(1)
  })

  it('打开才读自主权限，按真实状态分组，不把工作路径或未完成任务当成果', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    let autonomy = { mode: 'high', paused: false, expiresAt: Date.now() + 120_000 }
    const fetcher = vi.fn(async (url: string) => url === '/api/assistant/preferences'
      ? Response.json({ ok: true, preferences: { autonomy } })
      : Response.json({ ok: true, items: [] }))
    vi.stubGlobal('fetch', fetcher)
    const tasks = [
      { ...task, title: 'Work ONLY in /home/agent/workspace/check', phase: '处理中', liveHint: '正在核实交付' },
      { ...task, id: 'need', state: 'needs_user' as const, title: '对外发信' },
      { ...task, id: 'done', state: 'completed' as const, title: '月报' },
      { ...task, id: 'fail', state: 'failed' as const, title: '检查发票' },
    ]
    render(<AssistantStatusCapsule {...props()} auth={auth} items={tasks} needsUserCount={1} />)
    // Only the shared decision feed is allowed before open; settings and schedules remain lazy.
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/me/pending-decisions?status=pending'])
    const trigger = screen.getByTestId('assistant-status-capsule')
    fireEvent.click(trigger)
    expect(await screen.findByText('高度自主')).toBeVisible()
    const dialog = screen.getByRole('dialog', { name: '后台任务' })
    expect(dialog).not.toHaveTextContent(/Work ONLY|workspace/)
    expect(screen.getByTestId('assistant-group-attention')).toHaveTextContent('对外发信')
    expect(screen.getByTestId('assistant-group-active')).toHaveTextContent('正在核实交付')
    expect(screen.getByTestId('assistant-group-incomplete')).toHaveTextContent('检查发票')
    expect(screen.getByTestId('assistant-group-completed')).not.toHaveTextContent('检查发票')
    expect(screen.getByTestId('assistant-group-completed')).toHaveTextContent('月报')
    fireEvent.click(screen.getByLabelText('收起面板'))
    expect(screen.queryByRole('dialog')).toBeNull()
    autonomy = { ...autonomy, paused: true }
    fireEvent.click(trigger)
    expect(await screen.findByText('托管已暂停')).toBeVisible()
    fireEvent.click(screen.getByLabelText('收起面板'))
    autonomy = { ...autonomy, paused: false, expiresAt: Date.now() - 1 }
    fireEvent.click(trigger)
    expect(await screen.findByText('授权已到期')).toBeVisible()
    expect(screen.queryByText('高度自主')).toBeNull()
  })

  it('未读完成抽屉展示摘要、定格耗时、知道了、查看产出与全部已读', async () => {
    const p = props()
    const completedItem: AssistantInflightItem = {
      ...task,
      id: 'job-done',
      jobId: 'job-done',
      sessionId: 'web-worker-done',
      title: '市场周报整理',
      state: 'completed',
      unread: true,
      resultSummary: '已提炼 4 项核心趋势并生成清单',
      startedAt: 100_000,
      completedAt: 185_000,
      updatedAt: 185_000,
    }
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={0}
        unreadCompletedCount={1}
        items={[completedItem]}
      />,
    )

    const trigger = screen.getByTestId('assistant-status-capsule')
    expect(trigger).toHaveTextContent('已完成（1）')
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    expect(within(dialog).getByText('已提炼 4 项核心趋势并生成清单')).toBeVisible()
    expect(within(dialog).getByTestId('assistant-task-elapsed-job-done')).toHaveTextContent('1m 25s')

    fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }))
    expect(p.markRead).toHaveBeenCalledWith('job-done')

    fireEvent.click(within(dialog).getByRole('button', { name: '查看产出' }))
    expect(p.markRead).toHaveBeenCalledTimes(2)
    expect(p.onView).toHaveBeenCalledWith('web-worker-done')

    fireEvent.click(within(dialog).getByTestId('assistant-mark-all-read'))
    expect(p.markAllRead).toHaveBeenCalledOnce()
  })

  it('待确认琥珀色置顶、展示风险提示并支持一键去处理；终态不提供停止', async () => {
    const p = props()
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={0}
        needsUserCount={1}
        items={[
          { ...task, id: 'done-1', state: 'completed', unread: false, completedAt: 120_000 },
          {
            ...task,
            id: 'need-1',
            jobId: 'need-1',
            state: 'needs_user',
            kind: 'managed_session',
            sessionId: 'web-target',
            needsUserReason: '需要你确认是否发送邮件给客户',
            riskAlert: true,
            unread: true,
          },
          { ...task, id: 'fail-1', state: 'failed', unread: false },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /待你确认/ }))
    const dialog = await screen.findByRole('dialog')
    const rows = within(dialog).getAllByRole('listitem')
    // 待确认必须置顶在第一位
    expect(rows[0]).toHaveAttribute('data-testid', 'assistant-task-row-need-1')
    expect(within(rows[0]!).getByText('需要你确认是否发送邮件给客户')).toBeVisible()
    expect(within(rows[0]!).getByText('涉及重要操作，请先确认')).toBeVisible()
    expect(within(dialog).queryByRole('button', { name: '停止' })).toBeNull()

    fireEvent.click(within(rows[0]!).getByRole('button', { name: '去处理' }))
    expect(p.markRead).toHaveBeenCalledWith('need-1')
    expect(p.onView).toHaveBeenCalledWith('web-target')
  })

  it('仅有主会话 web-assistant-* 而无独立子会话时，抽屉内展开详情/标已读且绝不调用 onView 踢出助理模式', async () => {
    const p = props()
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={1}
        needsUserCount={1}
        unreadCompletedCount={1}
        items={[
          {
            ...task,
            id: 'primary-need',
            jobId: 'primary-need',
            parentSessionId: 'web-assistant-u3',
            sessionId: undefined,
            title: '主会话确认事项',
            state: 'needs_user',
            needsUserReason: '需要确认出发日期\n备选：下周二或周三',
            riskAlert: true,
            unread: true,
          },
          {
            ...task,
            id: 'primary-run',
            jobId: 'primary-run',
            parentSessionId: 'web-assistant-u3',
            sessionId: undefined,
            title: '主会话后台检索',
            state: 'running',
            phase: '正在整理报价\nenv SECRET=1 ls\n第二行进度说明',
          },
          {
            ...task,
            id: 'primary-done',
            jobId: 'primary-done',
            parentSessionId: 'web-assistant-u3',
            sessionId: undefined,
            title: '主会话总结完成',
            state: 'completed',
            unread: true,
            resultSummary: '第一条核心结论\n第二条行动建议',
            startedAt: 100_000,
            completedAt: 132_000,
            updatedAt: 132_000,
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })

    // 均无独立子会话，绝不出现会踢出助理模式的跳转按钮
    expect(within(dialog).queryByRole('button', { name: '去处理' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: '查看产出' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: '查看' })).toBeNull()

    // 待确认主会话条目：点「查看详情」抽屉内展开并标已读，不调 onView
    const needRow = within(dialog).getByTestId('assistant-task-row-primary-need')
    fireEvent.click(within(needRow).getByRole('button', { name: '查看详情' }))
    const needDetail = within(needRow).getByTestId('assistant-task-detail-primary-need')
    expect(needDetail).toHaveTextContent('备选：下周二或周三')
    expect(needDetail).toHaveTextContent('无需离开助理模式')
    expect(p.markRead).toHaveBeenCalledWith('primary-need')

    // 运行中主会话条目：点「查看详情」抽屉内展开多行且过滤噪音，不调 onView
    const runRow = within(dialog).getByTestId('assistant-task-row-primary-run')
    fireEvent.click(within(runRow).getByRole('button', { name: '查看详情' }))
    const runDetail = within(runRow).getByTestId('assistant-task-detail-primary-run')
    expect(runDetail).toHaveTextContent('第二行进度说明')
    expect(runDetail).not.toHaveTextContent('env SECRET=1')

    // 未读完成主会话条目：提供「知道了」与「展开摘要」，点击展开摘要在抽屉内展示完整结论并标已读
    const doneRow = within(dialog).getByTestId('assistant-task-row-primary-done')
    expect(within(doneRow).getByRole('button', { name: '知道了' })).toBeVisible()
    fireEvent.click(within(doneRow).getByRole('button', { name: '展开摘要' }))
    const doneDetail = within(doneRow).getByTestId('assistant-task-detail-primary-done')
    expect(doneDetail).toHaveTextContent('第一条核心结论')
    expect(doneDetail).toHaveTextContent('第二条行动建议')
    expect(within(doneRow).getByRole('button', { name: '收起摘要' })).toBeVisible()
    expect(p.markRead).toHaveBeenCalledWith('primary-done')

    expect(p.onView).not.toHaveBeenCalled()
  })

  it('降级时不能误判为空，可主动刷新', async () => {
    const p = props()
    render(<AssistantStatusCapsule {...p} health="degraded" items={[]} runningCount={0} />)
    fireEvent.click(screen.getByRole('button', { name: '状态同步中' }))
    fireEvent.click(await screen.findByRole('button', { name: '刷新' }))
    expect(p.refresh).toHaveBeenCalledOnce()
  })

  it('耗时格式化准确覆盖秒/分/小时', () => {
    expect(formatElapsed(10_000, 18_500)).toBe('8s')
    expect(formatElapsed(10_000, 75_000)).toBe('1m 05s')
    expect(formatElapsed(10_000, 3_730_000)).toBe('1h 02m')
  })

  it('四枚灵感按钮直接发送，并在发送中防重复点击', () => {
    const send = vi.fn(() => new Promise(() => {}))
    render(<AssistantEmptyState disabled={false} onSend={send} />)
    const actions = screen.getAllByRole('button')
    expect(actions).toHaveLength(4)
    for (const action of actions) expect(action).toHaveAttribute('data-product-control')
    fireEvent.click(actions[3]!)
    fireEvent.click(actions[0]!)
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('不重启暂停项'))
  })

  it('带 confirmationId 的高危确认项在抽屉内原地一键确认/取消，所有按钮含 data-product-control', async () => {
    const resolveConfirmation = vi.fn().mockResolvedValue(true)
    const p = { ...props(), resolveConfirmation }
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={0}
        needsUserCount={1}
        items={[
          {
            ...task,
            id: 'need-conf-1',
            jobId: 'job-conf-1',
            confirmationId: 'conf-42',
            state: 'needs_user',
            needsUserReason: '即将向外部群发项目更新邮件，请确认后继续',
            riskAlert: true,
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }
    expect(within(dialog).queryByRole('button', { name: '去处理' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: '停止' })).toBeNull()

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-confirm-approve-need-conf-1'))
    })
    expect(resolveConfirmation).toHaveBeenCalledWith('conf-42', 'confirm')

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-confirm-cancel-need-conf-1'))
    })
    expect(resolveConfirmation).toHaveBeenCalledWith('conf-42', 'cancel')
    expect(p.onView).not.toHaveBeenCalled()
  })

  it('聊天内 AssistantConfirmationBanner 无待确认项返回空，有项时展示计数并支持一键确认/取消', async () => {
    const resolveConfirmation = vi.fn().mockResolvedValue(true)
    const view = render(
      <AssistantConfirmationBanner
        items={[{ ...task, state: 'needs_user', confirmationId: undefined }]}
        resolveConfirmation={resolveConfirmation}
      />,
    )
    expect(view.container).toBeEmptyDOMElement()

    view.rerender(
      <AssistantConfirmationBanner
        items={[
          {
            ...task,
            id: 'c1',
            confirmationId: 'conf-1',
            state: 'needs_user',
            title: '同步修改云端配置',
            needsUserReason: 'env SECRET=1 ls\n将覆盖生产环境变量配置，请确认后执行',
            riskAlert: true,
          },
          {
            ...task,
            id: 'c2',
            confirmationId: 'conf-2',
            state: 'needs_user',
            title: '发送外部通知',
            needsUserReason: '将群发邮件给 12 位成员',
          },
        ]}
        resolveConfirmation={resolveConfirmation}
      />,
    )

    const banner = screen.getByTestId('assistant-confirmation-banner')
    expect(banner).toHaveTextContent('同步修改云端配置')
    expect(banner).toHaveTextContent('将覆盖生产环境变量配置，请确认后执行')
    expect(banner).not.toHaveTextContent('env SECRET=1')
    expect(screen.getByTestId('assistant-confirm-banner-count')).toHaveTextContent('共 2 项待确认')
    for (const button of within(banner).getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }

    await act(async () => {
      fireEvent.click(screen.getByTestId('assistant-confirm-banner-confirm'))
    })
    expect(resolveConfirmation).toHaveBeenCalledWith('conf-1', 'confirm')

    await act(async () => {
      fireEvent.click(screen.getByTestId('assistant-confirm-banner-cancel'))
    })
    expect(resolveConfirmation).toHaveBeenCalledWith('conf-1', 'cancel')
  })

  it('失败与已停止 worker 支持一键重试和换强模重试，canRetry=false 时隐藏', async () => {
    const retryWorker = vi.fn().mockResolvedValue(true)
    const p = { ...props(), retryWorker }
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={0}
        unreadCompletedCount={2}
        items={[
          { ...task, id: 'fail-retry', jobId: 'job-f1', state: 'failed', unread: true },
          { ...task, id: 'cancel-retry', jobId: 'job-c1', state: 'cancelled', unread: true, canRetry: true },
          { ...task, id: 'fail-no-retry', jobId: 'job-f2', state: 'failed', unread: false, canRetry: false },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }

    const failRow = within(dialog).getByTestId('assistant-task-row-fail-retry')
    await act(async () => {
      fireEvent.click(within(failRow).getByTestId('assistant-retry-fail-retry'))
    })
    expect(retryWorker).toHaveBeenCalledWith('job-f1', {})

    await act(async () => {
      fireEvent.click(within(failRow).getByTestId('assistant-retry-escalate-fail-retry'))
    })
    expect(retryWorker).toHaveBeenCalledWith('job-f1', { escalateModel: true })

    const noRetryRow = within(dialog).getByTestId('assistant-task-row-fail-no-retry')
    expect(within(noRetryRow).queryByRole('button', { name: '重试' })).toBeNull()
    expect(within(noRetryRow).queryByRole('button', { name: '换强模重试' })).toBeNull()
  })

  it('交付物药丸点击回调内联预览且不调用 onView；AssistantArtifactModal 展示 Markdown/代码与复制下载', async () => {
    const onPreviewArtifact = vi.fn()
    const artifact: AssistantArtifactRef = {
      path: '/home/agent/.openclaude/generated/report.md',
      name: '竞品分析报告.md',
      kind: 'markdown',
    }
    const p = { ...props(), onPreviewArtifact }
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={0}
        unreadCompletedCount={1}
        items={[
          {
            ...task,
            id: 'done-art',
            jobId: 'job-art',
            sessionId: 'web-worker-art',
            state: 'completed',
            unread: true,
            artifacts: [artifact],
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    const pill = within(dialog).getByTestId('assistant-artifact-pill-done-art')
    expect(pill).toHaveAttribute('data-product-control')
    fireEvent.click(pill)
    expect(onPreviewArtifact).toHaveBeenCalledWith(artifact)
    expect(p.markRead).toHaveBeenCalledWith('job-art')
    expect(p.onView).not.toHaveBeenCalled()

    cleanup()

    // 验证 AssistantArtifactModal：非截断 Markdown 预览复制/下载 + 截断大文件走签名原文件下载 + 415 二进制/图片签名体验
    const auth = createMemoryAuthSession(() => {}, 'token')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const createObjectURL = vi.fn(() => 'blob:mock-url')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('big.md')) {
        return Response.json({
          ok: true,
          path: '/home/agent/.openclaude/generated/big.md',
          name: 'big.md',
          kind: 'markdown',
          contentType: 'text/markdown; charset=utf-8',
          content: '# 截断预览',
          truncated: true,
          byteLength: 524_288,
        })
      }
      if (url.includes('report.pdf')) {
        return Response.json({ error: 'ARTIFACT_NOT_PREVIEWABLE' }, { status: 415 })
      }
      if (url.startsWith('/api/media?signed=')) {
        return new Response('FULL_UNTRUNCATED_CONTENT', {
          status: 200,
          headers: { 'content-type': 'text/markdown; charset=utf-8' },
        })
      }
      return Response.json({
        ok: true,
        path: artifact.path,
        name: '竞品分析报告.md',
        kind: 'markdown',
        contentType: 'text/markdown; charset=utf-8',
        content: '# 调研结论\n\n核心价格优势明显。',
        truncated: false,
        byteLength: 1024,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const signMock = vi.fn(async (paths: string[]) =>
      Object.fromEntries(paths.map((item) => [item, `/api/media?signed=${encodeURIComponent(item)}`])),
    )

    const modalView = render(
      <MediaSignProvider sign={signMock} authKey="u1">
        <AssistantArtifactModal artifact={artifact} auth={auth} onClose={vi.fn()} />
      </MediaSignProvider>,
    )
    const mdBody = await screen.findByTestId('assistant-artifact-markdown')
    expect(mdBody).toHaveTextContent('调研结论')

    await act(async () => {
      fireEvent.click(screen.getByTestId('assistant-artifact-copy'))
    })
    expect(writeText).toHaveBeenCalledWith('# 调研结论\n\n核心价格优势明显。')

    fireEvent.click(screen.getByTestId('assistant-artifact-download'))
    expect(createObjectURL).toHaveBeenCalledOnce()

    // 截断大文件：显示提示且点击下载走签名完整文件（不再用 256KB 截断切片 saveBlob）
    createObjectURL.mockClear()
    modalView.rerender(
      <MediaSignProvider sign={signMock} authKey="u1">
        <AssistantArtifactModal
          artifact={{ path: '/home/agent/.openclaude/generated/big.md', name: 'big.md', kind: 'markdown' }}
          auth={auth}
          onClose={vi.fn()}
        />
      </MediaSignProvider>,
    )
    await screen.findByTestId('assistant-artifact-truncated')
    await act(async () => {
      fireEvent.click(screen.getByTestId('assistant-artifact-download'))
    })
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/api/media?signed='))).toBe(true)

    // 415 二进制 PDF：不弹红错，展示 info 下载卡且可下载
    modalView.rerender(
      <MediaSignProvider sign={signMock} authKey="u1">
        <AssistantArtifactModal
          artifact={{ path: '/home/agent/.openclaude/generated/report.pdf', name: 'report.pdf', kind: 'file' }}
          auth={auth}
          onClose={vi.fn()}
        />
      </MediaSignProvider>,
    )
    expect(await screen.findByTestId('assistant-artifact-direct-download')).toBeVisible()
    expect(screen.queryByText('暂时无法加载这份文件')).toBeNull()
    expect(screen.getByTestId('assistant-artifact-download')).toBeEnabled()

    // 图片产物：直接用签名 URL 展示，不请求 /api/assistant/artifacts/preview
    fetchMock.mockClear()
    modalView.rerender(
      <MediaSignProvider sign={signMock} authKey="u1">
        <AssistantArtifactModal
          artifact={{ path: '/home/agent/.openclaude/generated/chart.png', name: 'chart.png', kind: 'image' }}
          auth={auth}
          onClose={vi.fn()}
        />
      </MediaSignProvider>,
    )
    const imgWrap = await screen.findByTestId('assistant-artifact-image')
    expect(imgWrap.querySelector('img')?.getAttribute('src')).toContain('/api/media?signed=')
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/assistant/artifacts/preview'))).toBe(false)
  })

  it('免打扰设置折叠区懒加载并自动保存，所有按钮均含 data-product-control', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    let serverPrefs = {
      defaultNotifyPolicy: 'immediate' as const,
      quietHoursEnabled: false,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480,
      budgetNoticeEnabled: true,
      updatedAt: 1000,
    }
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/assistant/preferences' && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Partial<typeof serverPrefs>
        serverPrefs = { ...serverPrefs, ...patch, updatedAt: Date.now() }
        return Response.json({ ok: true, preferences: serverPrefs })
      }
      return Response.json({ ok: true, preferences: serverPrefs })
    })
    vi.stubGlobal('fetch', fetcher)

    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    // 抽屉标题显示实时自主权限；只有打开设置才请求学习、通知等详情。
    expect(fetcher).toHaveBeenCalledWith('/api/assistant/preferences', expect.any(Object))
    expect(fetcher.mock.calls.some(([url]) => url.startsWith('/api/assistant/metrics'))).toBe(false)
    const prefsBtn = within(dialog).getByTestId('assistant-prefs-toggle')
    expect(prefsBtn).toHaveAttribute('data-product-control')
    await act(async () => {
      fireEvent.click(prefsBtn)
    })

    const quietSwitch = await within(dialog).findByTestId('assistant-pref-quiet-switch')
    expect(fetcher).toHaveBeenCalledWith('/api/assistant/preferences', expect.any(Object))
    expect(within(dialog).queryByTestId('assistant-pref-quiet-start')).toBeNull()

    await act(async () => {
      fireEvent.click(quietSwitch)
    })
    expect(await within(dialog).findByTestId('assistant-pref-quiet-start')).toBeVisible()
    expect(within(dialog).getByTestId('assistant-pref-quiet-end')).toBeVisible()
    expect(within(dialog).getByTestId('assistant-prefs-status')).toHaveTextContent('已自动保存')

    await act(async () => {
      fireEvent.change(within(dialog).getByTestId('assistant-pref-quiet-start'), {
        target: { value: '22:30' },
      })
    })
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/preferences',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"quietHoursStart":"22:30"'),
      }),
    )

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }
  })

  it('Phase 3A P0-2: 运行中 worker 支持展开补充要求插话框，失败保留输入并提示，所有按钮含 data-product-control', async () => {
    const steerWorker = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const p = { ...props(), steerWorker }
    render(
      <AssistantStatusCapsule
        {...p}
        runningCount={1}
        unreadCompletedCount={0}
        items={[
          task,
          { ...task, id: 'done-no-steer', jobId: 'job-done', state: 'completed', unread: false },
        ]}
      />,
    )

    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    const runRow = within(dialog).getByTestId('assistant-task-row-job-1')
    const doneRow = within(dialog).getByTestId('assistant-task-row-done-no-steer')
    expect(within(doneRow).queryByTestId('assistant-steer-toggle-done-no-steer')).toBeNull()

    const toggle = within(runRow).getByTestId('assistant-steer-toggle-job-1')
    expect(toggle).toHaveAttribute('data-product-control')
    fireEvent.click(toggle)

    const box = within(runRow).getByTestId('assistant-steer-box-job-1')
    const input = within(box).getByTestId('assistant-steer-input-job-1')
    const submitBtn = within(box).getByTestId('assistant-steer-submit-job-1')
    expect(submitBtn).toBeDisabled()
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }

    fireEvent.change(input, { target: { value: '顺便比较一下年付折扣' } })
    expect(submitBtn).toBeEnabled()

    // 首次失败：保留输入并显示语义错误提示
    await act(async () => {
      fireEvent.click(submitBtn)
    })
    expect(steerWorker).toHaveBeenCalledWith('job-1', '顺便比较一下年付折扣', 'web-1')
    expect(within(box).getByTestId('assistant-steer-error-job-1')).toHaveTextContent('未能发送补充要求')
    expect((input as HTMLTextAreaElement).value).toBe('顺便比较一下年付折扣')

    // 重试成功：自动收起插话框
    await act(async () => {
      fireEvent.click(submitBtn)
    })
    expect(within(runRow).queryByTestId('assistant-steer-box-job-1')).toBeNull()
  })

  it('OCV5-1361: 退役预算确认卡不在横幅展示，且不提供轻量快速执行降级按钮', async () => {
    const resolveConfirmation = vi.fn().mockResolvedValue(true)
    const budgetItem: AssistantInflightItem = {
      ...task,
      id: 'budget-row-1',
      jobId: 'job-budget-1',
      confirmationId: 'conf-budget-1',
      confirmationKind: 'budget',
      title: '全网深度行业分析',
      state: 'needs_user',
      needsUserReason: '预计耗时约 6 分钟',
      riskAlert: false,
    }

    render(
      <AssistantConfirmationBanner
        items={[budgetItem]}
        resolveConfirmation={resolveConfirmation}
      />,
    )
    expect(screen.queryByTestId('assistant-confirmation-banner')).toBeNull()
    expect(screen.queryByTestId('assistant-confirm-banner-light')).toBeNull()

    cleanup()
    resolveConfirmation.mockClear()

    // 即使抽屉渲染旧记录也不再提供轻量快速执行降级按钮
    render(
      <AssistantStatusCapsule
        {...props()}
        runningCount={0}
        needsUserCount={1}
        items={[budgetItem]}
        resolveConfirmation={resolveConfirmation}
      />,
    )
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    const row = within(dialog).getByTestId('assistant-task-row-budget-row-1')
    expect(within(row).queryByTestId('assistant-confirm-light-budget-row-1')).toBeNull()
    expect(within(row).getByTestId('assistant-confirm-approve-budget-row-1')).toBeVisible()
  })

  it('Phase 3A P0-3: 统一横幅聚合平台二元决策与 browser_handoff（不展示误导性批准），内联弹窗交还后关闭且刷新', async () => {
    const resolveConfirmation = vi.fn().mockResolvedValue(true)
    const resolvePendingDecision = vi.fn().mockResolvedValue({ ok: true })
    const onOpenBrowserTakeover = vi.fn()

    const binaryDecision: AssistantPendingDecisionItem = {
      id: 'connector_write:cw-9',
      source: 'connector_write',
      sourceId: 'cw-9',
      sessionId: 'web-assistant-u3',
      title: '向飞书群发送周报',
      summary: '即将写入外部飞书群消息',
      riskLevel: 'medium',
      status: 'pending',
      metadata: {},
      createdAt: '2026-12-13T00:00:00Z',
      expiresAt: null,
      allowedActions: ['approve', 'deny'],
    }
    const askUserDecision: AssistantPendingDecisionItem = {
      id: 'turn_permission:ask-9',
      source: 'turn_permission',
      sourceId: 'ask-9',
      sessionId: 'web-assistant-u3',
      title: '请回答结构化问题',
      summary: '需要交互回答',
      riskLevel: 'low',
      status: 'pending',
      metadata: { requiresInteractiveAnswer: true },
      createdAt: '2026-12-13T00:00:00Z',
      expiresAt: null,
      allowedActions: ['deny'],
    }
    const browserDecision: AssistantPendingDecisionItem = {
      id: 'browser_handoff:bh-9',
      source: 'browser_handoff',
      sourceId: 'bh-9',
      sessionId: 'web-assistant-u3',
      title: '登录机票预订网站',
      summary: '需要你完成短信验证码登录',
      riskLevel: 'high',
      status: 'pending',
      metadata: {
        url: 'https://flights.example/login',
        continuePrompt: '已完成登录，请继续查询航班',
      },
      createdAt: '2026-12-13T00:00:00Z',
      expiresAt: null,
      allowedActions: ['approve', 'deny'],
    }

    const view = render(
      <AssistantConfirmationBanner
        items={[]}
        resolveConfirmation={resolveConfirmation}
        pendingDecisions={[askUserDecision, binaryDecision, browserDecision]}
        resolvePendingDecision={resolvePendingDecision}
        onOpenBrowserTakeover={onOpenBrowserTakeover}
      />,
    )

    // requiresInteractiveAnswer 被过滤，计数应为 2（binaryDecision + browserDecision）
    expect(screen.getByTestId('assistant-confirm-banner-count')).toHaveTextContent('共 2 项待确认')
    expect(screen.getByTestId('assistant-decision-banner-deny')).toHaveAttribute('data-product-control')
    expect(screen.getByTestId('assistant-decision-banner-approve')).toHaveAttribute('data-product-control')
    await act(async () => {
      fireEvent.click(screen.getByTestId('assistant-decision-banner-approve'))
    })
    expect(resolvePendingDecision).toHaveBeenCalledWith('connector_write:cw-9', 'approve')

    // 切到 browser_handoff：只显示「接管浏览器」，绝不展示「批准」
    view.rerender(
      <AssistantConfirmationBanner
        items={[]}
        resolveConfirmation={resolveConfirmation}
        pendingDecisions={[browserDecision]}
        resolvePendingDecision={resolvePendingDecision}
        onOpenBrowserTakeover={onOpenBrowserTakeover}
      />,
    )
    expect(screen.queryByTestId('assistant-decision-banner-approve')).toBeNull()
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
    const takeoverBtn = screen.getByTestId('assistant-decision-banner-takeover')
    expect(takeoverBtn).toHaveAttribute('data-product-control')
    fireEvent.click(takeoverBtn)
    expect(onOpenBrowserTakeover).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionId: 'browser_handoff:bh-9',
        handoffRequest: expect.objectContaining({
          takeover: true,
          expand: false,
          url: 'https://flights.example/login',
          handoffId: 'bh-9',
          continuePrompt: '已完成登录，请继续查询航班',
        }),
      }),
    )

    // 验证 AssistantBrowserTakeoverModal 监听 handback 完成自动回调并关闭
    const auth = createMemoryAuthSession(() => {}, 'token')
    const onClose = vi.fn()
    const onHandbackComplete = vi.fn()
    const onDismiss = vi.fn()
    const target = onOpenBrowserTakeover.mock.calls[0]![0]
    render(
      <AssistantBrowserTakeoverModal
        target={target}
        auth={auth}
        defaultAgentId="main"
        onClose={onClose}
        onHandbackComplete={onHandbackComplete}
        onDismiss={onDismiss}
      />,
    )
    expect(await screen.findByTestId('assistant-browser-takeover-modal')).toBeInTheDocument()
    act(() => {
      notifyLiveBrowserHandback({
        sessionId: null,
        handoffId: 'bh-9',
        agentId: 'main',
        autoSent: true,
      })
    })
    expect(onHandbackComplete).toHaveBeenCalledWith(target)
    expect(onClose).toHaveBeenCalledOnce()
    expect(onDismiss).not.toHaveBeenCalled()

    // 退出接管（completed: false）仅触发 onDismiss，不触发 onHandbackComplete（防止误批准待决 browser_handoff）
    cleanup()
    const onCloseExit = vi.fn()
    const onHandbackCompleteExit = vi.fn()
    const onDismissExit = vi.fn()
    const exitTarget = {
      ...target,
      handoffRequest: { ...target.handoffRequest, handoffId: 'bh-9-exit', nonce: target.handoffRequest.nonce + 1 },
    }
    render(
      <AssistantBrowserTakeoverModal
        target={exitTarget}
        auth={auth}
        defaultAgentId="main"
        onClose={onCloseExit}
        onHandbackComplete={onHandbackCompleteExit}
        onDismiss={onDismissExit}
      />,
    )
    expect(await screen.findByTestId('assistant-browser-takeover-modal')).toBeInTheDocument()
    act(() => {
      notifyLiveBrowserHandback({
        sessionId: null,
        handoffId: 'bh-9-exit',
        agentId: 'main',
        autoSent: false,
        completed: false,
      })
    })
    expect(onHandbackCompleteExit).not.toHaveBeenCalled()
    expect(onDismissExit).toHaveBeenCalledWith(exitTarget)
    expect(onCloseExit).toHaveBeenCalledOnce()
  })

  it('Phase 3B-1: 抽屉日程折叠区懒加载、乐观暂停/恢复与失败回滚、删除与空态，全部按钮含 data-product-control', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const initialItems = [
      {
        id: 'sch-1',
        label: '每日早间简报',
        schedule: '0 9 * * *',
        enabled: true,
        oneshot: false,
        isOriginSession: true,
      },
      {
        id: 'sch-2',
        label: '提醒交周报',
        schedule: '30 14 20 12 *',
        enabled: false,
        oneshot: true,
        isOriginSession: false,
      },
    ]

    let resolvePatch!: (res: Response) => void
    let failNextPatch = true
    let failNextDelete = true
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/assistant/schedules' && (!init?.method || init.method === 'GET')) {
        return Response.json({ ok: true, items: initialItems })
      }
      if (url === '/api/assistant/schedules/sch-1' && init?.method === 'PATCH') {
        if (failNextPatch) {
          failNextPatch = false
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve
          })
        }
        return Response.json({ ok: true, item: { ...initialItems[0], enabled: false } })
      }
      if (url === '/api/assistant/schedules/sch-2' && init?.method === 'PATCH') {
        return Response.json({ ok: true, item: { ...initialItems[1], enabled: true } })
      }
      if (url === '/api/assistant/schedules/sch-1' && init?.method === 'DELETE') {
        if (failNextDelete) {
          failNextDelete = false
          return new Response(JSON.stringify({ ok: false }), { status: 500 })
        }
        return Response.json({ ok: true, deletedId: 'sch-1' })
      }
      if (url === '/api/assistant/schedules/sch-2' && init?.method === 'DELETE') {
        return Response.json({ ok: true, deletedId: 'sch-2' })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetcher)

    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })

    // 展开抽屉但未展开日程区前绝不请求 /api/assistant/schedules
    const requests = () => fetcher.mock.calls.filter(([url]) => url === '/api/assistant/schedules')
    expect(requests()).toHaveLength(0)
    expect(within(dialog).queryByTestId('assistant-schedules-toggle')).toBeNull()
    fireEvent.click(within(dialog).getByTestId('assistant-drawer-tab-schedules'))
    const toggleBtn = await within(dialog).findByTestId('assistant-schedules-toggle')
    expect(requests()).toHaveLength(0)
    expect(toggleBtn).toHaveTextContent('已安排的提醒与简报')
    expect(toggleBtn).toHaveAttribute('data-product-control')

    await act(async () => {
      fireEvent.click(toggleBtn)
    })

    expect(await within(dialog).findByTestId('assistant-schedule-row-sch-1')).toBeVisible()
    expect(requests()).toHaveLength(1)
    expect(fetcher).toHaveBeenCalledWith('/api/assistant/schedules', expect.any(Object))

    const row1 = within(dialog).getByTestId('assistant-schedule-row-sch-1')
    const row2 = within(dialog).getByTestId('assistant-schedule-row-sch-2')
    expect(row1).toHaveTextContent('每日早间简报')
    expect(row1).toHaveTextContent('周期重复')
    expect(row1).toHaveTextContent('每天 09:00')
    expect(within(row1).getByTestId('assistant-schedule-status-sch-1')).toHaveTextContent('启用中')
    expect(row2).toHaveTextContent('提醒交周报')
    expect(row2).toHaveTextContent('一次性')
    expect(row2).toHaveTextContent('12月20日 14:30')
    expect(within(row2).getByTestId('assistant-schedule-status-sch-2')).toHaveTextContent('已暂停')

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }

    // 暂停：先乐观切换为「已暂停」，随后请求失败自动回滚到「启用中」并提示错误
    fireEvent.click(within(row1).getByTestId('assistant-schedule-toggle-sch-1'))
    expect(within(row1).getByTestId('assistant-schedule-status-sch-1')).toHaveTextContent('已暂停')
    await act(async () => {
      resolvePatch(new Response(JSON.stringify({ ok: false }), { status: 500 }))
    })
    expect(within(row1).getByTestId('assistant-schedule-status-sch-1')).toHaveTextContent('启用中')
    expect(within(dialog).getByTestId('assistant-schedules-error')).toHaveTextContent('未能更新提醒状态，请重试')

    // 再次暂停成功 + 恢复 sch-2 成功
    await act(async () => {
      fireEvent.click(within(row1).getByTestId('assistant-schedule-toggle-sch-1'))
    })
    expect(within(row1).getByTestId('assistant-schedule-status-sch-1')).toHaveTextContent('已暂停')

    await act(async () => {
      fireEvent.click(within(row2).getByTestId('assistant-schedule-toggle-sch-2'))
    })
    expect(within(row2).getByTestId('assistant-schedule-status-sch-2')).toHaveTextContent('启用中')

    // 删除 sch-1 首次失败回滚，再次删除成功，再删 sch-2 进入空态
    await act(async () => {
      fireEvent.click(within(row1).getByTestId('assistant-schedule-delete-sch-1'))
    })
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-schedule-confirm-delete-sch-1'))
    })
    expect(within(dialog).getByTestId('assistant-schedule-row-sch-1')).toBeVisible()
    expect(within(dialog).getByTestId('assistant-schedules-error')).toHaveTextContent('未能删除该提醒，请重试')

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-schedule-delete-sch-1'))
    })
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-schedule-confirm-delete-sch-1'))
    })
    expect(within(dialog).queryByTestId('assistant-schedule-row-sch-1')).toBeNull()

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-schedule-delete-sch-2'))
    })
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-schedule-confirm-delete-sch-2'))
    })
    expect(within(dialog).getByTestId('assistant-schedules-empty')).toHaveTextContent(
      '暂无定时提醒或周期简报，直接告诉我即可安排',
    )
  })

  it('Phase 3B-2: 偏好面板渲染聊天应用同步开关、保存并展示已连接渠道摘要，失败静默降级', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    vi.spyOn(apiModule, 'getCachedPublicConfig').mockReturnValue({
      featureChatApps: true,
    } as ReturnType<typeof apiModule.getCachedPublicConfig>)

    const connectedItems: AppBinding[] = [
      {
        platform: 'feishu',
        revision: '1',
        agent: 'main',
        model: 'm1',
        verified: true,
        state: 'online',
        group: false,
        notify: true,
      },
      {
        platform: 'wechat',
        revision: '1',
        agent: 'main',
        model: 'm1',
        verified: true,
        state: 'online',
        group: false,
        notify: true,
      },
      {
        platform: 'dingtalk',
        revision: '1',
        agent: 'main',
        model: 'm1',
        verified: false,
        state: 'online',
        group: false,
        notify: false,
      },
    ]
    const chatListSpy = vi.spyOn(chatAppsApi, 'list').mockResolvedValue({ items: connectedItems })

    let serverPrefs = {
      defaultNotifyPolicy: 'immediate' as const,
      quietHoursEnabled: false,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480,
      budgetNoticeEnabled: true,
      chatAppsSyncEnabled: false,
      updatedAt: 1000,
    }
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/assistant/preferences' && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Partial<typeof serverPrefs>
        serverPrefs = { ...serverPrefs, ...patch, updatedAt: Date.now() }
        return Response.json({ ok: true, preferences: serverPrefs })
      }
      return Response.json({ ok: true, preferences: serverPrefs })
    })
    vi.stubGlobal('fetch', fetcher)

    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })

    // 折叠区展开前不请求聊天应用列表
    expect(chatListSpy).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-prefs-toggle'))
    })

    const chatAppsSwitch = await within(dialog).findByTestId('assistant-pref-chatapps-switch')
    expect(chatAppsSwitch).toHaveAttribute('data-product-control')
    expect(chatAppsSwitch).toHaveAttribute('aria-checked', 'false')
    expect(await within(dialog).findByTestId('assistant-pref-chatapps-summary')).toHaveTextContent(
      '已连接：飞书、微信',
    )

    await act(async () => {
      fireEvent.click(chatAppsSwitch)
    })
    expect(chatAppsSwitch).toHaveAttribute('aria-checked', 'true')
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/preferences',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"chatAppsSyncEnabled":true'),
      }),
    )
    expect(within(dialog).getByTestId('assistant-prefs-status')).toHaveTextContent('已自动保存')

    // 未绑定渠道展示引导文案
    cleanup()
    chatListSpy.mockResolvedValueOnce({ items: [] })
    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialogEmpty = await screen.findByRole('dialog', { name: '后台任务' })
    await act(async () => {
      fireEvent.click(within(dialogEmpty).getByTestId('assistant-prefs-toggle'))
    })
    expect(
      await within(dialogEmpty).findByTestId('assistant-pref-chatapps-summary'),
    ).toHaveTextContent('尚未连接聊天应用，可在设置中绑定')

    // featureChatApps 为假但 chatAppsSyncEnabled 已为真时仍渲染开关，且 list 失败静默降级不报错
    cleanup()
    vi.spyOn(apiModule, 'getCachedPublicConfig').mockReturnValue(null)
    chatListSpy.mockRejectedValueOnce(new Error('network error'))
    serverPrefs = { ...serverPrefs, chatAppsSyncEnabled: true }
    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialogFallback = await screen.findByRole('dialog', { name: '后台任务' })
    await act(async () => {
      fireEvent.click(within(dialogFallback).getByTestId('assistant-prefs-toggle'))
    })
    const fallbackSwitch = await within(dialogFallback).findByTestId('assistant-pref-chatapps-switch')
    expect(fallbackSwitch).toHaveAttribute('aria-checked', 'true')
    expect(within(dialogFallback).queryByTestId('assistant-prefs-status')).toBeNull()
  })

  it('Phase 3B-3: 抽屉「任务 / 成果 / 日程」三段切换懒加载产出物书架、按类型筛选、点击预览并支持空态与换号重置', async () => {
    const now = Date.UTC(2026, 11, 14, 4, 0, 0)
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const auth = createMemoryAuthSession(() => {}, 'token')
    const onPreviewArtifact = vi.fn()
    const shelfItems = [
      {
        path: '/home/agent/.openclaude/generated/report.md',
        name: '季度竞品报告.md',
        kind: 'markdown' as const,
        jobId: 'job-1',
        taskTitle: '竞品调研',
        createdAt: now - 5 * 60_000,
      },
      {
        path: '/home/agent/.openclaude/generated/chart.png',
        name: '价格趋势图.png',
        kind: 'image' as const,
        jobId: 'job-2',
        taskTitle: '可视化图表',
        createdAt: now - 2 * 3_600_000,
      },
      {
        path: '/home/agent/.openclaude/generated/summary.csv',
        name: '销售明细.csv',
        kind: 'data' as const,
        jobId: 'job-3',
        taskTitle: '数据整理',
        createdAt: now - 2 * 86_400_000,
      },
    ]
    let returnEmpty = false
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/assistant/artifacts') {
        return Response.json({
          ok: true,
          items: returnEmpty ? [] : shelfItems,
          total: returnEmpty ? 0 : shelfItems.length,
        })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetcher)

    const view = render(
      <AssistantStatusCapsule
        {...props()}
        auth={auth}
        onPreviewArtifact={onPreviewArtifact}
      />,
    )
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })

    // 默认在「任务」页，不请求 /api/assistant/artifacts
    expect(fetcher.mock.calls.some(([url]) => url === '/api/assistant/artifacts')).toBe(false)
    const tasksTab = within(dialog).getByTestId('assistant-drawer-tab-tasks')
    const artifactsTab = within(dialog).getByTestId('assistant-drawer-tab-artifacts')
    expect(tasksTab).toHaveTextContent('任务')
    expect(artifactsTab).toHaveTextContent('成果')
    expect(within(dialog).getByTestId('assistant-drawer-tab-schedules')).toHaveTextContent('日程')
    expect(tasksTab).toHaveAttribute('aria-pressed', 'true')
    expect(artifactsTab).toHaveAttribute('data-product-control')

    await act(async () => {
      fireEvent.click(artifactsTab)
    })
    expect(fetcher).toHaveBeenCalledWith('/api/assistant/artifacts', expect.any(Object))

    const rows = within(dialog).getAllByTestId('assistant-artifact-shelf-item')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toHaveTextContent('季度竞品报告.md')
    expect(rows[0]).toHaveTextContent('竞品调研')
    expect(rows[0]).toHaveTextContent('5 分钟前')
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }

    // 筛选「图片」仅保留 chart.png
    fireEvent.click(within(dialog).getByTestId('assistant-artifacts-filter-image'))
    const imageRows = within(dialog).getAllByTestId('assistant-artifact-shelf-item')
    expect(imageRows).toHaveLength(1)
    expect(imageRows[0]).toHaveTextContent('价格趋势图.png')
    expect(imageRows[0]).toHaveTextContent('2 小时前')

    // 点击条目触发 onPreviewArtifact
    fireEvent.click(imageRows[0]!)
    expect(onPreviewArtifact).toHaveBeenCalledWith({
      path: '/home/agent/.openclaude/generated/chart.png',
      name: '价格趋势图.png',
      kind: 'image',
    })

    // 筛选「代码」无匹配时展示分类空态
    fireEvent.click(within(dialog).getByTestId('assistant-artifacts-filter-code'))
    expect(within(dialog).getByTestId('assistant-artifacts-filter-empty')).toBeVisible()

    // 切换账号（epoch 递增）：回到「任务」页并清掉旧账号产出列表
    returnEmpty = true
    auth.commitToken(auth.beginIdentity(), 'token-user-2')
    view.rerender(
      <AssistantStatusCapsule
        {...props()}
        auth={auth}
        onPreviewArtifact={onPreviewArtifact}
      />,
    )
    expect(within(dialog).getByTestId('assistant-drawer-tab-tasks')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-drawer-tab-artifacts'))
    })
    expect(within(dialog).getByTestId('assistant-artifacts-empty')).toHaveTextContent(
      '还没有后台生成的文档或图片，安排专家产出后会收在这里',
    )
  })

  it('Phase 3B-3: 产出预览弹窗支持「基于这份产出继续修改」草稿回填并关闭弹窗，动态欢迎态按未读展示快捷卡', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    const artifact: AssistantArtifactRef = {
      path: '/home/agent/.openclaude/generated/report.md',
      name: '竞品分析报告.md',
      kind: 'markdown',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ok: true,
          path: artifact.path,
          name: artifact.name,
          kind: 'markdown',
          contentType: 'text/markdown; charset=utf-8',
          content: '# 报告正文',
          truncated: false,
          byteLength: 128,
        }),
      ),
    )

    const onClose = vi.fn()
    const onContinue = vi.fn()
    const view = render(
      <MediaSignProvider sign={vi.fn(async () => ({}))} authKey="u1">
        <AssistantArtifactModal artifact={artifact} auth={auth} onClose={onClose} />
      </MediaSignProvider>,
    )
    await screen.findByTestId('assistant-artifact-markdown')
    expect(screen.queryByTestId('assistant-artifact-continue')).toBeNull()

    view.rerender(
      <MediaSignProvider sign={vi.fn(async () => ({}))} authKey="u1">
        <AssistantArtifactModal
          artifact={artifact}
          auth={auth}
          onClose={onClose}
          onContinueWithArtifact={onContinue}
        />
      </MediaSignProvider>,
    )
    const continueBtn = screen.getByTestId('assistant-artifact-continue')
    expect(continueBtn).toHaveAttribute('data-product-control')
    expect(continueBtn).toHaveTextContent('基于这份产出继续修改')
    fireEvent.click(continueBtn)
    expect(onContinue).toHaveBeenCalledWith(
      '请基于「竞品分析报告.md」（/home/agent/.openclaude/generated/report.md）继续修改：',
    )
    expect(onClose).toHaveBeenCalledOnce()

    // 柔和动态欢迎态：无 contextHint 时不渲染，有 contextHint 时可点击触发发送或自定义回调
    cleanup()
    const send = vi.fn()
    const emptyView = render(<AssistantEmptyState disabled={false} onSend={send} contextHint={null} />)
    expect(screen.queryByTestId('assistant-empty-context-hint')).toBeNull()
    expect(screen.getAllByRole('button')).toHaveLength(4)

    emptyView.rerender(
      <AssistantEmptyState
        disabled={false}
        onSend={send}
        contextHint={{
          title: '你有 2 项新完成的成果，点此查看汇总',
          detail: '我可以直接为你梳理重点结论与交付文件',
          prompt: '请帮我汇总刚刚后台完成的新成果',
        }}
      />,
    )
    const hintBtn = screen.getByTestId('assistant-empty-context-hint')
    expect(hintBtn).toHaveAttribute('data-product-control')
    expect(hintBtn).toHaveTextContent('你有 2 项新完成的成果，点此查看汇总')
    await act(async () => {
      fireEvent.click(hintBtn)
    })
    expect(send).toHaveBeenCalledWith('请帮我汇总刚刚后台完成的新成果')

    const customClick = vi.fn()
    emptyView.rerender(
      <AssistantEmptyState
        disabled={false}
        onSend={send}
        contextHint={{
          title: '你有 1 项新完成的成果，点此查看汇总',
          detail: '点击直接打开',
          onClick: customClick,
        }}
      />,
    )
    fireEvent.click(screen.getByTestId('assistant-empty-context-hint'))
    expect(customClick).toHaveBeenCalledOnce()
  })

  it('Phase 3B-4 & 3B-5: 自适应偏好开关、近 7 天成果单行统计、一键重置学习、桌面提醒授权与拒绝提示', async () => {
    const auth = createMemoryAuthSession(() => {}, 'token')
    let permissionState: NotificationPermission = 'default'
    let nextRequestResult: NotificationPermission = 'denied'
    const requestPermission = vi.fn(async () => {
      permissionState = nextRequestResult
      return permissionState
    })
    vi.stubGlobal('Notification', {
      get permission() {
        return permissionState
      },
      requestPermission,
    })

    let serverPrefs = {
      defaultNotifyPolicy: 'immediate' as const,
      quietHoursEnabled: false,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480,
      budgetNoticeEnabled: true,
      chatAppsSyncEnabled: false,
      adaptiveRoutingEnabled: true,
      desktopNotificationsEnabled: false,
      updatedAt: 1000,
    }
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/assistant/preferences' && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Partial<typeof serverPrefs>
        serverPrefs = { ...serverPrefs, ...patch, updatedAt: Date.now() }
        return Response.json({ ok: true, preferences: serverPrefs })
      }
      if (url === '/api/assistant/preferences') {
        return Response.json({ ok: true, preferences: serverPrefs })
      }
      if (url.startsWith('/api/assistant/metrics')) {
        const retries = 1
        return Response.json({
          ok: true,
          windowHours: 168,
          counts: {
            dispatches: 8,
            confirmationsRequested: 3,
            confirmationsApproved: 3,
            confirmationsCancelled: 0,
            completed: 6,
            failed: 0,
            cancelled: 0,
            retries,
          },
          avgDurationMs: 9000,
          learning: {
            enabled: true,
            lightPreferenceCount: 2,
            escalateRetryCount: 1,
            cancelledCount: 0,
            completed7dCount: 6,
            hintSummary: '偏好轻量方案',
            resetAt: null,
          },
          updatedAt: 2000,
        })
      }
      if (url === '/api/assistant/preferences/reset-learning' && init?.method === 'POST') {
        return Response.json({
          ok: true,
          learning: {
            enabled: true,
            lightPreferenceCount: 0,
            escalateRetryCount: 0,
            cancelledCount: 0,
            completed7dCount: 6,
            hintSummary: null,
            resetAt: 3000,
          },
        })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetcher)

    render(<AssistantStatusCapsule {...props()} auth={auth} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('assistant-prefs-toggle'))
    })

    // 自适应开关默认开启，关闭时走 PUT 保存
    const adaptiveSwitch = await within(dialog).findByTestId('assistant-pref-adaptive-switch')
    expect(adaptiveSwitch).toHaveAttribute('data-product-control')
    expect(adaptiveSwitch).toHaveAttribute('aria-checked', 'true')
    await act(async () => {
      fireEvent.click(adaptiveSwitch)
    })
    expect(adaptiveSwitch).toHaveAttribute('aria-checked', 'false')
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/preferences',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"adaptiveRoutingEnabled":false'),
      }),
    )

    // 近 7 天统计单行 + 重置学习偏好按钮
    expect(await within(dialog).findByTestId('assistant-prefs-summary')).toHaveTextContent(
      '近 7 天已替你后台办成 6 件事',
    )
    const resetBtn = within(dialog).getByTestId('assistant-pref-reset-learning')
    expect(resetBtn).toHaveAttribute('data-product-control')
    await act(async () => {
      fireEvent.click(resetBtn)
    })
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/preferences/reset-learning',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(within(dialog).getByTestId('assistant-pref-reset-status')).toHaveTextContent('已重置')
    expect(within(dialog).queryByTestId('assistant-pref-reset-learning')).toBeNull()

    // 桌面提醒开关：default -> requestPermission 返回 denied -> 温和提示且不保存 true
    const notifySwitch = within(dialog).getByTestId('assistant-pref-notify-switch')
    expect(notifySwitch).toHaveAttribute('data-product-control')
    expect(notifySwitch).toHaveAttribute('aria-checked', 'false')
    fetcher.mockClear()
    await act(async () => {
      fireEvent.click(notifySwitch)
    })
    expect(requestPermission).toHaveBeenCalledTimes(1)
    expect(notifySwitch).toHaveAttribute('aria-checked', 'false')
    expect(within(dialog).getByTestId('assistant-pref-notify-denied')).toHaveTextContent(
      '浏览器已关闭通知权限，请在地址栏开启',
    )
    expect(fetcher).not.toHaveBeenCalled()

    // 桌面提醒开关：default -> requestPermission 返回 granted -> PUT desktopNotificationsEnabled:true
    permissionState = 'default'
    nextRequestResult = 'granted'
    await act(async () => {
      fireEvent.click(notifySwitch)
    })
    expect(requestPermission).toHaveBeenCalledTimes(2)
    expect(notifySwitch).toHaveAttribute('aria-checked', 'true')
    expect(within(dialog).queryByTestId('assistant-pref-notify-denied')).toBeNull()
    expect(fetcher).toHaveBeenCalledWith(
      '/api/assistant/preferences',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"desktopNotificationsEnabled":true'),
      }),
    )

    // 先关闭桌面提醒，再模拟浏览器已拒绝通知权限 -> 温和提示且不调用 requestPermission 或 PUT
    await act(async () => {
      fireEvent.click(notifySwitch)
    })
    expect(notifySwitch).toHaveAttribute('aria-checked', 'false')
    permissionState = 'denied'
    fetcher.mockClear()
    await act(async () => {
      fireEvent.click(notifySwitch)
    })
    expect(requestPermission).toHaveBeenCalledTimes(2)
    expect(notifySwitch).toHaveAttribute('aria-checked', 'false')
    expect(within(dialog).getByTestId('assistant-pref-notify-denied')).toHaveTextContent(
      '浏览器已关闭通知权限，请在地址栏开启',
    )
    expect(fetcher).not.toHaveBeenCalled()

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('data-product-control')
    }
  })

  it('OCV5-1301: distinguishes failed/cancelled unread tasks from completed tasks in the status capsule pill', () => {
    const failedItem = {
      id: 'job-failed-1',
      jobId: 'job-failed-1',
      kind: 'worker' as const,
      agentId: 'main',
      title: '对比 Bun 与 Deno 2',
      state: 'failed' as const,
      phase: '执行失败',
      liveHint: 'user-cancelled',
      resultSummary: 'user-cancelled',
      unread: true,
      startedAt: 1000,
      updatedAt: 2000,
    }
    const completedItem = {
      id: 'job-ok-1',
      jobId: 'job-ok-1',
      kind: 'worker' as const,
      agentId: 'office-assistant',
      title: 'SQLite WAL vs PG 对比文档',
      state: 'completed' as const,
      phase: '已完成',
      liveHint: '已生成报告',
      resultSummary: '已生成报告',
      unread: true,
      startedAt: 1000,
      updatedAt: 3000,
    }

    const baseProps = {
      health: 'ok' as const,
      runningCount: 0,
      needsUserCount: 0,
      onView: vi.fn(),
      cancelWorker: vi.fn(async () => true),
      refresh: vi.fn(async () => {}),
    }

    // 1. All unread items failed/cancelled -> "任务未完成（1）" (NEVER "已完成")
    const { rerender } = render(
      <AssistantStatusCapsule
        {...baseProps}
        unreadCompletedCount={1}
        items={[failedItem]}
      />,
    )
    expect(screen.getByTestId('assistant-capsule-pill')).toHaveTextContent('任务未完成（1）')
    expect(screen.getByTestId('assistant-capsule-pill')).not.toHaveTextContent('已完成（1）')

    // 1b. Cancelled-only unread -> "任务未完成（1）"
    rerender(
      <AssistantStatusCapsule
        {...baseProps}
        unreadCompletedCount={1}
        items={[{ ...failedItem, id: 'job-cancel-1', jobId: 'job-cancel-1', state: 'cancelled' as const, phase: '已停止' }]}
      />,
    )
    expect(screen.getByTestId('assistant-capsule-pill')).toHaveTextContent('任务未完成（1）')
    expect(screen.getByTestId('assistant-capsule-pill')).not.toHaveTextContent('已完成（1）')

    // 2. Mixed unread (1 completed + 1 failed) -> "任务更新（2）"
    rerender(
      <AssistantStatusCapsule
        {...baseProps}
        unreadCompletedCount={2}
        items={[completedItem, failedItem]}
      />,
    )
    expect(screen.getByTestId('assistant-capsule-pill')).toHaveTextContent('任务更新（2）')

    // 3. All unread completed -> "已完成（1）"
    rerender(
      <AssistantStatusCapsule
        {...baseProps}
        unreadCompletedCount={1}
        items={[completedItem]}
      />,
    )
    expect(screen.getByTestId('assistant-capsule-pill')).toHaveTextContent('已完成（1）')
  })

  it('Phase 4A-3b: 偏好面板仅在有分流记录时克制展示路由概览（含 <0.1 秒、正常秒数、无耗时与零次/缺省隐藏）', async () => {
    const serverPrefs = {
      defaultNotifyPolicy: 'immediate' as const,
      quietHoursEnabled: false,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480,
      budgetNoticeEnabled: true,
      chatAppsSyncEnabled: false,
      adaptiveRoutingEnabled: true,
      desktopNotificationsEnabled: false,
      updatedAt: 1000,
    }
    const retries = 0
    const baseCounts = {
      dispatches: 0,
      confirmationsRequested: 0,
      confirmationsApproved: 0,
      confirmationsCancelled: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      retries,
    }

    const openPrefsWithRouting = async (
      routing:
        | {
            totalRoutes: number
            tier1Count: number
            tier2Count: number
            fallbackCount: number
            escalatedCount: number
            riskAlertCount: number
            budgetAlertCount: number
            avgLatencyMs: number | null
            p95LatencyMs: number | null
            bySource: Record<string, number>
          }
        | undefined,
    ) => {
      cleanup()
      const auth = createMemoryAuthSession(() => {}, 'token')
      const fetcher = vi.fn(async (url: string) => {
        if (url === '/api/assistant/preferences') {
          return Response.json({ ok: true, preferences: serverPrefs })
        }
        if (url.startsWith('/api/assistant/metrics')) {
          return Response.json({
            ok: true,
            windowHours: 168,
            counts: baseCounts,
            avgDurationMs: null,
            ...(routing !== undefined ? { routing } : {}),
            updatedAt: 2000,
          })
        }
        return Response.json({ ok: true })
      })
      vi.stubGlobal('fetch', fetcher)

      render(<AssistantStatusCapsule {...props()} auth={auth} />)
      fireEvent.click(screen.getByTestId('assistant-status-capsule'))
      const dialog = await screen.findByRole('dialog', { name: '后台任务' })
      await act(async () => {
        fireEvent.click(within(dialog).getByTestId('assistant-prefs-toggle'))
      })
      await within(dialog).findByTestId('assistant-pref-quiet-switch')
      return dialog
    }

    // 1. avgLatencyMs < 100ms -> "<0.1 秒"
    const dialogFast = await openPrefsWithRouting({
      totalRoutes: 12,
      tier1Count: 10,
      tier2Count: 2,
      fallbackCount: 0,
      escalatedCount: 0,
      riskAlertCount: 1,
      budgetAlertCount: 0,
      avgLatencyMs: 42,
      p95LatencyMs: 95,
      bySource: { local: 10, remote: 2 },
    })
    expect(await within(dialogFast).findByTestId('assistant-prefs-routing-summary')).toHaveTextContent(
      '智能分流 12 次 · 平均 <0.1 秒',
    )

    // 2. 正常秒数 (>= 100ms) -> 保留 1 位小数
    const dialogNormal = await openPrefsWithRouting({
      totalRoutes: 5,
      tier1Count: 1,
      tier2Count: 4,
      fallbackCount: 1,
      escalatedCount: 0,
      riskAlertCount: 0,
      budgetAlertCount: 1,
      avgLatencyMs: 1260,
      p95LatencyMs: 2100,
      bySource: { local: 1, remote: 4 },
    })
    expect(await within(dialogNormal).findByTestId('assistant-prefs-routing-summary')).toHaveTextContent(
      '智能分流 5 次 · 平均 1.3 秒',
    )

    // 3. avgLatencyMs 为 null -> 仅展示次数
    const dialogNoLatency = await openPrefsWithRouting({
      totalRoutes: 3,
      tier1Count: 3,
      tier2Count: 0,
      fallbackCount: 0,
      escalatedCount: 0,
      riskAlertCount: 0,
      budgetAlertCount: 0,
      avgLatencyMs: null,
      p95LatencyMs: null,
      bySource: { local: 3 },
    })
    expect(
      await within(dialogNoLatency).findByTestId('assistant-prefs-routing-summary'),
    ).toHaveTextContent('智能分流 3 次')
    expect(within(dialogNoLatency).getByTestId('assistant-prefs-routing-summary')).not.toHaveTextContent(
      '平均',
    )

    // 4. totalRoutes === 0 -> 不渲染
    const dialogZero = await openPrefsWithRouting({
      totalRoutes: 0,
      tier1Count: 0,
      tier2Count: 0,
      fallbackCount: 0,
      escalatedCount: 0,
      riskAlertCount: 0,
      budgetAlertCount: 0,
      avgLatencyMs: null,
      p95LatencyMs: null,
      bySource: {},
    })
    expect(within(dialogZero).queryByTestId('assistant-prefs-routing-summary')).toBeNull()

    // 5. routing 缺省 -> 不渲染
    const dialogMissing = await openPrefsWithRouting(undefined)
    expect(within(dialogMissing).queryByTestId('assistant-prefs-routing-summary')).toBeNull()
  })

  it('集群入口从未读直报恢复静默标记，不泄露正文、误算普通通知或代为已读', async () => {
    const onOpenCluster = vi.fn()
    const handlers = props()
    const item = (jobId: string, unread?: boolean): AssistantInflightItem => ({
      ...task, id: jobId, jobId, unread, state: 'completed', completedAt: 105_000,
      resultSummary: '仅限收件箱查看的直报正文',
    })
    const ordinary = item('cluster-notify-hub-abc123', true)
    const seen = item('cluster-notify-node-old-direct_0102', false)
    const unknown = item('cluster-notify-node-unknown-direct_0102')
    const direct = item('cluster-notify-node-a-direct_0102', true)
    const capsule = (items: AssistantInflightItem[]) => (
      <AssistantStatusCapsule {...handlers} items={items} runningCount={0} unreadCompletedCount={5} onOpenCluster={onOpenCluster} />
    )
    const initial = [ordinary, seen, unknown]
    const { rerender } = render(capsule([...initial, direct]))
    const open = async () => {
      fireEvent.click(screen.getByTestId('assistant-status-capsule'))
      return screen.findByTestId('assistant-cluster-open')
    }
    const button = await open()
    expect(button).toHaveAccessibleName('打开常驻集群，有未读岗位直报')
    expect(button.querySelector('[data-status="unread"]')).not.toBeNull()
    expect(button).not.toHaveTextContent('直报正文')
    expect(button).not.toHaveTextContent('5')
    fireEvent.click(button)
    expect(onOpenCluster).toHaveBeenCalledTimes(1)
    expect(handlers.markRead).not.toHaveBeenCalled()
    expect(handlers.markAllRead).not.toHaveBeenCalled()
    const reopened = await open()
    expect(reopened).toHaveAccessibleName('打开常驻集群，有未读岗位直报')
    rerender(capsule([...initial, { ...direct, unread: false }]))
    expect(reopened).toHaveAccessibleName('打开常驻集群')
    expect(reopened.querySelector('[data-status="unread"]')).toBeNull()
  })

  it('传入 onOpenCluster 时在个人助理顶栏展示集群入口，点击先收起抽屉再打开集群画布', async () => {
    const onOpenCluster = vi.fn()
    const { rerender } = render(<AssistantStatusCapsule {...props()} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialogWithout = await screen.findByRole('dialog', { name: '后台任务' })
    expect(within(dialogWithout).queryByTestId('assistant-cluster-open')).toBeNull()
    fireEvent.click(within(dialogWithout).getByLabelText('收起面板'))

    rerender(<AssistantStatusCapsule {...props()} onOpenCluster={onOpenCluster} />)
    fireEvent.click(screen.getByTestId('assistant-status-capsule'))
    const dialogWith = await screen.findByRole('dialog', { name: '后台任务' })
    const clusterBtn = within(dialogWith).getByTestId('assistant-cluster-open')
    expect(clusterBtn).toHaveAttribute('data-product-control')
    fireEvent.click(clusterBtn)
    expect(onOpenCluster).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: '后台任务' })).toBeNull()
  })
})
