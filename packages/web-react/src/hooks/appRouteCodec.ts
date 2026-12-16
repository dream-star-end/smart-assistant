import { isAssistantPrimarySessionId } from '@openclaude/protocol/browser'
import type { OrgSection } from '../components/org/orgShared'
import { isStudioPath } from '../lib/studio/path'
import {
  type ProductFeatureId,
  type SettingsDestinationSection,
  isProductFeatureId,
} from '../lib/productCapabilities'
import { TICKET_TYPES, type TicketType } from "../lib/taskboardFeature"
import { type TutorialCaseId, parseTutorialCaseId } from '../lib/tutorialCaseId'
import {
  type PanelParam,
  SETTINGS_SECTIONS,
  TUTORIAL_STEP_MAX,
  TUTORIAL_WORK_IDS,
  type TutorialTab,
  type TutorialWorkId,
} from '../lib/tutorialHref'

/** `/s/<id>` → 会话 id（形态对齐后端 peer.id 约束 `[A-Za-z0-9_-]`；不匹配返回 null）。 */
export function parseSessionPath(pathname: string): string | null {
  const m = /^\/s\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)
  return m ? m[1] : null
}

/** 工作区视图：对话主区 vs 任务面板全屏主区 vs 项目主页 vs 站点工作区 vs 资料库 vs 专家 vs 插件/技能 vs 自动化 vs 记忆 vs 组织 vs 行动中心。 */
export type WorkspaceView =
  | 'chat'
  | 'board'
  | 'project'
  | 'sites'
  | 'library'
  | 'experts'
  | 'plugins'
  | 'automations'
  | 'memory'
  | 'org'
  | 'actions'

export type OrgRoute = { section: OrgSection }

/** `/org` 或 `/org/<section>` → OrgRoute；未知子路径返回 null。 */
export function parseOrgPath(pathname: string): OrgRoute | null {
  if (pathname === '/org' || pathname === '/org/overview') return { section: 'overview' }
  const m = /^\/org\/(members|teams|skills|reports|invoices|audit|settings)$/.exec(pathname)
  return m ? { section: m[1] as OrgSection } : null
}

/** 组织工作区路径（默认概览省略子路径 `/org`）。 */
export function orgPath(section?: OrgSection | null): string {
  return !section || section === 'overview' ? '/org' : `/org/${section}`
}

/** 旧 `?panel=org`（及可选 `&section=<sec>`）自动重定向解析。 */
export function resolveLegacyOrgRedirect(params: URLSearchParams): OrgSection | null {
  if (parsePanelParam(params) !== 'org') return null
  const sec = params.get('section')
  return parseOrgPath(`/org/${sec ?? ''}`)?.section ?? 'overview'
}

export type MarketRouteKind = 'skill' | 'agent' | 'connector'

/** 旧 `?panel=market&kind=` 或 `/market?kind=` 类目参数解析。 */
export function parseLegacyMarketKind(raw: string | null): MarketRouteKind | null {
  if (raw === 'skill' || raw === 'agent' || raw === 'connector') return raw
  return null
}

/** `/experts` → true。只认精确路径，不吃 `/experts/` 或子路径。 */
export function parseExpertsPath(pathname: string): boolean {
  return pathname === '/experts'
}

export type LegacyMarketRedirectTarget = 'experts' | 'skills' | 'plugins'

export function isLegacyMarketPath(pathname: string): boolean {
  return pathname === '/market' || pathname.startsWith('/market/')
}

/**
 * 旧 `/market`、`/market/*`（含 `/market/installed`、`/market/publish`、`/market/review`）与 `?panel=market*` 兼容重定向映射：
 * - `?kind=skill` → `/skills`
 * - `?kind=connector` → `/plugins`
 * - 其余（含裸 `/market`、`/market/installed`、`/market/publish`、`/market/review`、`?kind=agent`）→ `/experts`
 */
export function resolveLegacyMarketRedirect(
  pathname: string,
  params: URLSearchParams,
): LegacyMarketRedirectTarget | null {
  if (!isLegacyMarketPath(pathname) && parsePanelParam(params) !== 'market') return null
  const kind = parseLegacyMarketKind(params.get('kind'))
  if (kind === 'skill') return 'skills'
  if (kind === 'connector') return 'plugins'
  return 'experts'
}

export function legacyMarketRedirectPath(target: LegacyMarketRedirectTarget): string {
  if (target === 'skills') return '/skills'
  if (target === 'plugins') return '/plugins'
  return '/experts'
}

/** `/library` → true。只认精确路径，不吃 `/library/` 或子路径。 */
export function parseLibraryPath(pathname: string): boolean {
  return pathname === '/library'
}

export type PluginsSkillsRouteTab = 'plugins' | 'skills'

/** `/plugins` → 'plugins'，`/skills` → 'skills'；其余返回 null。 */
export function parsePluginsSkillsPath(pathname: string): PluginsSkillsRouteTab | null {
  if (pathname === '/plugins') return 'plugins'
  if (pathname === '/skills') return 'skills'
  return null
}

/** 插件与技能工作区路径。 */
export function pluginsSkillsPath(tab?: PluginsSkillsRouteTab | null): string {
  return tab === 'skills' ? '/skills' : '/plugins'
}

/** `/automations` → true。只认精确路径，不吃 `/automations/` 或子路径。 */
export function parseAutomationsPath(pathname: string): boolean {
  return pathname === '/automations'
}

/** `/memory` → true。只认精确路径，不吃 `/memory/` 或子路径。 */
export function parseMemoryPath(pathname: string): boolean {
  return pathname === '/memory'
}

/** `/actions` → true。只认精确路径，不吃 `/actions/` 或子路径。 */
export function parseActionsPath(pathname: string): boolean {
  return pathname === '/actions'
}

/** 站点工作区位置：null = 列表主页 `/sites`；非空 = 站点详情 `/sites/<slug>`。 */
export type SitesRoute = { slug: string | null }

/** `/sites` 或 `/sites/<slug>` → SitesRoute；未知子路径返回 null。 */
export function parseSitesPath(pathname: string): SitesRoute | null {
  if (pathname === '/sites') return { slug: null }
  const m = /^\/sites\/([a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9]))$/.exec(pathname)
  return m ? { slug: m[1] } : null
}

/** 站点工作区路径。 */
export function sitesPath(slug?: string | null): string {
  return slug ? `/sites/${slug}` : '/sites'
}

/** 项目主页页签。概览是默认页签，不进路径（`/p/<id>`）；其余为 `/p/<id>/<tab>`。 */
export type ProjectTab = 'overview' | 'chats' | 'files' | 'outputs' | 'research'
export const PROJECT_TABS: readonly ProjectTab[] = ['overview', 'chats', 'files', 'outputs', 'research']

/** 项目主页位置：哪个项目、哪个页签。 */
export type ProjectRoute = { projectId: string; tab: ProjectTab }

/**
 * `/p/<id>` / `/p/<id>/<tab>` → 项目主页位置。id 形态与会话路径同一约束（服务端是 UUID，
 * 本地乐观项目是 `local-proj-<ts>`）；未知页签、`/p/<id>/overview`、尾斜杠一律不认（返回 null）。
 */
export function parseProjectPath(pathname: string): ProjectRoute | null {
  const m = /^\/p\/([A-Za-z0-9_-]{1,64})(?:\/(chats|files|outputs|research))?$/.exec(pathname)
  if (!m) return null
  return { projectId: m[1], tab: (m[2] as ProjectTab | undefined) ?? 'overview' }
}

/** 项目主页位置 → 路径（概览省略页签段）。 */
export function projectPath(route: ProjectRoute): string {
  return route.tab === 'overview' ? `/p/${route.projectId}` : `/p/${route.projectId}/${route.tab}`
}

/** `/board` 视图。`inbox/backlog` 仅保留旧调用兼容，URL 读取会归一到任务列表。 */
export type BoardViewParam =
  | 'board'
  | 'list'
  | 'scheduled'
  | 'events'
  | 'inbox'
  | 'backlog'
  | 'cost'
  | 'weekly'

/** `/board` → true。只认精确路径，不吃 `/board/` 或子路径。 */
export function parseBoardPath(pathname: string): boolean {
  return pathname === '/board'
}

/**
 * 会话路径镜像的 wantPath。board / sites 工作区必须产出对应顶层路径，否则会话镜像会把
 * 顶级路径冲回 `/` 或 `/s/<id>`。
 */
export function workspaceWantPath(
  workspace: WorkspaceView,
  activeId: string | undefined,
  isEmptyDraft: boolean,
  project?: ProjectRoute | null,
  siteSlug?: string | null,
  pluginsTab?: PluginsSkillsRouteTab | null,
  orgSection?: OrgSection | null,
): string {
  if (workspace === 'board') return '/board'
  if (workspace === 'sites') return sitesPath(siteSlug)
  if (workspace === 'library') return '/library'
  if (workspace === 'experts') return '/experts'
  if (workspace === 'plugins') return pluginsSkillsPath(pluginsTab)
  if (workspace === 'automations') return '/automations'
  if (workspace === 'memory') return '/memory'
  if (workspace === 'org') return orgPath(orgSection)
  if (workspace === 'actions') return '/actions'
  // project 工作区缺位置（不应发生）时按对话处理，不产出无效的 `/p/`。
  if (workspace === 'project' && project) return projectPath(project)
  if (activeId && isAssistantPrimarySessionId(activeId)) return '/'
  return activeId && !isEmptyDraft ? `/s/${activeId}` : '/'
}

const BOARD_VIEWS: ReadonlySet<string> = new Set([
  'board',
  'list',
  'scheduled',
  'events',
  'inbox',
  'backlog',
  'cost',
  'weekly',
])
const BOARD_TICKET_TYPES: ReadonlySet<string> = new Set(TICKET_TYPES)

/**
 * `?view=` → 任务面板视图。旧的 inbox/backlog 深链归一到任务列表；
 * 缺省 / 未知值由调用方传入设备偏好，纯函数默认仍回落看板。
 */
export function parseBoardView(
  sp: URLSearchParams,
  fallback: 'board' | 'list' = 'board',
): BoardViewParam {
  const v = sp.get('view')
  if (v === 'inbox' || v === 'backlog') return 'list'
  return v && BOARD_VIEWS.has(v) ? (v as BoardViewParam) : fallback
}

/** `?ticket=` → identifier（空/空白当没有）。 */
export function parseBoardTicket(sp: URLSearchParams): string | null {
  const t = sp.get('ticket')?.trim()
  return t ? t : null
}

/** `?ticketType=` → 看板流水线类型（未知值当没有，让后端挑默认）。 */
export function parseBoardTicketType(sp: URLSearchParams): TicketType | null {
  const v = sp.get('ticketType')
  return v && BOARD_TICKET_TYPES.has(v) ? (v as TicketType) : null
}

/**
 * 保留其他 query（含 `?panel=`）；`view`/`ticket`/`ticketType` 只在 board 工作区出现。
 * 默认看板省略 `view=board`，未选类型省略 `ticketType`（由后端挑非终态最多的 type）。
 * 离开 board 时三者都清理。
 */
export function withBoardParams(
  input: URLSearchParams,
  view: BoardViewParam | null,
  ticket?: string | null,
  ticketType?: TicketType | null,
): URLSearchParams {
  const next = new URLSearchParams(input)
  const normalizedView = view === 'inbox' || view === 'backlog' ? 'list' : view
  if (normalizedView && normalizedView !== 'board') next.set('view', normalizedView)
  else next.delete('view')
  if (view && ticket) next.set('ticket', ticket)
  else next.delete('ticket')
  if (view && ticketType) next.set('ticketType', ticketType)
  else next.delete('ticketType')
  return next
}

/** `?panel=` → 面板名（未知值一律当没有，防深链打开不存在的面板）。 */
export function parsePanelParam(sp: URLSearchParams): PanelParam | null {
  const v = sp.get('panel')
  return v === 'settings' || v === 'market' || v === 'manage' || v === 'org' || v === 'help'
    ? v
    : null
}

/** `?panel=settings&section=` → 设置中心分区；非 settings 或未知分区返回 null。 */
export function parseSettingsSection(sp: URLSearchParams): SettingsDestinationSection | null {
  if (parsePanelParam(sp) !== 'settings') return null
  const v = sp.get('section')
  return v && SETTINGS_SECTIONS.has(v) ? (v as SettingsDestinationSection) : null
}

const COMMUNITY_TUTORIAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** `?panel=help&community=` → 公开教程 id；非 help / 非法 id 返回 null。 */
export function parseTutorialCommunity(sp: URLSearchParams): string | null {
  if (parsePanelParam(sp) !== 'help') return null
  const id = sp.get('community')?.trim() ?? ''
  return COMMUNITY_TUTORIAL_ID_RE.test(id) ? id : null
}

/** `?panel=help&topic=` → 稳定教程 id；非 help / 未知 id 返回 null。 */
export function parseTutorialTopic(sp: URLSearchParams): ProductFeatureId | null {
  if (parsePanelParam(sp) !== 'help') return null
  // community / case / topic 互斥；community 与 case 都优先于旧 topic。
  if (parseTutorialCommunity(sp) || parseTutorialCase(sp)) return null
  const topic = sp.get('topic')
  return isProductFeatureId(topic) ? topic : null
}

/** `?panel=help&case=` → 稳定案例 id；非 help / 未知 id 返回 null。 */
export function parseTutorialCase(sp: URLSearchParams): TutorialCaseId | null {
  if (parsePanelParam(sp) !== 'help') return null
  if (parseTutorialCommunity(sp)) return null
  return parseTutorialCaseId(sp.get('case'))
}

/** `?panel=help&tab=` → 一级页签；非 help / 与 community·case·topic·work 同在 / 未知值返回 null。 */
export function parseTutorialTab(sp: URLSearchParams): TutorialTab | null {
  if (parsePanelParam(sp) !== 'help') return null
  const v = sp.get('tab')
  // 经验分享：文章详情带 community=<id>，页签仍是 blog。
  if (v === 'blog') return parseTutorialCase(sp) || parseTutorialTopic(sp) ? null : 'blog'
  if (parseTutorialCommunity(sp) || parseTutorialCase(sp) || parseTutorialTopic(sp)) return null
  if (parseTutorialWork(sp)) return null
  return v === 'start' || v === 'cases' ? v : null
}

/** `?panel=help&work=` → 精选作品 id；非 help / 与 community·case·topic 同在 / 未知 id 返回 null。 */
export function parseTutorialWork(sp: URLSearchParams): TutorialWorkId | null {
  if (parsePanelParam(sp) !== 'help') return null
  if (parseTutorialCommunity(sp) || parseTutorialCase(sp) || parseTutorialTopic(sp)) return null
  const v = sp.get('work')
  return v && TUTORIAL_WORK_IDS.has(v) ? (v as TutorialWorkId) : null
}

/** `?panel=help&topic=…&step=` → 目标步骤序号（1 起）；没有 topic、非正整数或越界返回 null。 */
export function parseTutorialStep(sp: URLSearchParams): number | null {
  if (!parseTutorialTopic(sp)) return null
  const raw = sp.get('step')
  if (!raw || !/^\d{1,2}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 && n <= TUTORIAL_STEP_MAX ? n : null
}

/**
 * 当前 location 上的特判页与启动深链（OCV5-467 自 App.tsx 移入）。App 每次渲染都调用一次：
 * 特判开关须随 URL 变化（离开 /reset-password 后 routingEnabled 会翻转），不能冻结在 boot；
 * panel 与 tutorial* 只被 App 的 useState 初值消费。
 * - /reset-password?token=…：密码重置邮件链接（gateway SPA fallback 对无扩展名路径回退
 *   index.html），启动即进入 AuthGate 的 reset 模式；
 * - /desktop/enroll?enrollment_id=：桌面 enrollment 确认页（同族）；
 * - demo / reset-password / desktop/enroll 不启用路由（routingEnabled=false，URL 原样保留）。
 */
export type LocationRoute = {
  params: URLSearchParams
  demo: boolean
  resetToken: string | undefined
  desktopEnroll: boolean
  /** OCV5-593: /studio[/…] is the media studio's own full-page surface. */
  studio: boolean
  routingEnabled: boolean
  panel: PanelParam | null
  settingsSection: SettingsDestinationSection | null
  tutorialCommunity: string | null
  tutorialCase: TutorialCaseId | null
  tutorialTopic: ProductFeatureId | null
  tutorialTab: TutorialTab | null
  tutorialWork: TutorialWorkId | null
  tutorialStep: number | null
}

export function readLocationRoute(loc: { pathname: string; search: string }): LocationRoute {
  const params = new URLSearchParams(loc.search)
  const demo = params.get('demo') === '1'
  const resetToken =
    !demo && loc.pathname === '/reset-password' ? params.get('token') || undefined : undefined
  const desktopEnroll = !demo && loc.pathname === '/desktop/enroll'
  const studio = !demo && isStudioPath(loc.pathname)
  const routingEnabled = !demo && !resetToken && !desktopEnroll && !studio
  const tutorialCommunity = routingEnabled ? parseTutorialCommunity(params) : null
  const tutorialCase = routingEnabled ? parseTutorialCase(params) : null
  return {
    params,
    demo,
    resetToken,
    desktopEnroll,
    studio,
    routingEnabled,
    panel: routingEnabled ? parsePanelParam(params) : null,
    settingsSection: routingEnabled ? parseSettingsSection(params) : null,
    tutorialCommunity,
    tutorialCase,
    tutorialTopic:
      routingEnabled && !tutorialCase && !tutorialCommunity ? parseTutorialTopic(params) : null,
    // 教程中心一级页签 / 精选作品 / 目标步骤深链（tutorials 审计 TU-17）：解析函数自带互斥，
    // 有 topic/case/community 时 tab、work 为 null；step 只跟 topic。
    tutorialTab: routingEnabled ? parseTutorialTab(params) : null,
    tutorialWork: routingEnabled ? parseTutorialWork(params) : null,
    tutorialStep: routingEnabled ? parseTutorialStep(params) : null,
  }
}

/** 面板深链单选优先级：教程 > 设置 > 市场 > 管理 > 组织（同一时刻仅镜像一个顶层中心）。 */
export function activePanelOf(open: {
  help: boolean
  settings: boolean
  market: boolean
  manage: boolean
  org: boolean
}): PanelParam | null {
  if (open.help) return 'help'
  if (open.settings) return 'settings'
  if (open.market) return 'market'
  if (open.manage) return 'manage'
  if (open.org) return 'org'
  return null
}
