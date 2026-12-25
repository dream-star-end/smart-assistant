import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createMemoryAuthSession } from '../../lib/authSession'
import { shotCard } from '../../lib/studio/model'
import type { StudioProjectView } from '../../lib/studio/types'
import { prefetchMarkdownImpl } from '../Markdown'
import { loadBeforeAll } from '../../test/moduleLoad'
import { preloadDirectorCards, StudioDirector, type StudioDirectorProps } from './StudioDirector'

loadBeforeAll(preloadDirectorCards)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fixture(): StudioDirectorProps {
  const view: StudioProjectView = {
    project: {
      id: 'p', title: '远行', brief: '拍一段海岸公路', status: 'running', autonomy: 'confirm',
      aspect: '16:9', fps: 24, targetSec: 30, budgetCredits: '500', spentCredits: '30',
      reservedCredits: '20', settings: {}, rev: 1, createdAt: '', updatedAt: '',
    },
    shots: ['a', 'b', 'c'].map((id, ordinal) => ({
      id, ordinal, spec: { title: `场景${id}` }, status: 'planned', activeTakeId: null,
    })),
    events: [], takes: [], assets: [], lines: [],
  }
  return {
    auth: createMemoryAuthSession(vi.fn(), 'test'), view,
    cards: view.shots.map((shot) => shotCard(view, shot)), selected: [], focusSeq: 0,
    onSelect: vi.fn(), onLocate: vi.fn(), onOpenShot: vi.fn(), onReload: vi.fn(), onClose: vi.fn(),
  }
}

const input = () => screen.getByRole('textbox', { name: '导演指令' })
const send = () => screen.getByRole('button', { name: '发送' })
const type = () => fireEvent.change(input(), { target: { value: '  改成黄昏  ' } })
const ok = () => Response.json({ eventId: 'e', annotationId: 'an', taskId: 't' })

describe('StudioDirector', () => {
  test('restore only unsent text in the same tab, subject and project; never replay canvas targets', async () => {
    const p = fixture()
    const user = (sub: string) => createMemoryAuthSession(vi.fn(), 'a.' + btoa(JSON.stringify({ sub })) + '.b')
    const request = vi.fn(async () => ok())
    vi.stubGlobal('fetch', request)
    const mount = (sub = '123', id = 'p', selected: string[] = []) =>
      render(<StudioDirector {...p} selected={selected} auth={user(sub)}
        view={{ ...p.view, project: { ...p.view.project, id } }} />)
    const before = mount('123', 'p', ['a'])
    type()
    before.unmount()
    const other = mount('456')
    expect(input()).toHaveValue('')
    other.unmount()
    const elsewhere = mount('123', 'other')
    expect(input()).toHaveValue('')
    elsewhere.unmount()
    const restored = mount()
    expect(input()).toHaveValue('  改成黄昏  ')
    expect(screen.getByText(/已恢复文字草稿/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /移除镜头/ })).toBeNull()
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(send())
    await waitFor(() => expect(input()).toHaveValue(''))
    expect(request).toHaveBeenCalledOnce()
    restored.unmount()
    mount()
    expect(input()).toHaveValue('')
    expect(screen.queryByText(/已恢复文字草稿/)).toBeNull()
  })

  test('real cards, one annotation despite lifecycle events, and real shot/candidate links', async () => {
    const props = fixture()
    const { view } = props
    view.shots[1].status = 'needs_user'
    view.annotations = [{
      id: 'an', targetKind: 'shot', targetId: 'b', kind: 'text', text: '调整逆光',
      takeId: null, tStartMs: null, tEndMs: null, geom: null, status: 'sent',
      createdAt: '2026-01-01T00:00:00Z', appliedTakeId: null,
      interpretation: { op: 'redo', explanation: '加一点暖光', confidence: null, state: 'running', error: null },
    }]
    view.annotations.push({ ...view.annotations[0], id: 'x', text: '不应显示的草稿', status: 'draft' })
    view.events = [
      { id: '3', ts: '', type: 'annotation.interpreted', payload: { annotationId: 'an', message: 'agent 理解为：加一点暖光' } },
      { id: '2', ts: '', type: 'director.message', payload: { annotationId: 'an', message: '你对导演说：调整逆光' } },
      { id: '1', ts: '', type: 'shot.retry', payload: { shotId: 'c', message: '自动重拍' } },
    ]
    view.takes = [1, 2].map((version) => ({
      id: `t${version}`, ownerId: 'b', ownerKind: 'shot_frame', version, blobSha: `sha${version}`,
      provider: 'p', model: 'm', op: 'image', status: 'succeeded', errorCode: null, costCredits: '2',
      qa: null, createdAt: '', finishedAt: null,
    }))
    props.cards = view.shots.map((s) => shotCard(view, s))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url: '/signed-frame', expiresInSeconds: 900 })))
    render(<StudioDirector {...props} />)
    expect(screen.getAllByTestId('user-row')).toHaveLength(2)
    expect(screen.getByText(view.project.brief)).toBeVisible()
    expect(screen.getAllByText(/调整逆光/)).toHaveLength(1)
    expect(screen.getAllByText(/加一点暖光/)).toHaveLength(1)
    expect(screen.queryByText(/草稿/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '定位到镜头 03' }))
    expect(props.onLocate).toHaveBeenCalledWith('c')
    const review = screen.getByRole('button', { name: /对比候选版本/ })
    await waitFor(() => expect(review.querySelector('img')).toHaveAttribute('src', '/signed-frame'))
    fireEvent.click(review)
    expect(props.onOpenShot).toHaveBeenCalledWith('b')
    fireEvent.click(screen.getByRole('button', { name: '项目记录' }))
    expect(screen.getByText(/自动重拍/)).toBeVisible()
    expect(screen.queryByText(/调整逆光/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '收起导演会话' }))
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  test('creative plan: review source, model and cost before one explicit confirmation, including planning', async () => {
    const props = fixture()
    props.view.project.status = 'planning'
    props.view.assets = [{
      id: 'rec', name: '外景收音', kind: 'upload', locked: false, blobSha: 'wav',
      voiceId: null, descriptor: null, createdAt: '', meta: { mime: 'audio/wav' },
    }]
    props.view.annotations = [{
      id: 'batch', targetKind: 'shot', targetId: 'b', kind: 'text', text: '配图和转写',
      takeId: null, tStartMs: null, tEndMs: null, geom: null, status: 'sent',
      createdAt: '2026-01-01T00:00:00Z', appliedTakeId: null,
      interpretation: {
        op: 'create_media', explanation: '两项候选', confidence: 1, state: null, error: null,
        quotes: [0, 14], jobs: [
          { kind: 'captions', sourceId: 'rec', shotId: 'b' },
          { kind: 'flow', mode: 't2i', model: 'nano3', prompt: '傍晚', aspect: '16:9' },
        ],
      },
    }]
    const request = vi.fn(async (_url: string) => Response.json({ ok: true }))
    vi.stubGlobal('fetch', request)
    render(<StudioDirector {...props} />)
    expect(screen.getByText(/Gemini STT.*外景收音/)).toBeVisible()
    expect(screen.getByText(/nano3.*14 积分/)).toBeVisible()
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(props.onReload).toHaveBeenCalledOnce())
    expect(request).toHaveBeenCalledOnce()
    expect(String(request.mock.calls[0]?.[0])).toContain('/annotations/batch/apply')
  })

  test('controlled references, focus, IME and precise wire payload', async () => {
    const props = fixture()
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ok())
    vi.stubGlobal('fetch', fetch)
    const { rerender } = render(<StudioDirector {...props} />)
    fireEvent.change(screen.getByLabelText('添加镜头引用'), { target: { value: 'b' } })
    expect(props.onSelect).toHaveBeenCalledWith(['b'])
    rerender(<StudioDirector {...props} selected={['b']} focusSeq={1} />)
    expect(input()).toHaveFocus()
    fireEvent.click(screen.getByLabelText('移除镜头 02引用'))
    expect(props.onSelect).toHaveBeenLastCalledWith([])
    fireEvent.click(screen.getByText('清空引用'))
    expect(props.onSelect).toHaveBeenCalledTimes(3)
    type()
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })
    expect(fetch).not.toHaveBeenCalled()
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(input()).toHaveValue(''))
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/studio/projects/p/director-messages')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ text: '改成黄昏', targetShotId: 'b' })
    expect(props.onReload).toHaveBeenCalledOnce()
    expect(screen.queryByText('改成黄昏')).toBeNull()
  })

  test('multi-send collects every failure, only retries failures, even before controlled selection changes', async () => {
    const props = fixture()
    const sent: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const id = JSON.parse(String(init.body)).targetShotId
      sent.push(id)
      if (sent.length <= 3 && id !== 'b') {
        return Response.json({ error: { code: 'STUDIO_BUDGET_EXCEEDED' } }, { status: 409 })
      }
      return ok()
    }))
    render(<StudioDirector {...props} selected={['a', 'b', 'b', 'c']} />)
    type()
    fireEvent.click(send())
    fireEvent.keyDown(input(), { key: 'Enter' })
    const alert = within(await screen.findByRole('alert'))
    expect(alert.getByText(/镜头 01：积分不足/)).toBeVisible()
    expect(alert.getByText(/镜头 03：积分不足/)).toBeVisible()
    expect(screen.getByText('已用 30 积分')).toBeVisible()
    expect(screen.queryByText(/预算 500/)).toBeNull()
    expect(sent).toEqual(['a', 'b', 'c'])
    expect(props.onSelect).toHaveBeenCalledWith(['a', 'c'])
    expect(input()).toHaveValue('  改成黄昏  ')
    fireEvent.click(send())
    await waitFor(() => expect(input()).toHaveValue(''))
    expect(sent).toEqual(['a', 'b', 'c', 'a', 'c'])
    expect(props.onReload).toHaveBeenCalledTimes(2)
  })

  test.each(['project', 'epoch', 'session', 'terminal', 'unmount'])('stops pending batches on %s change', async (change) => {
    const props = { ...fixture(), selected: ['a', 'b'] }
    let finish!: (response: Response) => void
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve }))
    vi.stubGlobal('fetch', fetch)
    const { rerender, unmount } = render(<StudioDirector {...props} />)
    type()
    fireEvent.click(send())
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    if (change === 'unmount') unmount()
    else if (change === 'session') rerender(<StudioDirector {...props} auth={fixture().auth} />)
    else if (change === 'epoch') act(() => { props.auth.beginIdentity() })
    else {
      const project = { ...props.view.project }
      if (change === 'terminal') project.status = 'done'
      else project.id = 'other'
      rerender(<StudioDirector {...props} view={{ ...props.view, project }} />)
    }
    await act(async () => finish(ok()))
    expect(fetch).toHaveBeenCalledOnce()
    expect(props.onReload).not.toHaveBeenCalled()
    expect(props.onSelect).not.toHaveBeenCalled()
    if (change === 'terminal') {
      expect(input()).toBeDisabled()
      expect(input()).toHaveValue('  改成黄昏  ')
    }
    if (change === 'project' || change === 'epoch' || change === 'session') expect(input()).toHaveValue('')
  })

  test.each(['paused', 'awaiting_user'] as const)('continues %s through the matching Studio endpoint', async (status) => {
    const props = fixture()
    props.view.project.status = status
    props.view.project.settings = { awaitingReason: 'provider_failure' }
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ project: props.view.project }))
    vi.stubGlobal('fetch', fetch)
    render(<StudioDirector {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(props.onReload).toHaveBeenCalledOnce())
    expect(fetch.mock.calls[0][0]).toBe(`/api/studio/projects/p/${status === 'paused' ? 'resume' : 'approve'}`)
  })

  test('invalid IDs do not silently become project instructions; empty selection does', async () => {
    const props = fixture()
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ok())
    vi.stubGlobal('fetch', fetch)
    const { rerender } = render(<StudioDirector {...props} selected={['removed']} />)
    type()
    expect(send()).toBeDisabled()
    rerender(<StudioDirector {...props} />)
    fireEvent.click(send())
    await waitFor(() => expect(props.onReload).toHaveBeenCalledOnce())
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ text: '改成黄昏' })
  })
})

test('mixed canvas references travel once with each explicit target, never as shot ids or signed media', async () => {
  const props = fixture()
  const calls:unknown[]=[]
  vi.stubGlobal('fetch',vi.fn(async (_:unknown,init?:RequestInit)=>{
    calls.push(JSON.parse(String(init?.body)))
    return ok()
  }))
  props.selected=['a']
  props.references=[
    {key:'asset:ref',label:'参考图',kind:'image',resource:'ref',origin:'asset',sha:'private-sha',status:'已上传'},
    {key:'note:one',label:'旁白',kind:'note',resource:'note:one',origin:'note',text:'日出',status:'本标签页'},
  ]
  props.onDropReference=vi.fn()
  const {rerender}=render(<StudioDirector {...props}/>)
  type()
  expect(calls).toEqual([])
  rerender(<StudioDirector {...props} missingReference/>)
  expect(send()).toBeDisabled()
  rerender(<StudioDirector {...props}/>)
  fireEvent.click(send())
  await waitFor(()=>expect(props.onReload).toHaveBeenCalledOnce())
  expect(calls).toEqual([{targetShotId:'a',text:expect.stringContaining('"sourceId":"ref"')}])
  expect(JSON.stringify(calls)).toContain('日出')
  expect(JSON.stringify(calls)).not.toContain('private-sha')
  fireEvent.click(screen.getByRole('button',{name:'移除素材引用 参考图'}))
  expect(props.onDropReference).toHaveBeenCalledWith('asset:ref')
})

test('a discussion uses normal chat rendering, with no action, stale queued message or raw plan', async () => {
  const props = fixture()
  props.view.project.status = 'awaiting_user'
  props.view.project.settings = { awaitingReason: 'provider_failure' }
  props.view.events = [
    { id: '3', ts: '', type: 'plan.delta', payload: { delta: 'partial-json' } },
    { id: '2', ts: '', type: 'take.queued', payload: {} },
    { id: '1', ts: '', type: 'project.awaiting_user', payload: { message: '预检没有通过' } },
  ]
  props.view.annotations = [{ id: 'note', targetKind: 'project', targetId: 'p', kind: 'text',
    text: '怎么剪？', takeId: null, tStartMs: null, tEndMs: null, geom: null, status: 'sent',
    createdAt: '', appliedTakeId: null,
    interpretation: { op: null, explanation: '**慢推**，然后切入远景。', confidence: 1,
      state: null, error: null, reply: true },
  }]
  // Wait for the actual lazy chat chunk, not a one-second DOM polling race against its import.
  await prefetchMarkdownImpl()
  render(<StudioDirector {...props} />)
  expect(screen.getByText('慢推').tagName).toBe('STRONG')
  expect(screen.getByText(/预检没有通过/)).toBeVisible()
  expect(screen.queryByText(/已加入生成队列|partial-json|没看懂|确认执行|不采用/)).toBeNull()
  expect(screen.getByText(/GPT-6.3 Astra · xhigh/)).toBeVisible()
})
