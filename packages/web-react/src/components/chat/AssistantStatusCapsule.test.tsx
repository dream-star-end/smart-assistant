import '@testing-library/jest-dom/vitest'
import type { AssistantInflightItem } from '@openclaude/protocol/browser'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantEmptyState } from './AssistantEmptyState'
import { AssistantStatusCapsule, formatElapsed } from './AssistantStatusCapsule'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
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

    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '后台任务' })
    expect(dialog).toHaveClass('oc-surface-popover', 'z-[var(--z-popover-portal)]')
    expect(within(dialog).getByText('正在汇总三款产品差异')).toBeVisible()
    for (const button of screen.getAllByRole('button')) expect(button).toHaveAttribute('data-product-control')

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '停止' }))
    })
    expect(p.cancelWorker).toHaveBeenCalledWith('job-1', 'web-1')
    fireEvent.click(within(dialog).getByRole('button', { name: '查看' }))
    expect(p.onView).toHaveBeenCalledWith('web-1')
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
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('晚餐'))
  })
})
