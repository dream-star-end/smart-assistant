import '@testing-library/jest-dom/vitest'
import type { AssistantInflightItem, PendingDecisionItem } from '@openclaude/protocol/browser'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getOrCreatePendingDecisionsHub } from '../../hooks/usePendingDecisionsHub'
import { useAssistantPendingDecisions } from '../../hooks/useAssistantPendingDecisions'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantConfirmationBanner } from './AssistantConfirmationBanner'
import { AssistantDecisionQueue } from './AssistantDecisionQueue'

function project(id: string, overrides: Partial<PendingDecisionItem> = {}): PendingDecisionItem {
  return {
    id: `taskboard:${id}@v7`,
    sourceId: `${id}@v7`,
    source: 'taskboard',
    userId: '42',
    sessionId: null,
    title: `核对项目 ${id}`,
    summary: `交付说明 ${id}`,
    riskLevel: 'medium',
    status: 'pending',
    metadata: { ticketId: id, priority: 'P2', version: 7, approveTargetStatus: 'done' },
    createdAt: '2026-12-17T00:00:00Z',
    expiresAt: null,
    allowedActions: ['approve', 'deny'],
    ...overrides,
  }
}

const a = project('A')
const b = project('B', { riskLevel: 'low' })
const high = project('紧急', { riskLevel: 'high' })
const handoff = project('接管', { source: 'browser_handoff', id: 'browser_handoff:browser' })

function setup(
  items: PendingDecisionItem[],
  onPost: () => Promise<Response> = async () => Response.json({ ok: true }),
  onDetail?: () => Response,
) {
  const auth = createMemoryAuthSession(() => {}, 'test-token')
  const posts: { path: string; body: Record<string, unknown> }[] = []
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/me/pending-decisions?status=pending') return Response.json({ items })
    if (path === '/api/board/tickets/A?expand=stage,execution' && onDetail) return onDetail()
    if (path === '/api/board/runs/r1')
      return Response.json({
        run: { id: 'r1', ticketId: 'A', summary: '回归完成', status: 'succeeded' },
      })
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(init.body)) })
      return onPost()
    }
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetcher)
  return { auth, posts, fetcher }
}

async function openFirst() {
  fireEvent.click(await screen.findByRole('button', { name: /项目待确认/ }))
  fireEvent.click(screen.getByRole('button', { name: a.title }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('个人助理项目待确认', () => {
  it('上次的高风险列表不能从输入框横幅绕过同步失败保护', () => {
    const retrySync = vi.fn()
    const resolve = vi.fn()
    render(<AssistantConfirmationBanner items={[]} pendingDecisions={[high, handoff]}
      retrySync={retrySync} resolvePendingDecision={resolve} resolveConfirmation={resolve} />)
    const bar = within(screen.getByTestId('assistant-confirmation-banner'))
    expect(bar.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(bar.getByRole('button', { name: '重新同步' }))
    expect(retrySync).toHaveBeenCalledOnce()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('默认保留原入口；显式有队列时仅移走普通任务，强风险、接管、权限、外写及预算仍即时展示', () => {
    const props = {
      items: [],
      resolveConfirmation: async () => true,
      resolvePendingDecision: async () => ({ ok: true }),
    }
    const view = render(<AssistantConfirmationBanner {...props} pendingDecisions={[a]} />)
    expect(screen.getByTestId('assistant-confirmation-banner')).toHaveTextContent(a.title)
    view.rerender(
      <AssistantConfirmationBanner {...props} decisionQueueAvailable pendingDecisions={[a, b]} />,
    )
    expect(view.container).toBeEmptyDOMElement()
    for (const immediate of [
      high,
      project('高危', { riskLevel: 'critical' }),
      project('优先', { metadata: { priority: 'P1' } }),
      project('外发', { source: 'connector_write' }),
      project('权限', { source: 'turn_permission' }),
      handoff,
    ]) {
      view.rerender(
        <AssistantConfirmationBanner
          {...props}
          decisionQueueAvailable
          pendingDecisions={[a, immediate, b]}
        />,
      )
      expect(screen.getByTestId('assistant-confirmation-banner')).toHaveTextContent(immediate.title)
      expect(screen.queryByTestId('assistant-confirm-banner-count')).toBeNull()
    }
    expect(screen.getByRole('button', { name: '接管浏览器' })).toBeInTheDocument()
    const riskConfirmation: AssistantInflightItem = {
      id: 'x',
      agentId: 'main',
      kind: 'worker',
      title: '操作确认',
      state: 'needs_user',
      liveHint: '',
      confirmationId: 'confirmation',
      confirmationKind: 'risk',
      startedAt: 1,
      updatedAt: 1,
    }
    view.rerender(
      <AssistantConfirmationBanner
        {...props}
        items={[riskConfirmation]}
        decisionQueueAvailable
        pendingDecisions={[a, handoff]}
      />,
    )
    expect(screen.getByTestId('assistant-confirmation-banner')).toHaveAttribute(
      'data-confirmation-kind',
      'risk',
    )
    expect(screen.getByTestId('assistant-confirm-banner-count')).toHaveTextContent(
      '共 2 项待确认',
    )
    // Legacy budget confirmations are retired and must not render as an approval card
    view.rerender(
      <AssistantConfirmationBanner
        {...props}
        items={[{ ...riskConfirmation, confirmationKind: 'budget' }]}
        decisionQueueAvailable
        pendingDecisions={[]}
      />,
    )
    expect(screen.queryByTestId('assistant-confirmation-banner')).toBeNull()
  })

  it('与助理共享一次列表请求，逐项展开、核对完整任务及阶段，再按原版号逐个批准或退回', async () => {
    const { auth, posts, fetcher } = setup(
      [
        a,
        b,
        a,
        high,
        handoff,
        project('交互', { metadata: { requiresInteractiveAnswer: true } }),
        project('不可批准', { allowedActions: ['deny'] }),
        project('过期', { status: 'expired' }),
      ],
      undefined,
      () =>
        Response.json({
          ticket: { id: 'A', body: '完整验收标准', version: 7, status: 'waiting_human' },
          stage: { name: '人工验收' },
          execution: { id: 'r1', ticketId: 'A', summary: null },
        }),
    )
    function Surfaces() {
      const pending = useAssistantPendingDecisions({ auth, enabled: true, wsConnected: true })
      return (
        <>
          <output data-testid="remaining">{pending.items.map((item) => item.id).join(',')}</output>
          <AssistantDecisionQueue auth={auth} />
        </>
      )
    }
    render(<Surfaces />)
    const toggle = await screen.findByRole('button', { name: /项目待确认/ })
    expect(within(toggle).getByText('3')).toBeInTheDocument()
    expect(toggle).toHaveTextContent('集中查看')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(a.title)).toBeNull()
    fireEvent.click(toggle)
    const queue = within(screen.getByTestId('assistant-decision-queue'))
    expect(queue.getAllByRole('button')).toHaveLength(4)
    expect(queue.getByText('重要')).toBeInTheDocument()
    expect(queue.queryByRole('button', { name: '批准' })).toBeNull()
    fireEvent.click(queue.getByRole('button', { name: a.title }))
    expect(queue.getByText('版本 v7')).toBeInTheDocument()
    expect(queue.getByText(a.summary)).toBeInTheDocument()
    fireEvent.click(queue.getByRole('button', { name: '查看完整任务' }))
    expect(await queue.findByText('完整验收标准')).toBeInTheDocument()
    expect(queue.getByText('人工验收')).toBeInTheDocument()
    expect(queue.getByText('回归完成')).toBeInTheDocument()
    expect(posts).toHaveLength(0)
    fireEvent.click(queue.getByRole('button', { name: '批准' }))
    await waitFor(() => expect(queue.queryByText(a.title)).toBeNull())
    expect(screen.getByTestId('remaining')).not.toHaveTextContent(a.id)
    expect(screen.getByTestId('remaining')).toHaveTextContent(b.id)
    expect(queue.queryByRole('button', { name: '批准' })).toBeNull()
    expect(posts).toHaveLength(1)
    fireEvent.click(queue.getByRole('button', { name: b.title }))
    fireEvent.click(queue.getByRole('button', { name: '退回' }))
    await waitFor(() => expect(queue.queryByText(b.title)).toBeNull())
    expect(queue.getByText(high.title)).toBeInTheDocument()
    expect(posts).toEqual([
      {
        path: '/api/me/pending-decisions/taskboard%3AA%40v7/resolve',
        body: expect.objectContaining({
          decision: 'approve',
          idempotencyKey: 'web-assistant-taskboard:A@v7-approve',
        }),
      },
      {
        path: '/api/me/pending-decisions/taskboard%3AB%40v7/resolve',
        body: expect.objectContaining({
          decision: 'deny',
          idempotencyKey: 'web-assistant-taskboard:B@v7-deny',
        }),
      },
    ])
  })

  it('完整任务已换版时禁用旧轮操作，刷新也不自动批准', async () => {
    const { auth, posts } = setup([a], undefined, () =>
      Response.json({
        ticket: { id: 'A', version: 8, status: 'waiting_human', body: '新版' },
      }),
    )
    render(<AssistantDecisionQueue auth={auth} />)
    await openFirst()
    fireEvent.click(screen.getByRole('button', { name: '查看完整任务' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('版本或状态已变更')
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
    expect(screen.queryByRole('button', { name: '退回' })).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '刷新' })))
    expect(posts).toHaveLength(0)
  })

  it('末项提交时防连击，失败回滚后保留提示与重试，不提供未授权的退回', async () => {
    let finish!: (res: Response) => void
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    const { auth, posts } = setup([{ ...a, allowedActions: ['approve'] }], () => pending)
    render(<AssistantDecisionQueue auth={auth} />)
    await openFirst()
    expect(screen.queryByRole('button', { name: '退回' })).toBeNull()
    const approve = screen.getByRole('button', { name: '批准' })
    fireEvent.click(approve)
    expect(approve).toBeDisabled()
    fireEvent.click(approve)
    await act(async () => finish(new Response(null, { status: 500 })))
    expect(await screen.findByRole('alert')).toHaveTextContent('提交失败，请重试')
    expect(screen.getByRole('button', { name: '批准' })).toBeEnabled()
    expect(posts).toHaveLength(1)
  })

  it('409 自动同步但不重放，原项目消失也能看到冲突提示，新版须重新打开', async () => {
    const items = [a]
    const { auth, posts } = setup(items, async () => {
      items[0] = project('A', { id: 'taskboard:A@v8', sourceId: 'A@v8', title: '新版任务' })
      return new Response(null, { status: 409 })
    })
    render(<AssistantDecisionQueue auth={auth} />)
    await openFirst()
    fireEvent.click(screen.getByRole('button', { name: '退回' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('已变更或已被处理')
    expect(await screen.findByRole('button', { name: '新版任务' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
    expect(posts).toHaveLength(1)
  })

  it('503 保留上次确认内容但暂停批准和退回，重试成功恢复；初次 503 不得被当作空队列', async () => {
    const { auth, fetcher, posts } = setup([a])
    const unavailable = () => new Response(null, { status: 503 })
    fetcher.mockResolvedValueOnce(unavailable())
    render(<AssistantDecisionQueue auth={auth} />)
    expect(await screen.findByText('项目待确认暂时无法同步')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await openFirst()
    fetcher.mockResolvedValueOnce(unavailable())
    await act(async () => {
      await getOrCreatePendingDecisionsHub(auth).controller.refresh({ force: true })
    })
    expect(screen.getByText('项目待确认暂时无法同步')).toBeVisible()
    expect(screen.getByText(a.summary)).toBeVisible()
    expect(screen.getByRole('button', { name: '批准' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '退回' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '批准' })).toBeEnabled())
    expect(posts).toHaveLength(0)
  })

  it('项目来源不可用时保留重试入口，重试成功后显示真实队列', async () => {
    const { auth, fetcher } = setup([a])
    fetcher.mockResolvedValueOnce(
      Response.json({
        items: [handoff],
        warnings: [{ source: 'taskboard', code: 'SOURCE_UNAVAILABLE', message: 'offline' }],
      }),
    )
    render(<AssistantDecisionQueue auth={auth} />)
    expect(await screen.findByText('项目待确认暂时无法同步')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await openFirst()
    expect(screen.queryByText('项目待确认暂时无法同步')).toBeNull()
    expect(screen.getByText(a.summary)).toBeInTheDocument()
  })

  it('更换身份后清除展开与在途状态，迟到的提交失败不会串到新账号', async () => {
    let finish!: (res: Response) => void
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    const items = [a]
    const { auth } = setup(items, () => pending)
    render(<AssistantDecisionQueue auth={auth} />)
    await openFirst()
    fireEvent.click(screen.getByRole('button', { name: '批准' }))
    items[0] = b
    await act(async () => {
      auth.commitToken(auth.beginIdentity(), 'next-account')
    })
    await act(async () => finish(new Response(null, { status: 500 })))
    expect(await screen.findByRole('button', { name: /项目待确认/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /项目待确认/ }))
    expect(screen.getByRole('button', { name: b.title })).toBeEnabled()
    expect(screen.queryByText(a.title)).toBeNull()
  })
})
