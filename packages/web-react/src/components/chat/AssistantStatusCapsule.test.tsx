import '@testing-library/jest-dom/vitest'
import type { AssistantInflightItem } from '@openclaude/protocol'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantEmptyState } from './AssistantEmptyState'
import { AssistantStatusCapsule } from './AssistantStatusCapsule'

afterEach(cleanup)

const task: AssistantInflightItem = {
  id: 'job-1', kind: 'worker', jobId: 'job-1', parentSessionId: 'web-1',
  agentId: 'main', title: '竞品调研', state: 'running',
  liveHint: '已整理三款产品', routeSummary: '由研究助理跟进', startedAt: 1, updatedAt: 2,
}

function props() {
  return {
    health: 'ok' as const, items: [task], runningCount: 1, needsUserCount: 0, unreadCompletedCount: 0,
    onView: vi.fn(), cancelWorker: vi.fn().mockResolvedValue(true), refresh: vi.fn(),
  }
}

describe('个人助理', () => {
  it('空闲时不占位，已读历史不让胶囊常驻', () => {
    const view = render(<AssistantStatusCapsule {...props()} items={[]} runningCount={0} />)
    expect(view.container).toBeEmptyDOMElement()
    view.rerender(<AssistantStatusCapsule {...props()} items={[{ ...task, state: 'completed' }]} runningCount={0} />)
    expect(view.container).toBeEmptyDOMElement()
  })

  it('呼吸胶囊展开人话进展，停止带上父会话，查看跳回原对话', async () => {
    const p = props()
    render(<AssistantStatusCapsule {...p} />)
    const trigger = screen.getByRole('button', { name: /后台处理中（1）.*竞品调研/ })
    expect(trigger.querySelector('.oc-status-breathe')).not.toBeNull()
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '后台任务' })
    expect(dialog).toHaveClass('oc-surface-popover', 'z-[var(--z-popover-portal)]')
    for (const copy of ['进行中', task.title, task.liveHint, '由研究助理跟进']) {
      expect(within(dialog).getByText(copy)).toBeVisible()
    }
    for (const button of screen.getAllByRole('button')) expect(button).toHaveAttribute('data-product-control')
    fireEvent.click(within(dialog).getByRole('button', { name: '停止' }))
    expect(p.cancelWorker).toHaveBeenCalledWith('job-1', 'web-1')
    await within(dialog).findByRole('button', { name: '停止' })
    fireEvent.click(within(dialog).getByRole('button', { name: '查看' }))
    expect(p.onView).toHaveBeenCalledWith('web-1')
  })

  it('降级时不能误判为空，可主动刷新', async () => {
    const p = props()
    render(<AssistantStatusCapsule {...p} health="degraded" items={[]} runningCount={0} />)
    fireEvent.click(screen.getByRole('button', { name: '状态同步中' }))
    fireEvent.click(await screen.findByRole('button', { name: '刷新' }))
    expect(p.refresh).toHaveBeenCalledOnce()
  })

  it('待确认优先，查看托管对话使用 sessionId，终态不提供停止', async () => {
    const p = props()
    render(<AssistantStatusCapsule {...p} runningCount={0} needsUserCount={1} items={[
      { ...task, state: 'needs_user', kind: 'managed_session', sessionId: 'web-target' },
      { ...task, id: '2', state: 'failed' }, { ...task, id: '3', state: 'completed' },
    ]} />)
    fireEvent.click(screen.getByRole('button', { name: /待你确认/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('已失败')
    expect(dialog).toHaveTextContent('已完成')
    expect(within(dialog).queryByRole('button', { name: '停止' })).toBeNull()
    fireEvent.click(within(dialog).getAllByRole('button', { name: '查看' })[0]!)
    expect(p.onView).toHaveBeenCalledWith('web-target')
  })

  it('三枚灵感按钮直接发送，并在发送中防重复点击', () => {
    const send = vi.fn(() => new Promise(() => {}))
    render(<AssistantEmptyState disabled={false} onSend={send} />)
    const actions = screen.getAllByRole('button')
    expect(actions).toHaveLength(3)
    for (const action of actions) expect(action).toHaveAttribute('data-product-control')
    fireEvent.click(actions[1]!)
    fireEvent.click(actions[0]!)
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('晚餐'))
  })
})
