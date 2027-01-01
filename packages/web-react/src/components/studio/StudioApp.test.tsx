import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'

vi.mock('../../lib/api', () => ({
  callWithRefresh: async (_auth: unknown, call: (token: string) => Promise<Response>) =>
    call('token'),
  bearerHeaders: () => ({ Authorization: 'Bearer token' }),
  assertAuthResponseCurrent: () => {},
  AuthEpochStaleError: class AuthEpochStaleError extends Error {},
  fetchAuthenticated: async (_auth: unknown, path: string, init?: RequestInit) =>
    fetch(path, {
      ...init,
      credentials: 'include',
      headers: {
        Authorization: 'Bearer token',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    }),
  api: {
    getPublicModels: async () => ({ models: [], lockedModels: [] }),
  },
}))

import { __resetStudioProbeCache } from '../../hooks/useStudioProviders'
import { STUDIO_PUSH_EVENT } from '../../lib/studio/push'
import type { ProvidersView, StudioProject, StudioProjectView } from '../../lib/studio/types'
import { StudioApp } from './StudioApp'
import { loadBeforeAll } from '../../test/moduleLoad'

loadBeforeAll(() => import('./LegacyStudioWorkspace'))

const ID = '11111111-2222-4333-8444-555555555555'

const PROVIDERS: ProvidersView = {
  kinds: [
    {
      kind: 'image',
      state: 'ready',
      providers: [
        {
          id: 'gpt-image',
          label: 'GPT Image',
          state: 'ready',
          models: [
            { id: 'gpt-image-2', label: 'gpt-image-2', ops: ['image.generate'], isDefault: true },
          ],
        },
      ],
    },
    {
      kind: 'video',
      state: 'offline',
      providers: [
        { id: 'muse-video', label: 'Muse', state: 'offline', reason: 'BRIDGE_OFFLINE', models: [] },
      ],
    },
    {
      kind: 'voice',
      state: 'unconfigured',
      providers: [
        {
          id: 'minimax-speech',
          label: 'MiniMax 语音',
          state: 'unconfigured',
          reason: 'MISSING_KEY',
          models: [],
        },
      ],
    },
    { kind: 'music', state: 'unconfigured', reason: 'NO_PROVIDER', providers: [] },
  ],
}

function project(over: Partial<StudioProject> = {}): StudioProject {
  return {
    id: ID,
    title: '冬日来客',
    brief: '拍一条 30 秒的冬日红狐短片',
    status: 'draft',
    autonomy: 'max',
    aspect: '16:9',
    fps: 24,
    targetSec: 30,
    budgetCredits: '2000',
    spentCredits: '0',
    reservedCredits: '0',
    settings: {},
    rev: 1,
    createdAt: '2026-10-23T00:00:00Z',
    updatedAt: '2026-10-23T00:00:00Z',
    ...over,
  }
}

function progressingView(stage: 'brief' | 'board' | 'voice' | 'final'): StudioProjectView {
  return {
    project: project({
      status: stage === 'brief' ? 'planning' : stage === 'final' ? 'composing' : 'running',
    }),
    shots:
      stage === 'brief'
        ? []
        : [
            {
              id: 's0',
              ordinal: 0,
              spec: { title: '晨雾', durationSec: 5 },
              status: stage === 'board' ? 'planned' : 'ready',
              activeTakeId: null,
            },
          ],
    lines:
      stage === 'voice' || stage === 'final'
        ? [
            {
              id: 'l0',
              shotId: 's0',
              ordinal: 0,
              speakerAssetId: null,
              text: '清晨的森林醒来了',
              emotion: null,
              speed: null,
              status: stage === 'voice' ? 'generating' : 'ready',
              activeTakeId: stage === 'voice' ? null : 't-line',
            },
          ]
        : [],
    assets: [],
    takes: [],
    events: [],
  }
}

function pushProject() {
  fireEvent(window, new CustomEvent(STUDIO_PUSH_EVENT, { detail: { projectId: ID } }))
}

type Handler = (init?: RequestInit) => { status: number; body: unknown }
let routes: Record<string, Handler>
let calls: Array<{ method: string; path: string; body?: unknown }>

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  __resetStudioProbeCache()
  calls = []
  routes = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const path = String(input)
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const h = routes[`${method} ${path.split('?')[0]}`]
      if (!h) return json(404, { error: { code: 'NOT_FOUND' } })
      const r = h(init)
      return json(r.status, r.body)
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
})

const auth = createMemoryAuthSession(() => {}, 'token')

function mount(path: string) {
  history.replaceState(null, '', path)
  return render(<StudioApp auth={auth} theme="light" onCycleTheme={() => {}} />)
}

describe('StudioApp (OCV5-593)', () => {
  test('a 404 from /providers shows the quiet "not open" page, never an error', async () => {
    mount('/studio')
    expect(await screen.findByText('媒体工坊暂未开放')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '回到对话' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('a blank canvas creates one confirm-only draft without scheduling generation',async()=>{
    routes['GET /api/studio/providers']=()=>({status:200,body:PROVIDERS})
    routes['GET /api/studio/projects']=()=>({status:200,body:{projects:[],next:null}})
    routes['POST /api/studio/projects']=()=>({status:201,body:{project:project()}})
    routes[`GET /api/studio/projects/${ID}`]=()=>({status:200,body:{
      project:project(),shots:[],lines:[],assets:[],takes:[],events:[],
    }})
    mount('/studio')
    fireEvent.click(await screen.findByRole('button',{name:'空白画布'}))
    await screen.findByTestId('studio-canvas')
    expect(location.pathname).toBe(`/studio/p/${ID}`)
    expect(calls.filter(c=>c.method!=='GET').map(c=>[c.path,c.body])).toEqual([
      ['/api/studio/projects',{title:'',aspect:'16:9',autonomy:'confirm'}],
    ])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('region',{name:'分镜剪辑'})).toBeNull()
  })

  test('film list: 21 projects, no detail or ticket fan-out, old film during a retry and no page reset', async () => {
    const summary = {
      shotCount: 4, readyCount: 3, running: 0, failed: 0, stale: true, filmTakeId: 'film',
      durationMs: 12100, version: 2, coverSha: 'c'.repeat(64), coverUrl: '/api/studio/blobs/poster?ticket=example',
    }
    const first = Array.from({ length: 20 }, (_, i) => project({
      id: ID.slice(0, -2) + String(i).padStart(2, '0'), title: '作品 ' + i,
    }))
    const last = project({ title: '山顶', summary })
    first[2] = { ...first[2]!, status: 'running', summary: { ...summary, running: 1 } }
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes['GET /api/studio/projects'] = () => ({
      status: 200, body: calls.at(-1)!.path.includes('?before=')
        ? { projects: [first[19], last], next: null }
        : { projects: first, next: 'cursor-next' },
    })
    mount('/studio')
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
    const old = await screen.findByRole('button', { name: '打开项目 山顶' })
    expect(screen.getAllByTestId('studio-project-card')).toHaveLength(21)
    expect(old).toHaveTextContent('可播 v2')
    expect(old).toHaveTextContent('12.1 秒')
    expect(old).toHaveTextContent('有修改未导出')
    const retry = screen.getByRole('button', { name: '打开项目 作品 2' })
    expect(retry).toHaveTextContent('生成中')
    expect(retry).toHaveTextContent('已完成 3/4 镜')
    expect(retry).toHaveTextContent('可播 v2')
    fireEvent.click(screen.getByRole('button', { name: '已完成' }))
    expect(screen.getAllByTestId('studio-project-card')).toHaveLength(2)
    expect(calls.filter(c => c.path.includes('/projects') || c.path.includes('/blobs/')).map(c => c.path))
      .toEqual(['/api/studio/projects', '/api/studio/projects?before=cursor-next'])
  })

  test('home: empty project list, automatic finishing can be turned off, 全自动开拍 creates, starts and lands on planning', async () => {
    let status: StudioProject['status'] = 'draft'
    const started = { id: 'e1', ts: new Date().toISOString(), type: 'project.started', payload: {} }
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes['GET /api/studio/projects'] = () => ({ status: 200, body: { projects: [], next: null } })
    routes['POST /api/studio/projects'] = () => ({ status: 201, body: { project: project() } })
    routes[`POST /api/studio/projects/${ID}/start`] = () => {
      status = 'planning'
      return {
        status: 200,
        body: {
          project: project({ status }),
          shots: [],
          lines: [],
          assets: [],
          takes: [],
          events: [started],
        },
      }
    }
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: {
        project: project({ status }),
        shots: [],
        lines: [],
        assets: [],
        takes: [],
        events: status === 'planning' ? [started] : [],
      },
    })
    mount('/studio')
    expect(await screen.findByText('一句话，拍一支片。')).toBeInTheDocument()
    expect(await screen.findByText('还没有项目')).toBeInTheDocument()
    const finish = screen.getByRole('button', { name: /自动精剪/ })
    expect(screen.getByText(/本地轻音乐/)).toBeInTheDocument()
    fireEvent.click(finish)
    expect(finish).toHaveTextContent('仅片头字幕')
    fireEvent.click(finish)
    expect(finish).toHaveTextContent('基础剪辑')
    fireEvent.click(finish)
    expect(finish).toHaveTextContent('自动精剪')
    // 全自动开拍前提供确认与「先生成分镜方案」可选路径（P0-1）
    expect(screen.getByText(/按实际生成扣积分/)).toBeInTheDocument()
    expect(screen.queryByText(/超出预算/)).not.toBeInTheDocument()
    expect(screen.queryByText(/开拍前会先给出预估/)).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('影片需求'), {
      target: { value: '拍一条 30 秒的冬日红狐短片。纪录片质感' },
    })
    fireEvent.click(screen.getByRole('button', { name: /全自动开拍/ }))
    const confirmDialog = await screen.findByRole('dialog', { name: '确认全自动开拍？' })
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认全自动开拍' }))
    await waitFor(() => expect(location.pathname).toBe(`/studio/p/${ID}`))
    const create = calls.find((c) => c.method === 'POST')
    expect(create?.body).toEqual({
      title: '拍一条 30 秒的冬日红狐短片',
      brief: '拍一条 30 秒的冬日红狐短片。纪录片质感',
      aspect: '16:9',
      targetSec: 30,
      finishMode: 'auto',
    })
    // The director starts before first paint on the canvas.
    const posts = calls.filter((c) => c.method === 'POST').map((c) => c.path)
    expect(posts).toEqual(['/api/studio/projects', `/api/studio/projects/${ID}/start`])
    expect(await screen.findByTestId('studio-planning')).toHaveTextContent('导演助手正在写分镜')
    expect(screen.getByTestId('studio-planning-elapsed')).toHaveTextContent(/已用 \d+ 秒/)
    expect(screen.queryByText('分镜还没写')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /全自动开始/ })).not.toBeInTheDocument()
  })

  test('home: a start that fails still opens the draft, says why, and keeps 全自动开始', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes['GET /api/studio/projects'] = () => ({ status: 200, body: { projects: [], next: null } })
    routes['POST /api/studio/projects'] = () => ({ status: 201, body: { project: project() } })
    routes[`POST /api/studio/projects/${ID}/start`] = () => ({
      status: 409,
      body: { error: { code: 'STUDIO_PROJECT_BUSY', message: 'busy' } },
    })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: { project: project(), shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    mount('/studio')
    fireEvent.change(await screen.findByLabelText('影片需求'), { target: { value: '红狐' } })
    fireEvent.click(screen.getByRole('button', { name: /全自动开拍/ }))
    const confirmDialog = await screen.findByRole('dialog', { name: '确认全自动开拍？' })
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认全自动开拍' }))
    await waitFor(() => expect(location.pathname).toBe(`/studio/p/${ID}/brief`))
    expect(await screen.findByText('分镜还没写')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /全自动开始/ })).toBeEnabled()
  })

  test('brief page: a plan that failed says so where the storyboard would be', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: {
        project: project({ settings: { planFailed: true } }),
        shots: [],
        lines: [],
        assets: [],
        takes: [],
        events: [
          { id: 'e1', ts: '2026-10-23T00:00:01Z', type: 'project.started', payload: {} },
          {
            id: 'e2',
            ts: '2026-10-23T00:01:00Z',
            type: 'plan.failed',
            payload: { message: '分镜方案没写好，可以改一下需求再开拍。' },
          },
        ],
      },
    })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByTestId('studio-plan-stopped')).toHaveTextContent(
      '分镜方案没写好，可以改一下需求再开拍。',
    )
  })

  test('brief page: model plan follows /providers and start is enabled for a draft with a brief', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: { project: project(), shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByTestId('plan-music')).toHaveTextContent('未配置')
    expect(screen.getByTestId('plan-voice')).toHaveTextContent('未配置')
    expect(screen.getByTestId('plan-video')).toHaveTextContent('Muse 暂时不可用')
    expect(screen.getByTestId('plan-image')).toHaveTextContent('GPT Image')
    expect(screen.getByRole('button', { name: /全自动开始/ })).toBeEnabled()
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  test('Flow model choices persist as provider/model pairs across the brief and image studio', async () => {
    const catalog = structuredClone(PROVIDERS)
    catalog.kinds[0].providers.push({
      id: 'flow-image', label: 'Google Flow', state: 'ready',
      models: [
        { id: 'nano3', label: 'Nano Banana 3', ops: ['image.generate'], pricing: { mode: 'fixed', credits: 10 } },
      ],
    })
    catalog.kinds[1].state = 'ready'
    catalog.kinds[1].providers.push({
      id: 'flow-video', label: 'Google Flow', state: 'ready',
      models: [
        { id: 'omni-1.2-flash', label: 'Omni 1.2 Flash', ops: ['video.from_image'], pricing: { mode: 'per_second', creditsPerSec: 30 } },
        { id: 'veo-lite', label: 'Veo 3.1 Lite', ops: ['video.from_image'], pricing: { mode: 'quote', maxCredits: 100 } },
      ],
    })
    let row = project()
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: catalog })
    const path = `/api/studio/projects/${ID}`
    routes[`GET ${path}`] = () => ({
      status: 200, body: { project: row, shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    routes[`PATCH ${path}`] = (init) => {
      const { expectedRev, ...patch } = JSON.parse(String(init?.body))
      if (expectedRev !== row.rev) return { status: 409, body: { error: { code: 'STUDIO_REV_CONFLICT' } } }
      row = { ...row, rev: row.rev + 1, settings: { ...row.settings, ...patch } }
      return { status: 200, body: { project: row } }
    }
    mount(`/studio/p/${ID}/brief`)
    const image = await screen.findByRole('combobox', { name: '图片模型' })
    fireEvent.click(image)
    fireEvent.click(await screen.findByRole('option', { name: /Google Flow · Nano Banana 3 · 10 积分\/张/ }))
    await waitFor(() => expect(image).toHaveTextContent('Nano Banana 3'))
    const video = screen.getByRole('combobox', { name: '视频模型' })
    fireEvent.click(video)
    expect(await screen.findByRole('option', { name: /^Google Flow · Omni 1.2 Flash · 30 积分\/秒/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /Google Flow · Veo 3.1 Lite · 约 ≤100 积分\/条/ }))
    await waitFor(() => expect(video).toHaveTextContent('Veo 3.1 Lite'))
    fireEvent.click(screen.getByRole('button',{name:'关闭检查器'}))
    fireEvent.click(screen.getByRole('button',{name:'添加素材'}))
    fireEvent.click(screen.getByText('项目与素材库'))
    fireEvent.click(screen.getByRole('button',{name:'画面设定'}))
    expect(await screen.findByRole('button', { name: /Nano Banana 3/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '自动选择' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '自动选择' })).toHaveAttribute('aria-pressed', 'true'))
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      { expectedRev: 1, imageProvider: 'flow-image', imageModel: 'nano3' },
      { expectedRev: 2, videoProvider: 'flow-video', videoModel: 'veo-lite' },
      { expectedRev: 3, imageProvider: null, imageModel: null },
    ])
    fireEvent.click(screen.getByRole('button', { name: /Nano Banana 3/ }))
    await waitFor(() => expect(row.settings.imageModel).toBe('nano3'))
    fireEvent.click(screen.getByRole('button', {name:'项目设置'}))
    await waitFor(() => expect(screen.getByRole('combobox', { name: '图片模型' })).toHaveTextContent('Nano Banana 3'))
    expect(screen.getByRole('combobox', { name: '视频模型' })).toHaveTextContent('Veo 3.1 Lite')
  })

  test('brief page: 全自动开始 posts /start and reloads the project view', async () => {
    let status: StudioProject['status'] = 'draft'
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: {
        project: project({ status }),
        shots: [],
        lines: [],
        assets: [],
        takes: [],
        events: [],
      },
    })
    routes[`POST /api/studio/projects/${ID}/start`] = () => {
      status = 'planning'
      return {
        status: 200,
        body: {
          project: project({ status: 'planning' }),
          shots: [],
          lines: [],
          assets: [],
          takes: [],
          events: [],
        },
      }
    }
    mount(`/studio/p/${ID}/brief`)
    fireEvent.click(await screen.findByRole('button', { name: /全自动开始/ }))
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/start'))).toBe(true),
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /全自动开始/ })).not.toBeInTheDocument(),
    )
    expect(screen.getByTestId('studio-progress-note')).toHaveTextContent(
      '导演助手正在写分镜（通常一分钟内），写好后会显示镜头和预估费用。',
    )
  })

  test('planning reveals the canvas; work on reference images never opens a second workbench', async () => {
    let started = false
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    const body = () => ({
      project: project({ status: started ? 'running' : 'draft' }),
      shots: started
        ? [{ id: 's0', ordinal: 0, spec: { title: '晨雾' }, status: 'planned', activeTakeId: null }]
        : [],
      lines: [],
      assets: started
        ? [
            {
              id: 'a0',
              kind: 'character',
              name: '红狐',
              locked: false,
              descriptor: null,
              blobSha: null,
              voiceId: null,
              meta: {},
              createdAt: '',
            },
          ]
        : [],
      takes: [],
      events: [],
    })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: body() })
    routes[`POST /api/studio/projects/${ID}/start`] = () => {
      started = true
      return { status: 200, body: body() }
    }
    mount(`/studio/p/${ID}/brief`)
    const shell=await screen.findByTestId('studio-workspace')
    expect(shell).toHaveAttribute('data-stage','brief')
    expect(screen.getByTestId('studio-canvas')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /全自动开始/ }))
    await waitFor(() => expect(location.pathname).toBe(`/studio/p/${ID}`))
    expect(shell).toHaveAttribute('data-stage','image')
    expect(screen.queryByRole('navigation',{name:'制作步骤'})).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('automatic step following retains an unsaved brief draft when planning finishes and renders no budget cap input', async () => {
    let view: StudioProjectView = {
      ...progressingView('brief'),
      project: project({ status: 'draft', spentCredits: '125' }),
    }
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: view })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByText('积分用量')).toBeInTheDocument()
    expect(screen.getByText('125')).toBeInTheDocument()
    expect(screen.queryByLabelText('调整上限')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTitle('点击修改需求'))
    fireEvent.change(screen.getByLabelText('影片需求'), {
      target: { value: '拍一条 45 秒的极光冰原纪录片' },
    })

    view = progressingView('board')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'board'),
    )
    expect(location.pathname).toBe(`/studio/p/${ID}/brief`)
    expect(screen.getByLabelText('影片需求')).toHaveValue('拍一条 45 秒的极光冰原纪录片')
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  test('automatic step following retains a voice design draft when narration finishes', async () => {
    let view = progressingView('voice')
    const providers: ProvidersView = {
      kinds: PROVIDERS.kinds.map((kind) =>
        kind.kind === 'voice'
          ? {
              kind: 'voice',
              state: 'ready',
              providers: [
                {
                  id: 'minimax-speech',
                  label: 'MiniMax 语音',
                  state: 'ready',
                  models: [
                    {
                      id: 'minimax-voice-design',
                      label: 'MiniMax 音色设计',
                      ops: ['voice.design', 'voice.clone'],
                      isDefault: true,
                    },
                  ],
                },
              ],
            }
          : kind,
      ),
    }
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: providers })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: view })
    mount(`/studio/p/${ID}/voice`)
    fireEvent.click(await screen.findByRole('button', { name: '一句话设计' }))
    fireEvent.change(screen.getByLabelText('声音描述'), {
      target: { value: '沉稳温暖的纪录片旁白' },
    })

    view = progressingView('final')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'final'),
    )
    expect(location.pathname).toBe(`/studio/p/${ID}/voice`)
    expect(screen.getByRole('dialog', { name: '一句话设计音色' })).toBeInTheDocument()
    expect(screen.getByLabelText('声音描述')).toHaveValue('沉稳温暖的纪录片旁白')
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  test('manual navigation keeps control after progress catches up with the selected page', async () => {
    let view = progressingView('brief')
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: view })
    mount(`/studio/p/${ID}/brief`)
    fireEvent.click(await screen.findByRole('button', { name: '关闭检查器' }))
    expect(location.pathname).toBe(`/studio/p/${ID}`)

    view = progressingView('board')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'board'),
    )
    view = progressingView('voice')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'voice'),
    )
    expect(location.pathname).toBe(`/studio/p/${ID}`)
    expect(screen.getByRole('heading', { name: '镜头' })).toBeInTheDocument()
  })

  test('browser history navigation keeps control after progress catches up', async () => {
    let view = progressingView('brief')
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: view })
    mount(`/studio/p/${ID}/brief`)
    await screen.findByText('积分用量')
    history.pushState(null, '', `/studio/p/${ID}`)
    fireEvent(window, new PopStateEvent('popstate'))
    expect(screen.getByRole('heading', { name: '镜头' })).toBeInTheDocument()

    view = progressingView('board')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'board'),
    )
    view = progressingView('voice')
    pushProject()
    await waitFor(() =>
      expect(screen.getByTestId('studio-workspace')).toHaveAttribute('data-stage', 'voice'),
    )
    expect(location.pathname).toBe(`/studio/p/${ID}`)
    expect(screen.getByRole('heading', { name: '镜头' })).toBeInTheDocument()
  })

  test('brief page: the storyboard estimate is shown while running and when asking to approve', async () => {
    let view: Partial<StudioProject> = {
      status: 'running',
      settings: { estimateCredits: '456' },
    }
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: { project: project(view), shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByTestId('studio-progress-note')).toHaveTextContent(
      '分镜预估 456 积分，导演助手正在生成。',
    )
    cleanup()
    view = {
      status: 'awaiting_user',
      settings: { estimateCredits: '456', awaitingReason: 'approve_plan' },
    }
    mount(`/studio/p/${ID}/brief`)
    expect(
      await screen.findByText('分镜已写好，预估 456 积分；确认后导演助手开始生成镜头。'),
    ).toBeInTheDocument()
    cleanup()
    view = {
      status: 'awaiting_user',
      settings: { estimateCredits: '2400', awaitingReason: 'budget' },
    }
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByRole('button', { name: /确认方案，继续生成/ })).toBeEnabled()
    expect(
      screen.getByText('分镜已写好，预估 2,400 积分；确认后导演助手开始生成镜头。'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/超过了当前预算|调高预算/)).not.toBeInTheDocument()
  })

  test('brief page: provider suspension can continue even before a take succeeds', async () => {
    let waiting = true
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    const view = () => ({ project: project({ status: waiting ? 'awaiting_user' : 'running', settings: waiting ? { awaitingReason: 'provider_failure' } : {} }), shots: [], lines: [], assets: [], takes: [], events: [] })
    routes[`GET /api/studio/projects/${ID}`] = () => ({ status: 200, body: view() })
    routes[`POST /api/studio/projects/${ID}/approve`] = () => { waiting = false; return { status: 200, body: view() } }
    mount(`/studio/p/${ID}/brief`)
    fireEvent.click(await screen.findByRole('button', { name: '继续' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/approve'))).toBe(true))
    await waitFor(() => expect(screen.queryByRole('button', { name: '继续' })).not.toBeInTheDocument())
  })

  test('brief page: empty brief keeps start disabled', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: {
        project: project({ brief: '   ' }),
        shots: [],
        lines: [],
        assets: [],
        takes: [],
        events: [],
      },
    })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByRole('button', { name: /全自动开始/ })).toBeDisabled()
  })

  test('a 409 is explained by its code and a rev conflict reloads the project', async () => {
    let rev = 1
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: { project: project({ rev }), shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    routes[`PATCH /api/studio/projects/${ID}`] = () => {
      rev = 2
      return { status: 409, body: { error: { code: 'STUDIO_REV_CONFLICT', message: 'stale' } } }
    }
    mount(`/studio/p/${ID}/brief`)
    fireEvent.click(await screen.findByRole('button', { name: '9:16' }))
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'GET' && c.path.endsWith(ID)).length).toBe(2),
    )
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(patch?.body).toEqual({ aspect: '9:16', expectedRev: 1 })
  })

  test('brief page: unavailable Astra requires explicit choice, not the first fallback', async () => {
    routes['GET /api/studio/providers'] = () => ({
      status: 200,
      body: {
        ...PROVIDERS,
        directorModels: [
          { id: 'k3.1-pro', label: 'Kimi K3.1 Pro' },
          { id: 'kimi-k3', label: 'Kimi K3' },
        ],
      },
    })
    routes[`GET /api/studio/projects/${ID}`] = () => ({
      status: 200,
      body: { project: project(), shots: [], lines: [], assets: [], takes: [], events: [] },
    })
    mount(`/studio/p/${ID}/brief`)
    expect(await screen.findByText(/所选导演暂不可用/)).toBeInTheDocument()
    const select = screen.getByRole('combobox', { name: '导演模型' })
    expect(select).toHaveTextContent('gpt-6.3-astra · 暂不可用')
  })

  test('a selected shot stays targeted through refresh, confirmation is explicit and not a new instruction', async () => {
    const state = progressingView('board')
    const path = `/api/studio/projects/${ID}`
    const shotId = '33333333-3333-4333-8333-333333333333'
    state.shots[0].id = shotId
    state.project.autonomy = 'confirm'
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes[`GET ${path}`] = () => ({ status: 200, body: structuredClone(state) })
    routes[`POST ${path}/director-messages`] = () => {
      state.annotations = [{
        id:'action', text:'时长调到六秒', status:'sent', targetKind:'shot', targetId:shotId, kind:'text',
        takeId:null, tStartMs:null,tEndMs:null,geom:null,createdAt:state.project.createdAt,appliedTakeId:null,
        interpretation:{ op:'retime_shot',state:null,error:null,explanation:'这一镜改为六秒',confidence:0.9 },
      }]
      return {status:200,body:{annotationId:'action',taskId:'task',eventId:'event'}}
    }
    routes['POST /api/studio/annotations/action/apply'] = () => {
      state.annotations![0].status = 'applied'
      state.shots[0].spec.durationSec = 6
      return {status:200,body:{ok:true}}
    }
    mount(`/studio/p/${ID}`)
    fireEvent.click(await screen.findByRole('button',{name:/^镜头 01 · 晨雾/}))
    fireEvent.change(screen.getByLabelText('导演指令'),{target:{value:'时长调到六秒'}})
    fireEvent.click(screen.getByRole('button',{name:'发送'}))
    const approve = await screen.findByRole('button',{name:'确认执行'})
    expect(calls.filter(c=>c.method==='POST')).toEqual([{
      path:`${path}/director-messages`,method:'POST',body:{text:'时长调到六秒',targetShotId:shotId},
    }])
    fireEvent.click(approve)
    expect(await screen.findByText('已执行')).toBeInTheDocument()
    expect(screen.getByTestId('studio-canvas')).toHaveTextContent('0:06')
    expect(calls.filter(c=>c.method==='POST').map(c=>c.path)).toEqual([
      `${path}/director-messages`,'/api/studio/annotations/action/apply',
    ])
  })

  test('unknown studio URL shows not-found inside the studio', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    mount('/studio/nope')
    expect(await screen.findByText('页面不存在')).toBeInTheDocument()
  })

  test('unifies 媒体工坊 naming and routes back-to-chat via SPA onBackToChat without reload', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes['GET /api/studio/projects'] = () => ({ status: 200, body: { projects: [project()], next: null } })
    const onBackToChat = vi.fn()
    history.replaceState(null, '', '/studio')
    render(<StudioApp auth={auth} theme="light" onCycleTheme={() => {}} onBackToChat={onBackToChat} />)

    const mobileBack = await screen.findByTestId('studio-mobile-back-to-chat')
    expect(mobileBack).toHaveTextContent('返回对话')
    const backLinks = screen.getAllByRole('link', { name: '返回对话' })
    expect(backLinks.length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText('媒体工作台')).toBeNull()

    fireEvent.click(backLinks[0]!)
    expect(onBackToChat).toHaveBeenCalledTimes(1)
  })

  test('U6: studio home uses neutral light gallery with 52px topbar and zero non-discrete weights or >20px radii in studio CSS', async () => {
    routes['GET /api/studio/providers'] = () => ({ status: 200, body: PROVIDERS })
    routes['GET /api/studio/projects'] = () => ({ status: 200, body: { projects: [project()], next: null } })
    history.replaceState(null, '', '/studio')
    render(<StudioApp auth={auth} theme="light" onCycleTheme={() => {}} userCredits="1280" />)

    const topbar = await screen.findByTestId('studio-home-topbar')
    expect(topbar).toHaveTextContent('返回对话')
    expect(topbar).toHaveTextContent('媒体工坊')
    expect(screen.getByTestId('studio-home-credits')).toHaveTextContent('1,280')

    const hero = screen.getByTestId('studio-home-hero')
    expect(hero.classList.contains('st-stage')).toBe(false)
    expect(hero.querySelector('.st-media.st-placeholder')).toBeNull()

    const { readdirSync, readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const studioDir = resolve(process.cwd(), 'src/components/studio')
    const cssFiles = readdirSync(studioDir).filter((f) => f.endsWith('.css'))
    const nonDiscrete = /(?:font-weight|fontWeight)\s*:\s*['"]?(?:450|510|540|550|560|580|620|650|660|680|720)\b/
    for (const file of [...cssFiles, 'StudioHome.tsx']) {
      const content = readFileSync(resolve(studioDir, file), 'utf8')
      expect(nonDiscrete.test(content), `non-discrete font-weight found in ${file}`).toBe(false)
      if (file.endsWith('.css')) {
        for (const m of content.matchAll(/border-radius\s*:\s*([^;{}]+)/g)) {
          for (const px of m[1]!.matchAll(/(\d+(?:\.\d+)?)px/g)) {
            const n = Number(px[1])
            if (n < 900) {
              expect(n, `inflated border-radius ${n}px in ${file}`).toBeLessThanOrEqual(20)
            }
          }
        }
      }
    }
  })
})
