import { isAssistantPrimarySessionId } from '@openclaude/protocol/browser'
import { useEffect, useRef } from 'react'
import type { OrgSection } from '../components/org/orgShared'
import type { ProductFeatureId, SettingsDestinationSection } from '../lib/productCapabilities'
import type { TicketType } from '../lib/taskboardFeature'
import type { TutorialCaseId } from '../lib/tutorialCaseId'
import {
  type PanelParam,
  type TutorialPanelExtras,
  type TutorialTab,
  type TutorialWorkId,
  tutorialHref,
  withPanelParams,
} from '../lib/tutorialHref'
import type { Session } from '../lib/types'
import {
  parseSessionPath, type WorkspaceView, parseOrgPath, orgPath, resolveLegacyOrgRedirect,
  parseExpertsPath, isLegacyMarketPath, resolveLegacyMarketRedirect, legacyMarketRedirectPath,
  parseLibraryPath, type PluginsSkillsRouteTab, parsePluginsSkillsPath, parseAutomationsPath,
  parseMemoryPath, parseActionsPath, parseSitesPath, type ProjectRoute, parseProjectPath,
  type BoardViewParam, parseBoardPath, workspaceWantPath, parseBoardView, parseBoardTicket,
  parseBoardTicketType, withBoardParams, parsePanelParam, parseSettingsSection,
  parseTutorialCommunity, parseTutorialTopic, parseTutorialCase, parseTutorialTab,
  parseTutorialWork, parseTutorialStep,
} from './appRouteCodec'

export {
  type PanelParam,
  type TutorialPanelExtras,
  type TutorialTab,
  type TutorialWorkId,
  tutorialHref,
  withPanelParams,
}

export {
  parseSessionPath, type WorkspaceView, type OrgRoute, parseOrgPath, orgPath, resolveLegacyOrgRedirect,
  type MarketRouteKind, parseLegacyMarketKind, parseExpertsPath,
  type LegacyMarketRedirectTarget, resolveLegacyMarketRedirect, legacyMarketRedirectPath,
  parseLibraryPath, type PluginsSkillsRouteTab, parsePluginsSkillsPath, pluginsSkillsPath,
  parseAutomationsPath, parseMemoryPath, parseActionsPath, type SitesRoute, parseSitesPath,
  sitesPath, type ProjectTab, PROJECT_TABS, type ProjectRoute, parseProjectPath, projectPath,
  type BoardViewParam, parseBoardPath, workspaceWantPath, parseBoardView, parseBoardTicket,
  parseBoardTicketType, withBoardParams, parsePanelParam, parseSettingsSection,
  parseTutorialCommunity, parseTutorialTopic, parseTutorialCase, parseTutorialTab,
  parseTutorialWork, parseTutorialStep, type LocationRoute, readLocationRoute, activePanelOf,
} from './appRouteCodec'

/**
 * 任务默认展示：窄屏优先列表，`md` 及以上优先看板。
 * 传参形式供单测与非浏览器调用；不传时读取与 `useMdViewport` 相同的媒体查询。
 */
export function preferredBoardView(isDesktop?: boolean): 'board' | 'list' {
  const desktop =
    isDesktop ??
    (typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(min-width: 768px)').matches)
  return desktop ? 'board' : 'list'
}

/** 一次性 query（OAuth 回调标记、邀请 token 等）消费后写回：replaceState，保留 path 与 hash。 */
export function replaceSearchParams(sp: URLSearchParams): void {
  const q = sp.toString()
  window.history.replaceState(
    {},
    '',
    window.location.pathname + (q ? `?${q}` : '') + window.location.hash,
  )
}

/**
 * P7 —— 最小路由（无路由库，自写）：URL 是 App 状态的单向镜像 + popstate 反灌。
 * 历史栈语义（boss 定夺 2026-07-02）：**后退 = 上一个会话**（ChatGPT 式）——
 * 用户主动的会话导航（切会话/新建）pushState 压栈；以下四种情形 replace 不压栈：
 *   1. draft 首发（`/` → `/s/<id>`，同一逻辑位置只是 URL 形态毕业）；
 *   2. 首次选中（boot 自动选中最近会话/深链恢复，启动噪音不进栈）；
 *   3. 删除当前会话回 `/`（死条目不留在栈里）；
 *   4. popstate 反灌（URL 本就是权威，镜像 effect 天然 no-op）。
 *
 * 规则：
 * - 选中会话 → `/s/<id>`；无选中 / 新建的空会话（尚无消息的 draft，链接无分享意义）/
 *   删除当前会话 → `/`。
 * - 启动深链 `/s/<id>`：进工作区后等会话出现在侧栏（IndexedDB 注水或 listSessions 到达）
 *   再 selectSession；listSessions 落定仍不存在 → 放弃并回 `/`（随后"自动选中上次会话"
 *   恢复正常判定）。恢复未决期间 URL 深链优先于最近会话（holdAutoSelect）。
 * - popstate：按 URL 切会话（/s/<id> 且会话存在 → selectSession；已删除的死条目 →
 *   清选中 + replaceState 修正 URL；/ → 清选中回空会话态）。
 * - 面板深链 `?panel=settings|market|manage|org|help`：boot 由 App 在 useState 初始化时读取
 *   （parsePanelParam）；教程另带稳定 `case` 或兼容旧版的 `topic`。打开/关闭经本 hook replaceState 同步回 query
 *   （面板不压栈，且保留其他无关 query）。
 *   教程中心的一级页签 `tab=start|cases`（案例展厅为默认、不写）、精选作品 `work=planet|gravity`、
 *   功能教程的目标步骤 `step=<1..>` 同样只在 `panel=help` 下出现（tutorials 审计 TU-17 / TU-02）。
 *   叫 `tab` 而不是审计里写的 `view`：`?view=` 已被 /board 工作区占用，离开 board 的镜像 effect 会把它清掉。
 * - 工作区视图 `chat | board`：board 时路径为 `/board`（与会话路径并列，不是 ?panel=）。
 *   对话 ↔ 任务面板用 pushState（后退回到上一位置）。`?view=board|list|inbox|cost|weekly|backlog`、
 *   `?ticket=<identifier>` 与 `?ticketType=bug|feature|spike|chore` 走 replaceState，复用「保留无关 query」语义；离开 /board 时清掉。
 * - 项目主页 `/p/<id>[/<tab>]`（tab = chats|files|outputs；概览不写）：第三个并列工作区。
 *   进出项目主页、换项目用 pushState；同一项目内换页签 replaceState（与 board 的 ?view= 同理，
 *   页签不压栈）。启动深链等项目列表到达再打开；列表落定仍不存在 → 放弃并回 `/`。
 *   popstate 到不存在的项目 → 回空态并 replace 成 `/`。
 * - demo / reset-password 特判不启用（enabled=false，URL 原样保留）。
 */
export type UseAppRouteOptions = {
  /** 非 demo 且非 reset-password 时启用。 */
  enabled: boolean
  /** 已进入工作区（auth+user 就绪）：深链恢复与 popstate 只在工作区内生效。 */
  inWorkspace: boolean
  activeId: string | undefined
  sessions: Session[]
  /** listSessions 已落定（useSessionList）：判定深链会话"确实不存在"的依据。 */
  serverListSettled: boolean
  /** 启动深链 `/s/<id>` 的未决恢复目标（App 持有该 state 以同步暂停自动选中）。 */
  pendingSessionId: string | null
  clearPendingSession: () => void
  selectSession: (id: string) => void
  /** popstate 回到 `/`：清除选中（回空会话态）。 */
  onPopToRoot: () => void
  /** 当前打开的面板（App 派生；顶层中心互斥并按单一优先级镜像）。 */
  activePanel: PanelParam | null
  /** settings 打开时的当前分区（非默认 account 时镜像到 `?panel=settings&section=`）。 */
  activeSettingsSection?: SettingsDestinationSection | null
  /** help 打开时的旧版功能教程；案例总览/案例详情为 null。 */
  activeTopic?: ProductFeatureId | null
  /** help 打开时的案例；功能教程/案例总览为 null。 */
  activeCase?: TutorialCaseId | null
  /** help 打开时的社区教程公开 id；与 case/topic 互斥。 */
  activeCommunity?: string | null
  /** help 打开且停在一级页签「快速上手 / 案例脚本」时（案例展厅 = null，不进 URL）。 */
  activeTutorialTab?: TutorialTab | null
  /** help 打开且停在精选作品详情时的作品 id。 */
  activeTutorialWork?: TutorialWorkId | null
  /** help 打开某篇功能教程时的目标步骤（深链 `step=`，1 起）；无则 null。 */
  activeTutorialStep?: number | null
  /** popstate 反灌面板/query（外部 help / settings 深链恢复时使用）。 */
  onPopPanel?: (
    panel: PanelParam | null,
    topic: ProductFeatureId | null,
    caseId: TutorialCaseId | null,
    communityId: string | null,
    extras: {
      tab: TutorialTab | null
      work: TutorialWorkId | null
      step: number | null
      settingsSection?: SettingsDestinationSection | null
    },
  ) => void
  /** 当前工作区。缺省 chat，保持旧调用方零改动。 */
  workspace?: WorkspaceView
  /** board 工作区的三视图（镜像到 `?view=`）。 */
  boardView?: BoardViewParam
  /** board 工作区打开的单据 identifier（镜像到 `?ticket=`）。 */
  boardTicket?: string | null
  /** board 工作区的单据类型（镜像到 `?ticketType=`；null = 让后端挑默认）。 */
  boardTicketType?: TicketType | null
  /** popstate 反灌工作区（`/board` ↔ `/` `/s/<id>`）。 */
  onPopWorkspace?: (workspace: WorkspaceView) => void
  /** project 工作区当前位置（workspace = project 时必传）。 */
  projectRoute?: ProjectRoute | null
  /**
   * 启动深链 `/p/<id>` 的未决恢复目标（App 持有；未决期间不回写 URL）。
   * 任何用户导航都要作废它：popstate 由本 hook 清；选会话 / 新建 / 开任务面板或项目由 App 清。
   */
  pendingProject?: ProjectRoute | null
  clearPendingProject?: () => void
  /** 已知项目 id（判断深链 / popstate 的项目是否存在）。 */
  projectIds?: readonly string[]
  /** 项目列表已成功拉取过一次：判定深链项目"确实不存在"的依据。 */
  projectListSettled?: boolean
  /** 打开项目主页（深链恢复 / popstate 反灌）。 */
  onOpenProject?: (route: ProjectRoute) => void
  /** sites 工作区当前选中的站点 slug（null = `/sites` 列表，非空 = `/sites/<slug>`）。 */
  siteSlug?: string | null
  /** 打开/切换站点工作区（popstate 反灌）。 */
  onOpenSites?: (slug: string | null) => void
  /** plugins 工作区当前页签（`/plugins` vs `/skills`）。 */
  pluginsTab?: PluginsSkillsRouteTab | null
  /** 打开/切换插件与技能工作区（popstate 反灌）。 */
  onOpenPluginsSkills?: (tab: PluginsSkillsRouteTab) => void
  /** org 工作区当前分区（`/org` vs `/org/<section>`）。 */
  orgSection?: OrgSection | null
  /** 打开/切换组织工作区分区（popstate 反灌）。 */
  onOpenOrg?: (section: OrgSection) => void
  /** popstate 反灌 board 的 view/ticket/ticketType。 */
  onPopBoardParams?: (
    view: BoardViewParam,
    ticket: string | null,
    ticketType: TicketType | null,
  ) => void
}

export function useAppRoute(opts: UseAppRouteOptions): void {
  const { enabled, inWorkspace, activeId, sessions, serverListSettled, pendingSessionId } = opts
  const { activePanel, activeSettingsSection, activeTopic, activeCase, activeCommunity } = opts
  const { activeTutorialTab, activeTutorialWork, activeTutorialStep } = opts
  // 回调/最新值经 ref 镜像（App 每渲染传新闭包；popstate 监听只挂一次仍读最新）。
  const cbRef = useRef(opts)
  cbRef.current = opts

  // popstate：浏览器后退/前进 → URL 为权威反灌状态。仅工作区内响应（登录页/首页的
  // 历史导航不该操作会话态）。
  useEffect(() => {
    if (!enabled) return
    const onPop = () => {
      if (!cbRef.current.inWorkspace) return
      // 用户前进/后退即放弃未决的 /p/<id> 启动恢复：列表迟到后不能再把人拽回项目主页。
      if (cbRef.current.pendingProject) cbRef.current.clearPendingProject?.()
      const query = new URLSearchParams(location.search)
      const poppedPanel = parsePanelParam(query)
      const legacyMarketRedirect = resolveLegacyMarketRedirect(location.pathname, query)
      const legacyOrgRedirect = resolveLegacyOrgRedirect(query)
      const poppedSettingsSection = parseSettingsSection(query)
      cbRef.current.onPopPanel?.(
        legacyMarketRedirect ||
          legacyOrgRedirect ||
          poppedPanel === 'market' ||
          poppedPanel === 'org'
          ? null
          : poppedPanel,
        parseTutorialTopic(query),
        parseTutorialCase(query),
        parseTutorialCommunity(query),
        {
          tab: parseTutorialTab(query),
          work: parseTutorialWork(query),
          step: parseTutorialStep(query),
          ...(poppedSettingsSection ? { settingsSection: poppedSettingsSection } : {}),
        },
      )
      const id = parseSessionPath(location.pathname)
      const poppedProject = parseProjectPath(location.pathname)
      const poppedSites = parseSitesPath(location.pathname)
      const poppedPluginsTab = parsePluginsSkillsPath(location.pathname)
      const poppedOrg = parseOrgPath(location.pathname)
      if (legacyMarketRedirect) {
        if (legacyMarketRedirect === 'experts') {
          cbRef.current.onPopWorkspace?.('experts')
        } else {
          cbRef.current.onPopWorkspace?.('plugins')
          cbRef.current.onOpenPluginsSkills?.(legacyMarketRedirect)
        }
        const cleaned = new URLSearchParams(query)
        cleaned.delete('panel')
        cleaned.delete('tab')
        cleaned.delete('kind')
        const q = cleaned.toString()
        history.replaceState(
          {},
          '',
          legacyMarketRedirectPath(legacyMarketRedirect) + (q ? `?${q}` : '') + location.hash,
        )
      } else if (legacyOrgRedirect) {
        cbRef.current.onPopWorkspace?.('org')
        cbRef.current.onOpenOrg?.(legacyOrgRedirect)
        const cleaned = new URLSearchParams(query)
        cleaned.delete('panel')
        cleaned.delete('section')
        const q = cleaned.toString()
        history.replaceState(
          {},
          '',
          orgPath(legacyOrgRedirect) + (q ? `?${q}` : '') + location.hash,
        )
      } else if (poppedOrg) {
        cbRef.current.onPopWorkspace?.('org')
        cbRef.current.onOpenOrg?.(poppedOrg.section)
        if (location.pathname !== orgPath(poppedOrg.section)) {
          history.replaceState({}, '', orgPath(poppedOrg.section) + location.search + location.hash)
        }
      } else if (id) {
        cbRef.current.onPopWorkspace?.('chat')
        if (isAssistantPrimarySessionId(id)) {
          cbRef.current.selectSession(id)
          history.replaceState({}, '', `/${location.search}${location.hash}`)
        } else if (cbRef.current.sessions.some((s) => s.id === id)) {
          cbRef.current.selectSession(id)
        } else {
          // 历史栈里的已删除会话:回空态并 replace 修正 URL(不再制造新条目)。
          cbRef.current.onPopToRoot()
          history.replaceState({}, '', `/${location.search}${location.hash}`)
        }
      } else if (poppedSites) {
        cbRef.current.onPopWorkspace?.('sites')
        cbRef.current.onOpenSites?.(poppedSites.slug)
      } else if (parseBoardPath(location.pathname)) {
        // /board 是并列工作区，不能当未知路径掉进空分支（主区会仍停在对话）。
        cbRef.current.onPopWorkspace?.('board')
        cbRef.current.onPopBoardParams?.(
          parseBoardView(query, preferredBoardView()),
          parseBoardTicket(query),
          parseBoardTicketType(query),
        )
      } else if (parseLibraryPath(location.pathname)) {
        cbRef.current.onPopWorkspace?.('library')
      } else if (parseExpertsPath(location.pathname)) {
        cbRef.current.onPopWorkspace?.('experts')
      } else if (poppedPluginsTab) {
        cbRef.current.onPopWorkspace?.('plugins')
        cbRef.current.onOpenPluginsSkills?.(poppedPluginsTab)
      } else if (parseAutomationsPath(location.pathname)) {
        cbRef.current.onPopWorkspace?.('automations')
      } else if (parseActionsPath(location.pathname)) {
        cbRef.current.onPopWorkspace?.('actions')
      } else if (parseMemoryPath(location.pathname)) {
        cbRef.current.onPopWorkspace?.('memory')
        const normalized = withPanelParams(query, 'settings', null, null, null, {
          settingsSection: 'memory',
        })
        const q = normalized.toString()
        history.replaceState({}, '', `/${q ? `?${q}` : ''}${location.hash}`)
      } else if (location.pathname === '/computer' || location.pathname.startsWith('/computer/')) {
        // 已下线的旧书签 `/computer` 安全回落至 `/`，不白屏不报错。
        cbRef.current.onPopWorkspace?.('chat')
        cbRef.current.onPopToRoot()
        history.replaceState({}, '', `/${location.search}${location.hash}`)
      } else if (poppedProject) {
        if ((cbRef.current.projectIds ?? []).includes(poppedProject.projectId)) {
          cbRef.current.onPopWorkspace?.('project')
          cbRef.current.onOpenProject?.(poppedProject)
        } else {
          // 历史栈里已删除的项目：与已删除会话同样回空态并 replace 修正 URL。
          cbRef.current.onPopWorkspace?.('chat')
          cbRef.current.onPopToRoot()
          history.replaceState({}, '', `/${location.search}${location.hash}`)
        }
      } else if (location.pathname === '/') {
        cbRef.current.onPopWorkspace?.('chat')
        cbRef.current.onPopToRoot()
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [enabled])

  // 启动深链恢复：等目标会话出现（IndexedDB 注水或 listSessions 到达）再选中；
  // listSessions 落定仍不存在 → 放弃（URL 由下方镜像 effect 回写 `/`，自动选中随之解锁）。
  useEffect(() => {
    if (!enabled || !inWorkspace || !pendingSessionId) return
    if (isAssistantPrimarySessionId(pendingSessionId) || sessions.some((s) => s.id === pendingSessionId)) {
      cbRef.current.clearPendingSession()
      cbRef.current.selectSession(pendingSessionId)
    } else if (serverListSettled) {
      cbRef.current.clearPendingSession()
    }
  }, [enabled, inWorkspace, pendingSessionId, sessions, serverListSettled])

  // 启动深链 `/p/<id>`：等项目列表；项目存在 → 打开主页；列表落定仍不存在 → 放弃
  // （pending 清掉后镜像 effect 按对话工作区把 URL replace 成 `/` 或自动选中的会话）。
  const { pendingProject, projectIds, projectListSettled } = opts
  useEffect(() => {
    if (!enabled || !inWorkspace || !pendingProject) return
    if ((projectIds ?? []).includes(pendingProject.projectId)) {
      cbRef.current.clearPendingProject?.()
      cbRef.current.onOpenProject?.(pendingProject)
    } else if (projectListSettled) {
      cbRef.current.clearPendingProject?.()
    }
  }, [enabled, inWorkspace, pendingProject, projectIds, projectListSettled])

  // activeId → URL 路径镜像。空会话 draft（列表里 messageCount=0，典型为「新建会话」
  // 尚未首发）不占 URL —— 首次发送后计数>0 自然落 /s/<id>；popstate 到侧栏没有的 id 时
  // 列表查不到 → 不视作 draft，URL 保持用户所到之处。
  // push/replace 取舍见文件头「历史栈语义」:会话间导航 push,其余 replace。
  const activeEntry = activeId ? sessions.find((s) => s.id === activeId) : undefined
  const isEmptyDraft = activeEntry !== undefined && activeEntry.messageCount === 0
  const workspace: WorkspaceView = opts.workspace ?? 'chat'
  const projectRoute = workspace === 'project' ? (opts.projectRoute ?? null) : null
  const siteSlug = workspace === 'sites' ? (opts.siteSlug ?? null) : null
  const pluginsTab = workspace === 'plugins' ? (opts.pluginsTab ?? 'plugins') : null
  const orgSection = workspace === 'org' ? (opts.orgSection ?? 'overview') : null
  const wantPath = workspaceWantPath(
    workspace,
    activeId,
    isEmptyDraft,
    projectRoute,
    siteSlug,
    pluginsTab,
    orgSection,
  )
  const routeProjectId = projectRoute?.projectId
  const prevIdRef = useRef<string | undefined>(undefined)
  const prevWorkspaceRef = useRef<WorkspaceView | undefined>(undefined)
  const prevProjectIdRef = useRef<string | undefined>(undefined)
  const prevSiteSlugRef = useRef<string | null | undefined>(undefined)
  const prevPluginsTabRef = useRef<PluginsSkillsRouteTab | null | undefined>(undefined)
  const prevOrgSectionRef = useRef<OrgSection | null | undefined>(undefined)
  useEffect(() => {
    if (!enabled) return
    // 深链恢复未决：不回写（否则把 URL 里的 /s/<id> 或 /p/<id> 冲成当前空态的 /）。
    if (pendingSessionId || pendingProject) return
    const prevId = prevIdRef.current
    const prevWorkspace = prevWorkspaceRef.current
    const prevProjectId = prevProjectIdRef.current
    const prevSiteSlug = prevSiteSlugRef.current
    const prevPluginsTab = prevPluginsTabRef.current
    const prevOrgSection = prevOrgSectionRef.current
    prevIdRef.current = activeId
    prevWorkspaceRef.current = workspace
    prevProjectIdRef.current = routeProjectId
    prevSiteSlugRef.current = siteSlug
    prevPluginsTabRef.current = pluginsTab
    prevOrgSectionRef.current = orgSection
    const currentSearch = new URLSearchParams(location.search)
    const hasLegacyOrgPanel = currentSearch.get('panel') === 'org'
    if (location.pathname === wantPath && !hasLegacyOrgPanel) return // popstate 反灌/深链恢复:URL 已是权威
    let suffix = location.search + location.hash
    if (isLegacyMarketPath(location.pathname) || currentSearch.get('panel') === 'market') {
      currentSearch.delete('panel')
      currentSearch.delete('tab')
      currentSearch.delete('kind')
      const q = currentSearch.toString()
      suffix = (q ? `?${q}` : '') + location.hash
    } else if (hasLegacyOrgPanel) {
      currentSearch.delete('panel')
      currentSearch.delete('section')
      const q = currentSearch.toString()
      suffix = (q ? `?${q}` : '') + location.hash
    }
    // 组织工作区内切换子分区：同一工作台内换视角走 replaceState（进出 /org 走下方跨工作区 pushState）。
    if (workspace === 'org' && prevWorkspace === 'org' && prevOrgSection !== orgSection) {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    if (workspace === 'org' && prevWorkspace === 'org') {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    // A-P1-4：/skills 与 /plugins 已是一级并列工作区，互切走 pushState，确保「专家 → 技能 → 插件」后退完全一致。
    if (
      workspace === 'plugins' &&
      prevWorkspace === 'plugins' &&
      prevPluginsTab !== pluginsTab
    ) {
      history.pushState({}, '', wantPath + suffix)
      return
    }
    if (workspace === 'plugins' && prevWorkspace === 'plugins') {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    // 站点工作区内从 `/sites` 点进 `/sites/<slug>` 或切换站点：push，浏览器后退回列表。
    if (
      workspace === 'sites' &&
      prevWorkspace === 'sites' &&
      prevSiteSlug !== siteSlug
    ) {
      history.pushState({}, '', wantPath + suffix)
      return
    }
    // 项目主页内换页签：同一位置换视角，replace（不压栈）；换项目是用户导航，push。
    if (
      workspace === 'project' &&
      prevWorkspace === 'project' &&
      prevProjectId === routeProjectId
    ) {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    if (workspace === 'project' && prevWorkspace === 'project') {
      history.pushState({}, '', wantPath + suffix)
      return
    }
    // 对话 ↔ 任务面板 / 站点 / 项目：用户换工作区，push（后退=上一个位置）。首次 boot 的
    // prevWorkspace 为空走下面的 replace 分支（启动噪音不压栈）。
    if (prevWorkspace !== undefined && prevWorkspace !== workspace) {
      history.pushState({}, '', wantPath + suffix)
      return
    }
    // 助理主会话进出始终 replaceState，不污染浏览器后退栈。
    if (isAssistantPrimarySessionId(activeId) || isAssistantPrimarySessionId(prevId)) {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    // 同一会话的 URL 形态毕业(draft 首发 / → /s/<id>):同一逻辑位置,replace;
    // 首次选中(prevId 空:boot 自动选中最近会话,或落地后的第一次点击):启动噪音不压栈。
    if ((activeId !== undefined && activeId === prevId) || prevId === undefined) {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    // 回 / 且来源会话已不在列表(删除当前会话):死条目不进历史栈,replace。
    if (
      wantPath === '/' &&
      activeId === undefined &&
      !cbRef.current.sessions.some((s) => s.id === prevId)
    ) {
      history.replaceState({}, '', wantPath + suffix)
      return
    }
    // 用户会话导航(切会话/新建):pushState —— 后退=上一个会话。
    history.pushState({}, '', wantPath + suffix)
  }, [enabled, pendingSessionId, pendingProject, wantPath, activeId, workspace, routeProjectId, siteSlug, pluginsTab, orgSection])

  // 面板 → ?panel= query（replaceState；关闭时清参数）。不限工作区：未登录携带
  // ?panel= 深链时面板 state 已在 App 初始化为打开（进工作区即呈现），此 effect 恰好
  // no-op 保参；登出后面板关闭 → 参数即时清理。
  useEffect(() => {
    if (!enabled) return
    const current = new URLSearchParams(location.search)
    const hadLegacyMarket = current.get('panel') === 'market' && activePanel !== 'market'
    const hadLegacyOrg = current.get('panel') === 'org' && activePanel !== 'org'
    const next = withPanelParams(current, activePanel, activeTopic, activeCase, activeCommunity, {
      tab: activeTutorialTab,
      work: activeTutorialWork,
      step: activeTutorialStep,
      settingsSection: activeSettingsSection,
    })
    if (hadLegacyMarket) next.delete('kind')
    if (hadLegacyOrg) next.delete('section')
    const q = next.toString()
    if (q === current.toString()) return
    history.replaceState({}, '', location.pathname + (q ? `?${q}` : '') + location.hash)
  }, [
    enabled,
    activePanel,
    activeSettingsSection,
    activeTopic,
    activeCase,
    activeCommunity,
    activeTutorialTab,
    activeTutorialWork,
    activeTutorialStep,
  ])

  // board → ?view= / ?ticket= / ?ticketType=（replaceState；离开 /board 时清参数）。
  // 与 withPanelParams 一样只改自己的键，campaign / panel 等无关 query 原样保留。
  const { boardView, boardTicket, boardTicketType } = opts
  useEffect(() => {
    if (!enabled) return
    const current = new URLSearchParams(location.search)
    const next = withBoardParams(
      current,
      workspace === 'board' ? (boardView ?? 'board') : null,
      workspace === 'board' ? boardTicket : null,
      workspace === 'board' ? boardTicketType : null,
    )
    const q = next.toString()
    if (q === current.toString()) return
    history.replaceState({}, '', location.pathname + (q ? `?${q}` : '') + location.hash)
  }, [enabled, workspace, boardView, boardTicket, boardTicketType])
}

export function useActionsRoute(opts: {
  enabled: boolean
  inWorkspace: boolean
  actionsOpen: boolean
  openActions: () => void
  closeActions: () => void
  onPopToBoard?: () => void
  onPopToSites?: (slug: string | null) => void
  onPopToLibrary?: () => void
  onPopToExperts?: () => void
  onPopToPlugins?: (tab: PluginsSkillsRouteTab) => void
  onPopToOrg?: (section: OrgSection) => void
  onPopToSession?: (id: string) => void
  onPopToRoot?: () => void
}): void {
  const cbRef = useRef(opts)
  cbRef.current = opts
  useEffect(() => {
    if (!opts.enabled || !opts.actionsOpen || location.pathname === '/actions') return
    history.pushState({}, '', '/actions' + location.search + location.hash)
  }, [opts.enabled, opts.actionsOpen])
  useEffect(() => {
    if (!opts.enabled) return
    const onPop = () => {
      if (!cbRef.current.inWorkspace) return
      const p = location.pathname
      if (parseActionsPath(p)) { cbRef.current.openActions(); return }
      if (!cbRef.current.actionsOpen) return
      cbRef.current.closeActions()
      const sites = parseSitesPath(p)
      const plugins = parsePluginsSkillsPath(p)
      const org = parseOrgPath(p)
      const sid = parseSessionPath(p)
      if (parseBoardPath(p)) cbRef.current.onPopToBoard?.()
      else if (sites) cbRef.current.onPopToSites?.(sites.slug)
      else if (parseLibraryPath(p)) cbRef.current.onPopToLibrary?.()
      else if (parseExpertsPath(p)) cbRef.current.onPopToExperts?.()
      else if (plugins) cbRef.current.onPopToPlugins?.(plugins)
      else if (org) cbRef.current.onPopToOrg?.(org.section)
      else if (sid) cbRef.current.onPopToSession?.(sid)
      else if (p === '/') cbRef.current.onPopToRoot?.()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [opts.enabled])
}
