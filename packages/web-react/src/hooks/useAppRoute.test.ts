import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import {
  activePanelOf,
  parseAutomationsPath,
  parseBoardPath,
  parseBoardTicket,
  parseBoardTicketType,
  parseBoardView,
  parseClusterPath,
  parseExpertsPath,
  parseLegacyMarketKind,
  parseLibraryPath,
  parseMemoryPath,
  parseOrgPath,
  parsePanelParam,
  parsePluginsSkillsPath,
  parseProjectPath,
  parseSettingsSection,
  parseSitesPath,
  parseTutorialCase,
  parseTutorialCommunity,
  parseTutorialStep,
  parseTutorialTab,
  parseTutorialTopic,
  parseTutorialWork,
  orgPath,
  pluginsSkillsPath,
  preferredBoardView,
  projectPath,
  readLocationRoute,
  replaceSearchParams,
  resolveLegacyMarketRedirect,
  resolveLegacyOrgRedirect,
  sitesPath,
  tutorialHref,
  type UseAppRouteOptions,
  useAppRoute,
  withBoardParams,
  withPanelParams,
  workspaceWantPath,
} from './useAppRoute'

describe('教程 URL 深链', () => {
  it('只接受稳定的 help topic id，未知值回退由 App 处理', () => {
    const valid = new URLSearchParams('panel=help&topic=github-repository')
    expect(parsePanelParam(valid)).toBe('help')
    expect(parseTutorialTopic(valid)).toBe(PRODUCT_CAPABILITIES.github.id)
    expect(parseTutorialTopic(new URLSearchParams('panel=help&topic=removed-feature'))).toBeNull()
    expect(
      parseTutorialTopic(new URLSearchParams('panel=settings&topic=github-repository')),
    ).toBeNull()
  })

  it('往返保留无关 query，并在离开 help 时清理 topic', () => {
    const source = new URLSearchParams('campaign=summer&panel=settings')
    const help = withPanelParams(source, 'help', PRODUCT_CAPABILITIES.teamMode.id)
    expect(help.toString()).toContain('campaign=summer')
    expect(help.get('panel')).toBe('help')
    expect(help.get('topic')).toBe('team-mode')

    const settings = withPanelParams(help, 'settings')
    expect(settings.get('campaign')).toBe('summer')
    expect(settings.get('panel')).toBe('settings')
    expect(settings.has('topic')).toBe(false)
    expect(settings.has('community')).toBe(false)
  })

  it('help 未给选择时保持案例总览，不再强制跳到功能教程', () => {
    const value = withPanelParams(new URLSearchParams(), 'help')
    expect(value.get('panel')).toBe('help')
    expect(value.has('topic')).toBe(false)
    expect(value.has('case')).toBe(false)
    expect(value.has('community')).toBe(false)
  })

  it('案例深链只接受稳定 id，并与旧 topic 互斥且案例优先', () => {
    const both = new URLSearchParams(
      'campaign=summer&panel=help&topic=chat-basics&case=research-bike-demand',
    )
    expect(parseTutorialCase(both)).toBe('research-bike-demand')
    expect(parseTutorialTopic(both)).toBeNull()
    expect(parseTutorialCase(new URLSearchParams('panel=help&case=unknown-case'))).toBeNull()

    const caseLink = withPanelParams(
      new URLSearchParams('campaign=summer&topic=chat-basics'),
      'help',
      null,
      'coding-swe-bench-fix',
    )
    expect(caseLink.get('campaign')).toBe('summer')
    expect(caseLink.get('case')).toBe('coding-swe-bench-fix')
    expect(caseLink.has('topic')).toBe(false)

    const legacy = withPanelParams(caseLink, 'help', PRODUCT_CAPABILITIES.github.id)
    expect(legacy.get('topic')).toBe('github-repository')
    expect(legacy.has('case')).toBe(false)
  })

  it('案例和功能链接保留 pathname、hash 与所有无关 query', () => {
    const source = {
      pathname: '/s/keep-session',
      search: '?campaign=summer&invite=abc&panel=settings&topic=chat-basics',
      hash: '#result',
    }
    expect(tutorialHref(source, null, 'coding-swe-bench-fix')).toBe(
      '/s/keep-session?campaign=summer&invite=abc&panel=help&case=coding-swe-bench-fix#result',
    )
    expect(tutorialHref(source, PRODUCT_CAPABILITIES.github.id)).toBe(
      '/s/keep-session?campaign=summer&invite=abc&panel=help&topic=github-repository#result',
    )
    expect(tutorialHref(source, null, null, 'tut-7')).toBe(
      '/s/keep-session?campaign=summer&invite=abc&panel=help&community=tut-7#result',
    )
  })

  it('community 深链只接受安全 id，并与 case/topic 互斥且 community 优先', () => {
    const mixed = new URLSearchParams(
      'campaign=summer&panel=help&topic=chat-basics&case=research-bike-demand&community=tut-7',
    )
    expect(parseTutorialCommunity(mixed)).toBe('tut-7')
    expect(parseTutorialCase(mixed)).toBeNull()
    expect(parseTutorialTopic(mixed)).toBeNull()
    expect(parseTutorialCommunity(new URLSearchParams('panel=help&community=bad/id'))).toBeNull()
    expect(parseTutorialCommunity(new URLSearchParams('panel=settings&community=tut-7'))).toBeNull()

    const communityLink = withPanelParams(
      new URLSearchParams('campaign=summer&topic=chat-basics&case=research-bike-demand'),
      'help',
      null,
      null,
      'tut-7',
    )
    expect(communityLink.get('campaign')).toBe('summer')
    expect(communityLink.get('community')).toBe('tut-7')
    expect(communityLink.has('topic')).toBe(false)
    expect(communityLink.has('case')).toBe(false)

    const closed = withPanelParams(communityLink, null)
    expect(closed.has('panel')).toBe(false)
    expect(closed.has('community')).toBe(false)
    expect(closed.get('campaign')).toBe('summer')
  })

  it('tab=blog 是经验分享页签；文章详情 community=<id> 与它同在（OCV5-577）', () => {
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=blog'))).toBe('blog')
    const detail = new URLSearchParams('panel=help&tab=blog&community=42')
    expect(parseTutorialTab(detail)).toBe('blog')
    expect(parseTutorialCommunity(detail)).toBe('42')
    // 没有 tab=blog 的 community 仍是教程工作室。
    expect(parseTutorialTab(new URLSearchParams('panel=help&community=42'))).toBeNull()
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=blog&topic=chat-basics'))).toBeNull()

    const list = withPanelParams(new URLSearchParams('campaign=summer'), 'help', null, null, null, { tab: 'blog' })
    expect(list.get('tab')).toBe('blog')
    const article = withPanelParams(list, 'help', null, null, '42', { tab: 'blog' })
    expect(article.get('tab')).toBe('blog')
    expect(article.get('community')).toBe('42')
    expect(article.get('campaign')).toBe('summer')
    const studio = withPanelParams(article, 'help', null, null, '42', { tab: null })
    expect(studio.has('tab')).toBe(false)
  })

  it('tab= 只认 start / cases 且只在 help 下生效；案例展厅是默认态不写参数（TU-17）', () => {
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=start'))).toBe('start')
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=cases'))).toBe('cases')
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=showcase'))).toBeNull()
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=nope'))).toBeNull()
    expect(parseTutorialTab(new URLSearchParams('panel=settings&tab=start'))).toBeNull()
    // 有 topic / case / community / work 时页签由它们决定，tab 无效。
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=start&topic=chat-basics'))).toBeNull()
    expect(parseTutorialTab(new URLSearchParams('panel=help&tab=start&work=planet'))).toBeNull()

    const start = withPanelParams(new URLSearchParams('campaign=summer'), 'help', null, null, null, {
      tab: 'start',
    })
    expect(start.get('tab')).toBe('start')
    expect(start.get('campaign')).toBe('summer')
    const showcase = withPanelParams(start, 'help', null, null, null, { tab: null })
    expect(showcase.has('tab')).toBe(false)
    // 进入某篇功能教程：tab 让位给 topic。
    const topic = withPanelParams(start, 'help', PRODUCT_CAPABILITIES.github.id, null, null, { tab: 'start' })
    expect(topic.get('topic')).toBe('github-repository')
    expect(topic.has('tab')).toBe(false)
    // 离开 help 全清。
    expect(withPanelParams(start, 'settings').has('tab')).toBe(false)
  })

  it('work= 只认精选作品 id，优先于 tab、让位给 topic / case / community（TU-17 / TU-02）', () => {
    expect(parseTutorialWork(new URLSearchParams('panel=help&work=planet'))).toBe('planet')
    expect(parseTutorialWork(new URLSearchParams('panel=help&work=gravity'))).toBe('gravity')
    expect(parseTutorialWork(new URLSearchParams('panel=help&work=moon'))).toBeNull()
    expect(parseTutorialWork(new URLSearchParams('panel=help&work=planet&case=research-bike-demand'))).toBeNull()
    expect(parseTutorialWork(new URLSearchParams('panel=market&work=planet'))).toBeNull()

    const work = withPanelParams(new URLSearchParams('campaign=summer'), 'help', null, null, null, {
      tab: 'cases',
      work: 'planet',
    })
    expect(work.get('work')).toBe('planet')
    expect(work.has('tab')).toBe(false)
    const backToGallery = withPanelParams(work, 'help', null, null, null, { work: null })
    expect(backToGallery.has('work')).toBe(false)
    const caseLink = withPanelParams(work, 'help', null, 'coding-swe-bench-fix', null, { work: 'planet' })
    expect(caseLink.get('case')).toBe('coding-swe-bench-fix')
    expect(caseLink.has('work')).toBe(false)
    expect(tutorialHref({ pathname: '/', search: '', hash: '' }, null, null, null, { work: 'gravity' })).toBe(
      '/?panel=help&work=gravity',
    )
  })

  it('step= 只跟着 topic 走：正整数进 URL，越界 / 非数字 / 无 topic 一律忽略（TU-17）', () => {
    expect(parseTutorialStep(new URLSearchParams('panel=help&topic=chat-basics&step=3'))).toBe(3)
    expect(parseTutorialStep(new URLSearchParams('panel=help&topic=chat-basics&step=0'))).toBeNull()
    expect(parseTutorialStep(new URLSearchParams('panel=help&topic=chat-basics&step=abc'))).toBeNull()
    expect(parseTutorialStep(new URLSearchParams('panel=help&topic=chat-basics&step=100'))).toBeNull()
    expect(parseTutorialStep(new URLSearchParams('panel=help&step=3'))).toBeNull()
    expect(parseTutorialStep(new URLSearchParams('panel=help&case=research-bike-demand&step=3'))).toBeNull()

    const link = tutorialHref(
      { pathname: '/s/keep', search: '?campaign=summer', hash: '' },
      PRODUCT_CAPABILITIES.chatBasics.id,
      null,
      null,
      { step: 3 },
    )
    expect(link).toBe('/s/keep?campaign=summer&panel=help&topic=chat-basics&step=3')
    // 换到案例 / 关闭 help 时 step 跟着 topic 一起清掉；非法 step 不写。
    const sp = new URLSearchParams(link.slice(link.indexOf('?')))
    expect(withPanelParams(sp, 'help', null, 'coding-swe-bench-fix').has('step')).toBe(false)
    expect(withPanelParams(sp, null).has('step')).toBe(false)
    expect(
      withPanelParams(sp, 'help', PRODUCT_CAPABILITIES.chatBasics.id, null, null, { step: 0 }).has('step'),
    ).toBe(false)
  })

  it('教程 tab= 与任务面板 ?view= 互不干扰：board 的清理只动自己的键（TU-17 命名取舍）', () => {
    const both = withBoardParams(
      new URLSearchParams('panel=help&tab=start&view=list'),
      null,
    )
    expect(both.get('tab')).toBe('start')
    expect(both.has('view')).toBe(false)
    expect(parseBoardView(new URLSearchParams('panel=help&tab=start'), 'board')).toBe('board')
  })
})

describe('任务面板 /board 深链', () => {
  it('只认精确 /board，会话路径与根路径仍走旧语义', () => {
    expect(parseBoardPath('/board')).toBe(true)
    expect(parseBoardPath('/board/')).toBe(false)
    expect(parseBoardPath('/s/abc')).toBe(false)
    expect(parseBoardPath('/')).toBe(false)
    expect(workspaceWantPath('board', 'abc', false)).toBe('/board')
    expect(workspaceWantPath('chat', 'abc', false)).toBe('/s/abc')
  })

  it('view / ticket 与 ?panel= 共存，离开 board 时清掉自己的键', () => {
    const source = new URLSearchParams('campaign=summer&panel=settings')
    const onBoard = withBoardParams(source, 'list', 'OCV5-42')
    expect(onBoard.get('campaign')).toBe('summer')
    expect(onBoard.get('panel')).toBe('settings')
    expect(onBoard.get('view')).toBe('list')
    expect(onBoard.get('ticket')).toBe('OCV5-42')

    const left = withBoardParams(onBoard, null, null)
    expect(left.get('campaign')).toBe('summer')
    expect(left.get('panel')).toBe('settings')
    expect(left.has('view')).toBe(false)
    expect(left.has('ticket')).toBe(false)
  })

  it('默认看板省略 view=board；移动/桌面默认值由设备偏好决定', () => {
    const clean = withBoardParams(new URLSearchParams('panel=help'), 'board', null)
    expect(clean.has('view')).toBe(false)
    expect(clean.get('panel')).toBe('help')
    expect(preferredBoardView(false)).toBe('list')
    expect(preferredBoardView(true)).toBe('board')
    expect(parseBoardView(new URLSearchParams(), preferredBoardView(false))).toBe('list')
    expect(parseBoardView(new URLSearchParams(), preferredBoardView(true))).toBe('board')
    expect(parseBoardView(new URLSearchParams('view=inbox'))).toBe('list')
    expect(parseBoardView(new URLSearchParams('view=scheduled'))).toBe('scheduled')
    expect(parseBoardView(new URLSearchParams('view=events'))).toBe('events')
    expect(parseBoardView(new URLSearchParams('view=cost'))).toBe('cost')
    expect(parseBoardView(new URLSearchParams('view=weekly'))).toBe('weekly')
    expect(parseBoardView(new URLSearchParams('view=backlog'))).toBe('list')
    expect(parseBoardView(new URLSearchParams('view=kanban'))).toBe('board')
    expect(withBoardParams(new URLSearchParams(), 'scheduled').get('view')).toBe('scheduled')
    expect(withBoardParams(new URLSearchParams(), 'events').get('view')).toBe('events')
    expect(withBoardParams(new URLSearchParams(), 'inbox').get('view')).toBe('list')
    expect(withBoardParams(new URLSearchParams(), 'backlog').get('view')).toBe('list')
    expect(parseBoardTicket(new URLSearchParams('ticket=OCV5-42'))).toBe('OCV5-42')
    expect(parseBoardTicket(new URLSearchParams('ticket='))).toBeNull()
  })

  it('ticketType 只接受四类单据；未选则省略，离开 board 时清掉', () => {
    const source = new URLSearchParams('campaign=summer&panel=help')
    const withType = withBoardParams(source, 'board', null, 'feature')
    expect(withType.get('campaign')).toBe('summer')
    expect(withType.get('panel')).toBe('help')
    expect(withType.has('view')).toBe(false)
    expect(withType.get('ticketType')).toBe('feature')

    const left = withBoardParams(withType, null, null, 'feature')
    expect(left.get('campaign')).toBe('summer')
    expect(left.has('ticketType')).toBe(false)

    expect(parseBoardTicketType(new URLSearchParams('ticketType=feature'))).toBe('feature')
    expect(parseBoardTicketType(new URLSearchParams('ticketType=kanban'))).toBeNull()
    expect(parseBoardTicketType(new URLSearchParams())).toBeNull()
  })
})

describe('项目主页 /p/<id> 深链', () => {
  afterEach(() => {
    cleanup()
    history.replaceState({}, '', '/')
  })

  it('解析 /p/<id> 与 /p/<id>/<tab>；概览不写页签段，未知页签与尾斜杠不认', () => {
    expect(parseProjectPath('/p/abc-123')).toEqual({ projectId: 'abc-123', tab: 'overview' })
    expect(parseProjectPath('/p/abc/chats')).toEqual({ projectId: 'abc', tab: 'chats' })
    expect(parseProjectPath('/p/abc/files')).toEqual({ projectId: 'abc', tab: 'files' })
    expect(parseProjectPath('/p/abc/outputs')).toEqual({ projectId: 'abc', tab: 'outputs' })
    expect(parseProjectPath('/p/abc/research')).toBeNull()
    expect(parseProjectPath('/p/abc/overview')).toBeNull()
    expect(parseProjectPath('/p/abc/settings')).toBeNull()
    expect(parseProjectPath('/p/abc/')).toBeNull()
    expect(parseProjectPath('/p/')).toBeNull()
    expect(parseProjectPath('/p/a.b')).toBeNull()
    expect(parseProjectPath('/s/abc')).toBeNull()
    expect(parseBoardPath('/p/abc')).toBe(false)
  })

  it('project 工作区的 wantPath 是项目路径；缺位置时按对话处理', () => {
    expect(projectPath({ projectId: 'p1', tab: 'overview' })).toBe('/p/p1')
    expect(projectPath({ projectId: 'p1', tab: 'outputs' })).toBe('/p/p1/outputs')
    expect(workspaceWantPath('project', 's1', false, { projectId: 'p1', tab: 'overview' })).toBe(
      '/p/p1',
    )
    expect(workspaceWantPath('project', 's1', false, { projectId: 'p1', tab: 'files' })).toBe(
      '/p/p1/files',
    )
    expect(workspaceWantPath('project', 's1', false, null)).toBe('/s/s1')
    expect(workspaceWantPath('chat', 's1', false, { projectId: 'p1', tab: 'files' })).toBe('/s/s1')
  })

  const base = (over: Partial<UseAppRouteOptions> = {}): UseAppRouteOptions => ({
    enabled: true,
    inWorkspace: true,
    activeId: undefined,
    sessions: [],
    serverListSettled: true,
    pendingSessionId: null,
    clearPendingSession: () => {},
    selectSession: () => {},
    onPopToRoot: () => {},
    activePanel: null,
    ...over,
  })

  it('进入项目主页 push，换页签 replace，换项目 push，回对话 push', () => {
    const push = vi.spyOn(history, 'pushState')
    const replace = vi.spyOn(history, 'replaceState')
    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: base(),
    })
    push.mockClear()
    replace.mockClear()

    rerender(base({ workspace: 'project', projectRoute: { projectId: 'p1', tab: 'overview' } }))
    expect(location.pathname).toBe('/p/p1')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(base({ workspace: 'project', projectRoute: { projectId: 'p1', tab: 'outputs' } }))
    expect(location.pathname).toBe('/p/p1/outputs')
    expect(push).toHaveBeenCalledTimes(1)
    expect(replace).toHaveBeenCalled()

    rerender(base({ workspace: 'project', projectRoute: { projectId: 'p2', tab: 'overview' } }))
    expect(location.pathname).toBe('/p/p2')
    expect(push).toHaveBeenCalledTimes(2)

    rerender(base({ workspace: 'chat' }))
    expect(location.pathname).toBe('/')
    expect(push).toHaveBeenCalledTimes(3)
    push.mockRestore()
    replace.mockRestore()
  })

  it('启动深链：等项目列表；存在则打开主页，列表落定仍不存在则放弃并回 /', () => {
    history.replaceState({}, '', '/p/p1/files')
    const onOpenProject = vi.fn()
    const clearPendingProject = vi.fn()
    const pending = { projectId: 'p1', tab: 'files' as const }
    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: base({
        pendingProject: pending,
        clearPendingProject,
        onOpenProject,
        projectIds: [],
        projectListSettled: false,
      }),
    })
    // 列表未到：不打开、不放弃、不改 URL。
    expect(onOpenProject).not.toHaveBeenCalled()
    expect(clearPendingProject).not.toHaveBeenCalled()
    expect(location.pathname).toBe('/p/p1/files')

    rerender(
      base({
        pendingProject: pending,
        clearPendingProject,
        onOpenProject,
        projectIds: ['p1'],
        projectListSettled: true,
      }),
    )
    expect(clearPendingProject).toHaveBeenCalledTimes(1)
    expect(onOpenProject).toHaveBeenCalledWith(pending)
  })

  it('启动深链到不存在的项目：放弃后 URL 回 /（replace，不压栈）', () => {
    history.replaceState({}, '', '/p/gone')
    const push = vi.spyOn(history, 'pushState')
    const clearPendingProject = vi.fn()
    const onOpenProject = vi.fn()
    const pending = { projectId: 'gone', tab: 'overview' as const }
    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: base({
        pendingProject: pending,
        clearPendingProject,
        onOpenProject,
        projectIds: ['other'],
        projectListSettled: true,
      }),
    })
    expect(clearPendingProject).toHaveBeenCalledTimes(1)
    expect(onOpenProject).not.toHaveBeenCalled()
    rerender(base({ pendingProject: null, projectIds: ['other'], projectListSettled: true }))
    expect(location.pathname).toBe('/')
    expect(push).not.toHaveBeenCalled()
    push.mockRestore()
  })

  it('popstate 到 /p/<id>：项目存在 → 切到项目工作区并打开；不存在 → 回空态并 replace 成 /', () => {
    const onPopWorkspace = vi.fn()
    const onOpenProject = vi.fn()
    const onPopToRoot = vi.fn()
    renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: base({ onPopWorkspace, onOpenProject, onPopToRoot, projectIds: ['p1'] }),
    })
    act(() => {
      history.pushState({}, '', '/p/p1/chats')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('project')
    expect(onOpenProject).toHaveBeenLastCalledWith({ projectId: 'p1', tab: 'chats' })

    act(() => {
      history.pushState({}, '', '/p/deleted')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('chat')
    expect(onPopToRoot).toHaveBeenCalledTimes(1)
    expect(onOpenProject).toHaveBeenCalledTimes(1)
    expect(location.pathname).toBe('/')
  })

  it('popstate 作废未决的 /p/<id> 启动恢复：列表迟到后不再打开项目主页', () => {
    history.replaceState({}, '', '/p/p1')
    let pending: { projectId: string; tab: 'overview' } | null = { projectId: 'p1', tab: 'overview' }
    const clearPendingProject = vi.fn(() => {
      pending = null
    })
    const onOpenProject = vi.fn()
    const opts = (): UseAppRouteOptions =>
      base({
        pendingProject: pending,
        clearPendingProject,
        onOpenProject,
        projectIds: [],
        projectListSettled: false,
        onPopWorkspace: () => {},
      })
    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: opts(),
    })
    act(() => {
      history.pushState({}, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(clearPendingProject).toHaveBeenCalledTimes(1)
    // 列表到达：pending 已清，不能再打开项目。
    rerender({ ...opts(), projectIds: ['p1'], projectListSettled: true })
    expect(onOpenProject).not.toHaveBeenCalled()
    expect(location.pathname).toBe('/')
  })
})


describe('readLocationRoute（OCV5-467 自 App.tsx 移入）', () => {
  const at = (path: string) => {
    const u = new URL(path, 'https://example.test')
    return readLocationRoute({ pathname: u.pathname, search: u.search })
  }

  it('普通路径启用路由并解析面板与教程深链', () => {
    const r = at('/s/abcdefgh?panel=help&topic=github-repository&step=2')
    expect(r).toMatchObject({
      demo: false,
      resetToken: undefined,
      desktopEnroll: false,
      routingEnabled: true,
    })
    expect(r.panel).toBe('help')
    expect(r.tutorialTopic).toBe(PRODUCT_CAPABILITIES.github.id)
    expect(r.tutorialStep).toBe(2)
    expect(r.params.get('panel')).toBe('help')
  })

  it('demo / reset-password / desktop/enroll 不启用路由，深链一律不解析', () => {
    for (const path of [
      '/?demo=1&panel=settings',
      '/reset-password?token=t1&panel=settings',
      '/desktop/enroll?enrollment_id=e&panel=settings',
    ]) {
      const r = at(path)
      expect(r.routingEnabled).toBe(false)
      expect(r.panel).toBeNull()
      expect(r.tutorialCase).toBeNull()
    }
    expect(at('/reset-password?token=t1').resetToken).toBe('t1')
    expect(at('/reset-password').resetToken).toBeUndefined()
    expect(at('/reset-password').routingEnabled).toBe(true)
    expect(at('/reset-password?token=t1&demo=1').resetToken).toBeUndefined()
    expect(at('/desktop/enroll?demo=1')).toMatchObject({ demo: true, desktopEnroll: false })
  })

  it('topic 只在没有 case / community 时解析', () => {
    expect(
      at('/?panel=help&topic=github-repository&case=research-bike-demand').tutorialTopic,
    ).toBeNull()
    expect(at('/?panel=help&topic=github-repository&community=c1').tutorialTopic).toBeNull()
  })
})

describe('activePanelOf', () => {
  const none = { help: false, settings: false, market: false, manage: false, org: false }
  it('单选优先级：教程 > 设置 > 市场 > 管理 > 组织', () => {
    expect(activePanelOf(none)).toBeNull()
    expect(activePanelOf({ ...none, org: true, manage: true })).toBe('manage')
    expect(activePanelOf({ ...none, org: true, manage: true, market: true })).toBe('market')
    expect(activePanelOf({ ...none, settings: true, market: true })).toBe('settings')
    expect(
      activePanelOf({ help: true, settings: true, market: true, manage: true, org: true }),
    ).toBe('help')
    expect(activePanelOf({ ...none, org: true })).toBe('org')
  })
})

describe('replaceSearchParams', () => {
  it('replaceState 写回 query，保留 path 与 hash，不压栈', () => {
    window.history.replaceState({}, '', '/s/abcdefgh?github_linked=1&keep=1#frag')
    const before = window.history.length
    const sp = new URLSearchParams(window.location.search)
    sp.delete('github_linked')
    replaceSearchParams(sp)
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/s/abcdefgh?keep=1#frag',
    )
    expect(window.history.length).toBe(before)
    sp.delete('keep')
    replaceSearchParams(sp)
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/s/abcdefgh#frag',
    )
    window.history.replaceState({}, '', '/')
  })
})

describe('站点工作区 URL /sites[/<slug>]（OCV5-797）', () => {
  afterEach(() => {
    cleanup()
    window.history.replaceState({}, '', '/')
  })

  it('parseSitesPath 只接受 /sites 与合法 slug 的 /sites/<slug>', () => {
    expect(parseSitesPath('/sites')).toEqual({ slug: null })
    expect(parseSitesPath('/sites/hello-1')).toEqual({ slug: 'hello-1' })
    expect(sitesPath(null)).toBe('/sites')
    expect(sitesPath('hello-1')).toBe('/sites/hello-1')
    expect(parseSitesPath('/sites/')).toBeNull()
    expect(parseSitesPath('/sites/hello/settings')).toBeNull()
    expect(parseSitesPath('/sites/AB')).toBeNull()
    expect(workspaceWantPath('sites', 's1', false, null, null)).toBe('/sites')
    expect(workspaceWantPath('sites', 's1', false, null, 'hello-1')).toBe('/sites/hello-1')
  })

  it('在 sites 工作区内点开站点 pushState；popstate 回 /sites 与 /sites/<slug> 正确反灌', () => {
    window.history.replaceState({}, '', '/')
    const push = vi.spyOn(window.history, 'pushState')
    const onPopWorkspace = vi.fn()
    const onOpenSites = vi.fn()
    const makeOpts = (workspace: 'chat' | 'sites', siteSlug: string | null): UseAppRouteOptions => ({
      enabled: true,
      inWorkspace: true,
      activeId: undefined,
      sessions: [],
      serverListSettled: true,
      pendingSessionId: null,
      clearPendingSession: () => {},
      selectSession: () => {},
      onPopToRoot: () => {},
      activePanel: null,
      workspace,
      siteSlug,
      onPopWorkspace,
      onOpenSites,
    })

    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: makeOpts('chat', null),
    })
    rerender(makeOpts('sites', null))
    expect(window.location.pathname).toBe('/sites')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(makeOpts('sites', 'demo-app'))
    expect(window.location.pathname).toBe('/sites/demo-app')
    expect(push).toHaveBeenCalledTimes(2)

    act(() => {
      window.history.pushState({}, '', '/sites')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('sites')
    expect(onOpenSites).toHaveBeenLastCalledWith(null)

    act(() => {
      window.history.pushState({}, '', '/sites/demo-app')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onOpenSites).toHaveBeenLastCalledWith('demo-app')
    push.mockRestore()
  })
})

describe('资料库 /library、插件与技能 /plugins|/skills、自动化 /automations 与旧 /computer 回落路由', () => {
  afterEach(() => {
    cleanup()
    window.history.replaceState({}, '', '/')
  })

  it('路径解析与 workspaceWantPath 输出精确匹配', () => {
    expect(parseLibraryPath('/library')).toBe(true)
    expect(parseLibraryPath('/library/')).toBe(false)
    expect(parseLibraryPath('/library/1')).toBe(false)

    expect(parsePluginsSkillsPath('/plugins')).toBe('plugins')
    expect(parsePluginsSkillsPath('/skills')).toBe('skills')
    expect(parsePluginsSkillsPath('/plugins/')).toBeNull()
    expect(parsePluginsSkillsPath('/skills/detail')).toBeNull()
    expect(pluginsSkillsPath('plugins')).toBe('/plugins')
    expect(pluginsSkillsPath('skills')).toBe('/skills')
    expect(pluginsSkillsPath(null)).toBe('/plugins')

    expect(parseAutomationsPath('/automations')).toBe(true)
    expect(parseAutomationsPath('/automations/')).toBe(false)
    expect(parseAutomationsPath('/automations/1')).toBe(false)

    expect(parseMemoryPath('/memory')).toBe(true)
    expect(parseMemoryPath('/memory/')).toBe(false)
    expect(parseMemoryPath('/memory/core')).toBe(false)

    expect(workspaceWantPath('library', 's1', false)).toBe('/library')
    expect(workspaceWantPath('plugins', 's1', false, null, null, 'plugins')).toBe('/plugins')
    expect(workspaceWantPath('plugins', 's1', false, null, null, 'skills')).toBe('/skills')
    expect(workspaceWantPath('automations', 's1', false)).toBe('/automations')
    expect(workspaceWantPath('memory', 's1', false)).toBe('/memory')
  })

  it('切到 library / plugins / automations / memory 时 pushState，页签切换 replaceState，popstate 正确反灌；旧 /computer 安全回落到 /', () => {
    window.history.replaceState({}, '', '/')
    const push = vi.spyOn(window.history, 'pushState')
    const onPopWorkspace = vi.fn()
    const onOpenPluginsSkills = vi.fn()
    const onPopToRoot = vi.fn()
    const makeOpts = (
      workspace: 'chat' | 'library' | 'plugins' | 'automations' | 'memory',
      pluginsTab: 'plugins' | 'skills' = 'plugins',
    ): UseAppRouteOptions => ({
      enabled: true,
      inWorkspace: true,
      activeId: undefined,
      sessions: [],
      serverListSettled: true,
      pendingSessionId: null,
      clearPendingSession: () => {},
      selectSession: () => {},
      onPopToRoot,
      activePanel: null,
      workspace,
      pluginsTab,
      onOpenPluginsSkills,
      onPopWorkspace,
    })

    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: makeOpts('chat'),
    })
    rerender(makeOpts('library'))
    expect(window.location.pathname).toBe('/library')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(makeOpts('plugins', 'plugins'))
    expect(window.location.pathname).toBe('/plugins')
    expect(push).toHaveBeenCalledTimes(2)

    // A-P1-4：/plugins ↔ /skills 互切走 pushState，使「专家 → 技能 → 插件」浏览器后退一致
    rerender(makeOpts('plugins', 'skills'))
    expect(window.location.pathname).toBe('/skills')
    expect(push).toHaveBeenCalledTimes(3)

    rerender(makeOpts('automations'))
    expect(window.location.pathname).toBe('/automations')
    expect(push).toHaveBeenCalledTimes(4)

    rerender(makeOpts('memory'))
    expect(window.location.pathname).toBe('/memory')
    expect(push).toHaveBeenCalledTimes(5)

    act(() => {
      window.history.pushState({}, '', '/library')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('library')

    act(() => {
      window.history.pushState({}, '', '/skills')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('skills')

    act(() => {
      window.history.pushState({}, '', '/automations')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('automations')

    act(() => {
      window.history.pushState({}, '', '/memory')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('memory')

    // 旧书签 /computer popstate 安全回落到 /
    act(() => {
      window.history.pushState({}, '', '/computer')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('chat')
    expect(onPopToRoot).toHaveBeenCalled()
    expect(window.location.pathname).toBe('/')
    push.mockRestore()
  })

  it('启动直接访问已下线的 /computer 路径时自动 replaceState 回落到 /', () => {
    window.history.replaceState({}, '', '/computer')
    renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: null,
        workspace: 'chat',
      }),
    )
    expect(window.location.pathname).toBe('/')
  })
})

describe('专家工作区 /experts 与旧 /market/* 兼容重定向（OCV5-1040）', () => {
  afterEach(() => {
    cleanup()
    window.history.replaceState({}, '', '/')
  })

  it('parseExpertsPath / parseLegacyMarketKind / workspaceWantPath / resolveLegacyMarketRedirect 精确映射', () => {
    expect(parseExpertsPath('/experts')).toBe(true)
    expect(parseExpertsPath('/experts/')).toBe(false)
    expect(parseExpertsPath('/experts/1')).toBe(false)
    expect(workspaceWantPath('experts', 's1', false)).toBe('/experts')

    expect(parseLegacyMarketKind('agent')).toBe('agent')
    expect(parseLegacyMarketKind('connector')).toBe('connector')
    expect(parseLegacyMarketKind('skill')).toBe('skill')
    expect(parseLegacyMarketKind('unknown')).toBeNull()

    expect(resolveLegacyMarketRedirect('/market', new URLSearchParams())).toBe('experts')
    expect(resolveLegacyMarketRedirect('/market', new URLSearchParams('kind=agent'))).toBe('experts')
    expect(resolveLegacyMarketRedirect('/market', new URLSearchParams('kind=skill'))).toBe('skills')
    expect(resolveLegacyMarketRedirect('/market', new URLSearchParams('kind=connector'))).toBe('plugins')
    expect(resolveLegacyMarketRedirect('/market/installed', new URLSearchParams())).toBe('experts')
    expect(resolveLegacyMarketRedirect('/market/publish', new URLSearchParams())).toBe('experts')
    expect(resolveLegacyMarketRedirect('/market/publish', new URLSearchParams('kind=skill'))).toBe('skills')
    expect(resolveLegacyMarketRedirect('/market/review', new URLSearchParams())).toBe('experts')
    expect(resolveLegacyMarketRedirect('/market/review', new URLSearchParams('kind=connector'))).toBe('plugins')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market'))).toBe('experts')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&kind=agent'))).toBe('experts')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&kind=skill'))).toBe('skills')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&kind=connector'))).toBe('plugins')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&tab=publish'))).toBe('experts')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&tab=publish&kind=skill'))).toBe('skills')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&tab=installed&kind=connector'))).toBe('plugins')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=market&tab=review'))).toBe('experts')
    expect(resolveLegacyMarketRedirect('/', new URLSearchParams('panel=settings'))).toBeNull()
    expect(resolveLegacyMarketRedirect('/experts', new URLSearchParams())).toBeNull()
  })

  it('启动访问旧 /market/* 或 ?panel=market&tab=publish 时平滑 replaceState 重定向并清掉 panel/tab/kind', () => {
    window.history.replaceState({}, '', '/market/publish?campaign=summer&kind=skill')
    const { unmount } = renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: null,
        workspace: 'plugins',
        pluginsTab: 'skills',
      }),
    )
    expect(window.location.pathname).toBe('/skills')
    expect(window.location.search).toBe('?campaign=summer')
    unmount()

    window.history.replaceState({}, '', '/?campaign=winter&panel=market&tab=publish&kind=agent')
    renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: null,
        workspace: 'experts',
      }),
    )
    expect(window.location.pathname).toBe('/experts')
    expect(window.location.search).toBe('?campaign=winter')
  })

  it('popstate 访问 /experts 与所有旧 /market/*、?panel=market* 路径均平滑重定向到三页并保留无关 query', () => {
    window.history.replaceState({}, '', '/')
    const onPopWorkspace = vi.fn()
    const onOpenPluginsSkills = vi.fn()
    const onPopPanel = vi.fn()
    renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: null,
        workspace: 'chat',
        onPopWorkspace,
        onOpenPluginsSkills,
        onPopPanel,
      }),
    )

    act(() => {
      window.history.pushState({}, '', '/experts')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')

    act(() => {
      window.history.pushState({}, '', '/market?campaign=spring&kind=skill')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('skills')
    expect(window.location.pathname).toBe('/skills')
    expect(window.location.search).toBe('?campaign=spring')

    act(() => {
      window.history.pushState({}, '', '/market?kind=connector')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('plugins')
    expect(window.location.pathname).toBe('/plugins')
    expect(window.location.search).toBe('')

    act(() => {
      window.history.pushState({}, '', '/market')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')
    expect(window.location.pathname).toBe('/experts')

    act(() => {
      window.history.pushState({}, '', '/market/installed?campaign=fall')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')
    expect(window.location.pathname).toBe('/experts')
    expect(window.location.search).toBe('?campaign=fall')

    act(() => {
      window.history.pushState({}, '', '/market/publish?campaign=summer&kind=skill')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('skills')
    expect(window.location.pathname).toBe('/skills')
    expect(window.location.search).toBe('?campaign=summer')

    act(() => {
      window.history.pushState({}, '', '/market/review')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')
    expect(window.location.pathname).toBe('/experts')
    expect(window.location.search).toBe('')

    act(() => {
      window.history.pushState({}, '', '/?campaign=summer&panel=market&tab=publish&kind=connector')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopPanel).toHaveBeenLastCalledWith(
      null,
      null,
      null,
      null,
      { tab: null, work: null, step: null },
    )
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('plugins')
    expect(window.location.pathname).toBe('/plugins')
    expect(window.location.search).toBe('?campaign=summer')

    act(() => {
      window.history.pushState({}, '', '/?campaign=summer&panel=market&tab=publish')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')
    expect(window.location.pathname).toBe('/experts')
    expect(window.location.search).toBe('?campaign=summer')
  })

  it('panel=settings 支持 section query，且 /memory 规范化为 /?panel=settings&section=memory（A-P0-1）', () => {
    expect(parseSettingsSection(new URLSearchParams('panel=settings&section=memory'))).toBe('memory')
    expect(parseSettingsSection(new URLSearchParams('panel=settings&section=channels'))).toBe('channels')
    expect(parseSettingsSection(new URLSearchParams('panel=settings&section=unknown'))).toBeNull()
    expect(parseSettingsSection(new URLSearchParams('panel=help&section=memory'))).toBeNull()

    const route = readLocationRoute({ pathname: '/', search: '?panel=settings&section=memory' })
    expect(route.panel).toBe('settings')
    expect(route.settingsSection).toBe('memory')

    const withMem = withPanelParams(new URLSearchParams('utm=1'), 'settings', null, null, null, {
      settingsSection: 'memory',
    })
    expect(withMem.toString()).toBe('utm=1&panel=settings&section=memory')

    const withDefault = withPanelParams(withMem, 'settings', null, null, null, {
      settingsSection: 'account',
    })
    expect(withDefault.toString()).toBe('utm=1&panel=settings')

    const closed = withPanelParams(withMem, null)
    expect(closed.toString()).toBe('utm=1')

    window.history.replaceState({}, '', '/memory?utm=1')
    const onPopPanel = vi.fn()
    const onPopWorkspace = vi.fn()
    renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: 'settings',
        activeSettingsSection: 'memory',
        onPopPanel,
        workspace: 'chat',
        onPopWorkspace,
      }),
    )

    expect(window.location.pathname).toBe('/')
    expect(window.location.search).toBe('?utm=1&panel=settings&section=memory')

    act(() => {
      window.history.pushState({}, '', '/?panel=settings&section=preferences')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopPanel).toHaveBeenLastCalledWith(
      'settings',
      null,
      null,
      null,
      expect.objectContaining({ settingsSection: 'preferences' }),
    )

    act(() => {
      window.history.pushState({}, '', '/memory?ref=nav')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('memory')
    expect(window.location.pathname).toBe('/')
    expect(window.location.search).toBe('?ref=nav&panel=settings&section=memory')
  })

  it('A-P1-4: 专家 → 技能 → 插件逐级 pushState 压栈，后退时依次回到技能再回到专家', () => {
    window.history.replaceState({}, '', '/')
    const push = vi.spyOn(window.history, 'pushState')
    const onPopWorkspace = vi.fn()
    const onOpenPluginsSkills = vi.fn()
    const makeOpts = (
      workspace: 'chat' | 'experts' | 'plugins',
      pluginsTab: 'plugins' | 'skills' = 'plugins',
    ): UseAppRouteOptions => ({
      enabled: true,
      inWorkspace: true,
      activeId: undefined,
      sessions: [],
      serverListSettled: true,
      pendingSessionId: null,
      clearPendingSession: () => {},
      selectSession: () => {},
      onPopToRoot: () => {},
      activePanel: null,
      workspace,
      pluginsTab,
      onPopWorkspace,
      onOpenPluginsSkills,
    })

    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: makeOpts('chat'),
    })
    rerender(makeOpts('experts'))
    expect(window.location.pathname).toBe('/experts')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(makeOpts('plugins', 'skills'))
    expect(window.location.pathname).toBe('/skills')
    expect(push).toHaveBeenCalledTimes(2)

    rerender(makeOpts('plugins', 'plugins'))
    expect(window.location.pathname).toBe('/plugins')
    expect(push).toHaveBeenCalledTimes(3)

    // 模拟从 /plugins 后退到 /skills，再后退到 /experts
    act(() => {
      window.history.replaceState({}, '', '/skills')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('plugins')
    expect(onOpenPluginsSkills).toHaveBeenLastCalledWith('skills')

    act(() => {
      window.history.replaceState({}, '', '/experts')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('experts')
  })

  it('OCV5-1176: /org 与 /org/<section> 一级工作区路由、子分区 replaceState 及旧 ?panel=org 重定向（完整保留 ?orgInvite=）', () => {
    expect(parseOrgPath('/org')).toEqual({ section: 'overview' })
    expect(parseOrgPath('/org/members')).toEqual({ section: 'members' })
    expect(parseOrgPath('/org/teams')).toEqual({ section: 'teams' })
    expect(parseOrgPath('/org/audit')).toEqual({ section: 'audit' })
    expect(parseOrgPath('/org/settings')).toEqual({ section: 'settings' })
    expect(parseOrgPath('/org/unknown')).toBeNull()
    expect(orgPath('overview')).toBe('/org')
    expect(orgPath('teams')).toBe('/org/teams')

    expect(resolveLegacyOrgRedirect(new URLSearchParams('panel=org'))).toBe('overview')
    expect(resolveLegacyOrgRedirect(new URLSearchParams('panel=org&section=audit'))).toBe('audit')
    expect(resolveLegacyOrgRedirect(new URLSearchParams('panel=settings'))).toBeNull()

    // 启动带旧 ?panel=org&section=teams&orgInvite=tok_123 自动迁移到 /org/teams 并完整保留 orgInvite
    window.history.replaceState({}, '', '/?panel=org&section=teams&orgInvite=tok_123')
    const { unmount } = renderHook(() =>
      useAppRoute({
        enabled: true,
        inWorkspace: true,
        activeId: undefined,
        sessions: [],
        serverListSettled: true,
        pendingSessionId: null,
        clearPendingSession: () => {},
        selectSession: () => {},
        onPopToRoot: () => {},
        activePanel: null,
        workspace: 'org',
        orgSection: 'teams',
      }),
    )
    expect(window.location.pathname).toBe('/org/teams')
    expect(window.location.search).toBe('?orgInvite=tok_123')
    unmount()

    // 对话 ↔ /org 用 pushState，/org 内子分区切换用 replaceState
    window.history.replaceState({}, '', '/')
    const push = vi.spyOn(window.history, 'pushState')
    const replace = vi.spyOn(window.history, 'replaceState')
    const onPopWorkspace = vi.fn()
    const onOpenOrg = vi.fn()
    const makeOrgOpts = (
      workspace: 'chat' | 'org',
      orgSection: 'overview' | 'members' | 'settings' = 'overview',
    ): UseAppRouteOptions => ({
      enabled: true,
      inWorkspace: true,
      activeId: undefined,
      sessions: [],
      serverListSettled: true,
      pendingSessionId: null,
      clearPendingSession: () => {},
      selectSession: () => {},
      onPopToRoot: () => {},
      activePanel: null,
      workspace,
      orgSection,
      onPopWorkspace,
      onOpenOrg,
    })

    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: makeOrgOpts('chat'),
    })
    push.mockClear()
    replace.mockClear()

    rerender(makeOrgOpts('org', 'overview'))
    expect(window.location.pathname).toBe('/org')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(makeOrgOpts('org', 'settings'))
    expect(window.location.pathname).toBe('/org/settings')
    expect(push).toHaveBeenCalledTimes(1)
    expect(replace).toHaveBeenCalledTimes(1)

    // popstate 访问旧 ?panel=org&orgInvite=abc
    act(() => {
      window.history.replaceState({}, '', '/?panel=org&section=members&orgInvite=abc')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('org')
    expect(onOpenOrg).toHaveBeenLastCalledWith('members')
    expect(window.location.pathname).toBe('/org/members')
    expect(window.location.search).toBe('?orgInvite=abc')
  })
})

describe('常驻 Agent 集群画布 /cluster 深链', () => {
  afterEach(() => {
    cleanup()
    window.history.replaceState({}, '', '/')
  })

  it('parseClusterPath 精确匹配 /cluster，workspaceWantPath 正确编码', () => {
    expect(parseClusterPath('/cluster')).toBe(true)
    expect(parseClusterPath('/cluster/')).toBe(false)
    expect(parseClusterPath('/cluster/agent-1')).toBe(false)
    expect(parseClusterPath('/clusters')).toBe(false)
    expect(parseClusterPath('/')).toBe(false)
    expect(workspaceWantPath('cluster', 's1', false)).toBe('/cluster')
    expect(workspaceWantPath('chat', 's1', false)).toBe('/s/s1')
    expect(readLocationRoute({ pathname: '/cluster', search: '' }).routingEnabled).toBe(true)
  })

  it('对话 ↔ /cluster 进出均走 pushState，popstate 可丝滑往返', () => {
    window.history.replaceState({}, '', '/s/chat-1')
    const push = vi.spyOn(window.history, 'pushState')
    const onPopWorkspace = vi.fn()
    const selectSession = vi.fn()
    const sessions = [
      {
        id: 'chat-1',
        title: '会话 1',
        ownerUserId: 'u1',
        createdAt: 1,
        lastAt: 1,
        updatedAt: '2026-12-29T00:00:00Z',
        messageCount: 2,
        pinned: false,
        projectId: null,
      },
    ]
    const makeOpts = (workspace: 'chat' | 'cluster'): UseAppRouteOptions => ({
      enabled: true,
      inWorkspace: true,
      activeId: 'chat-1',
      sessions,
      serverListSettled: true,
      pendingSessionId: null,
      clearPendingSession: () => {},
      selectSession,
      onPopToRoot: () => {},
      activePanel: null,
      workspace,
      onPopWorkspace,
    })

    const { rerender } = renderHook((o: UseAppRouteOptions) => useAppRoute(o), {
      initialProps: makeOpts('chat'),
    })
    push.mockClear()

    rerender(makeOpts('cluster'))
    expect(window.location.pathname).toBe('/cluster')
    expect(push).toHaveBeenCalledTimes(1)

    rerender(makeOpts('chat'))
    expect(window.location.pathname).toBe('/s/chat-1')
    expect(push).toHaveBeenCalledTimes(2)

    act(() => {
      window.history.pushState({}, '', '/cluster')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('cluster')

    act(() => {
      window.history.pushState({}, '', '/s/chat-1')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(onPopWorkspace).toHaveBeenLastCalledWith('chat')
    expect(selectSession).toHaveBeenLastCalledWith('chat-1')
    push.mockRestore()
  })
})
