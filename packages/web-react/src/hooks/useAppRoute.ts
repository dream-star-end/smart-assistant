import { useEffect, useRef } from 'react'
import { isStudioPath } from '../lib/studio/path'
import {
  type ProductFeatureId,
  type SettingsDestinationSection,
  isProductFeatureId,
} from '../lib/productCapabilities'
import { TICKET_TYPES, type TicketType } from "../lib/taskboardFeature"
import { type TutorialCaseId, parseTutorialCaseId } from '../lib/tutorialCaseId'
import { SIGNATURE_WORK_IDS, type SignatureWorkId } from '../lib/tutorialSignatureWorkIds'
import type { Session } from '../lib/types'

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
export type PanelParam = 'settings' | 'market' | 'manage' | 'org' | 'help'

/** `/s/<id>` → 会话 id（形态对齐后端 peer.id 约束 `[A-Za-z0-9_-]`；不匹配返回 null）。 */
export function parseSessionPath(pathname: string): string | null {
  const m = /^\/s\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)
  return m ? m[1] : null
}

/** 工作区视图：对话主区 vs 任务面板全屏主区 vs 项目主页 vs 站点工作区 vs 资料库 vs 专家 vs 插件/技能 vs 自动化 vs 记忆 vs 发布/审核工坊。 */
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
  | 'market'

export type MarketRouteTab = 'browse' | 'installed' | 'publish' | 'review'
export type MarketRouteKind = 'skill' | 'agent' | 'connector'

/** `/market` → 'browse'，`/market/installed|publish|review` → 对应分区；其余返回 null。 */
export function parseMarketPath(pathname: string): MarketRouteTab | null {
  if (pathname === '/market') return 'browse'
  if (pathname === '/market/installed') return 'installed'
  if (pathname === '/market/publish') return 'publish'
  if (pathname === '/market/review') return 'review'
  return null
}

/** 能力市场工作区路径（默认发现页为 `/market`）。 */
export function marketPath(tab?: MarketRouteTab | null): string {
  if (tab === 'installed') return '/market/installed'
  if (tab === 'publish') return '/market/publish'
  if (tab === 'review') return '/market/review'
  return '/market'
}

/** 旧 `?panel=market&tab=` 参数归一化。 */
export function parseLegacyMarketTab(raw: string | null): MarketRouteTab {
  if (raw === 'installed' || raw === 'publish' || raw === 'review') return raw
  return 'browse'
}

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

/**
 * 旧 `/market` 与 `?panel=market` 兼容重定向映射：
 * - `/market` 或 `/market?kind=agent` 或 `?panel=market&kind=agent` → `/experts`
 * - `/market?kind=skill` 或 `?panel=market&kind=skill` → `/skills`
 * - `/market?kind=connector` 或 `?panel=market&kind=connector` → `/plugins`
 * - `/market/publish`、`/market/review`、`/market/installed` 与对应 `?panel=market&tab=` 保持在能力发布/审核工坊。
 */
export function resolveLegacyMarketRedirect(
  pathname: string,
  params: URLSearchParams,
): LegacyMarketRedirectTarget | null {
  const isBrowsePath = pathname === '/market'
  const isLegacyPanelBrowse =
    parseMarketPath(pathname) === null &&
    parsePanelParam(params) === 'market' &&
    parseLegacyMarketTab(params.get('tab')) === 'browse'
  if (!isBrowsePath && !isLegacyPanelBrowse) return null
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
  marketTab?: MarketRouteTab | null,
): string {
  if (workspace === 'board') return '/board'
  if (workspace === 'sites') return sitesPath(siteSlug)
  if (workspace === 'library') return '/library'
  if (workspace === 'experts') return '/experts'
  if (workspace === 'plugins') return pluginsSkillsPath(pluginsTab)
  if (workspace === 'automations') return '/automations'
  if (workspace === 'memory') return '/memory'
  if (workspace === 'market') return marketPath(marketTab)
  // project 工作区缺位置（不应发生）时按对话处理，不产出无效的 `/p/`。
  if (workspace === 'project' && project) return projectPath(project)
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

const SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsDestinationSection>([
  'account',
  'usage',
  'api-access',
  'preferences',
  'memory',
  'hotkeys',
  'feedback',
  'about',
])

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

/**
 * 教程中心一级页签里需要进 URL 的：案例展厅是默认态，不写参数。`blog` = 经验分享（OCV5-577），
 * 它的文章详情复用 `community=<id>`（与 tab=blog 同在才算经验分享，否则仍是教程工作室）。
 */
export type TutorialTab = 'start' | 'cases' | 'blog'
/**
 * 精选作品 id（`planet` / `gravity`）。只取轻量的 `tutorialSignatureWorkIds`，**不要**改回 import
 * `tutorialSignatureWorks`：它会把 tutorialCaseCatalog 拖进入口静态闭包，撞 first-screen-budget 门
 * （集成⑤预演实测 useAppRoute chunk 1.7KB → 30.7KB gzip）。
 */
export type TutorialWorkId = SignatureWorkId
/** 功能教程「跟着做」里的目标步骤（1 起算）；上限只是防御，越界由教程中心回退到顶部。 */
const TUTORIAL_STEP_MAX = 99
const TUTORIAL_WORK_IDS: ReadonlySet<string> = new Set<string>(SIGNATURE_WORK_IDS)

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

/** help 面板除 topic / case / community 之外的可选定位：页签、精选作品、目标步骤。 */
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

/** 一次性 query（OAuth 回调标记、邀请 token 等）消费后写回：replaceState，保留 path 与 hash。 */
export function replaceSearchParams(sp: URLSearchParams): void {
  const q = sp.toString()
  window.history.replaceState(
    {},
    '',
    window.location.pathname + (q ? `?${q}` : '') + window.location.hash,
  )
}

export type TutorialPanelExtras = {
  tab?: TutorialTab | null
  work?: TutorialWorkId | null
  step?: number | null
  settingsSection?: SettingsDestinationSection | null
}

/**
 * 保留其他 query；community/case/topic 互斥；无选择即案例总览；离开 help 时全部清理。
 * `extras`：`work` 只在没有 community/case/topic 时写（作品详情本身就是案例展厅页签，故不再写 tab）；
 * `tab` 只在没有 work 时写；`step` 只跟着 topic 走；`settingsSection` 只在 `panel=settings` 且非默认 `account` 时写。
 */
export function withPanelParams(
  input: URLSearchParams,
  panel: PanelParam | null,
  topic?: ProductFeatureId | null,
  caseId?: TutorialCaseId | null,
  communityId?: string | null,
  extras?: TutorialPanelExtras,
): URLSearchParams {
  const next = new URLSearchParams(input)
  if (panel) next.set('panel', panel)
  else next.delete('panel')
  next.delete('tab')
  next.delete('work')
  next.delete('step')
  next.delete('section')
  if (
    panel === 'settings' &&
    extras?.settingsSection &&
    extras.settingsSection !== 'account' &&
    SETTINGS_SECTIONS.has(extras.settingsSection)
  ) {
    next.set('section', extras.settingsSection)
  }
  if (panel === 'help' && communityId) {
    next.set('community', communityId)
    next.delete('case')
    next.delete('topic')
    if (extras?.tab === 'blog') next.set('tab', 'blog')
  } else if (panel === 'help' && caseId) {
    next.set('case', caseId)
    next.delete('topic')
    next.delete('community')
  } else if (panel === 'help' && topic) {
    next.set('topic', topic)
    next.delete('case')
    next.delete('community')
    const step = extras?.step
    if (step && Number.isInteger(step) && step >= 1 && step <= TUTORIAL_STEP_MAX) {
      next.set('step', String(step))
    }
  } else {
    next.delete('case')
    next.delete('topic')
    next.delete('community')
    if (panel === 'help') {
      if (extras?.work && TUTORIAL_WORK_IDS.has(extras.work)) next.set('work', extras.work)
      else if (extras?.tab === 'start' || extras?.tab === 'cases' || extras?.tab === 'blog')
        next.set('tab', extras.tab)
    }
  }
  return next
}

/**
 * 生成可复制/新标签打开的教程深链。与状态镜像共用 withPanelParams，确保 campaign、
 * 邀请码等无关 query 以及当前 pathname/hash 都不会被卡片链接静默丢掉。
 */
export function tutorialHref(
  locationLike: { pathname: string; search: string; hash: string },
  topic?: ProductFeatureId | null,
  caseId?: TutorialCaseId | null,
  communityId?: string | null,
  extras?: TutorialPanelExtras,
): string {
  const query = withPanelParams(
    new URLSearchParams(locationLike.search),
    'help',
    topic,
    caseId,
    communityId,
    extras,
  ).toString()
  return `${locationLike.pathname}${query ? `?${query}` : ''}${locationLike.hash}`
}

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
  /** market 工作区当前页签（`/market` | `/market/installed` | `/market/publish` | `/market/review`）。 */
  marketTab?: MarketRouteTab | null
  /** 打开/切换能力市场工作区（popstate 反灌或旧 `?panel=market` 归一化）。 */
  onOpenMarket?: (tab: MarketRouteTab, kind?: MarketRouteKind) => void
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
      const poppedMarketTab = legacyMarketRedirect ? null : parseMarketPath(location.pathname)
      const legacyMarketPop = !legacyMarketRedirect && !poppedMarketTab && poppedPanel === 'market'
      const poppedSettingsSection = parseSettingsSection(query)
      cbRef.current.onPopPanel?.(
        legacyMarketRedirect || legacyMarketPop || poppedPanel === 'market' ? null : poppedPanel,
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
      } else if (legacyMarketPop) {
        const legacyTab = parseLegacyMarketTab(query.get('tab'))
        const legacyKind = parseLegacyMarketKind(query.get('kind')) ?? undefined
        cbRef.current.onPopWorkspace?.('market')
        cbRef.current.onOpenMarket?.(legacyTab, legacyKind)
        const cleaned = new URLSearchParams(query)
        cleaned.delete('panel')
        cleaned.delete('tab')
        cleaned.delete('kind')
        const q = cleaned.toString()
        history.replaceState({}, '', marketPath(legacyTab) + (q ? `?${q}` : '') + location.hash)
      } else if (poppedMarketTab) {
        cbRef.current.onPopWorkspace?.('market')
        cbRef.current.onOpenMarket?.(poppedMarketTab)
        if (poppedPanel === 'market') {
          const cleaned = new URLSearchParams(query)
          cleaned.delete('panel')
          const q = cleaned.toString()
          history.replaceState({}, '', location.pathname + (q ? `?${q}` : '') + location.hash)
        }
      } else if (id) {
        cbRef.current.onPopWorkspace?.('chat')
        if (cbRef.current.sessions.some((s) => s.id === id)) {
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
    if (sessions.some((s) => s.id === pendingSessionId)) {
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
  const marketTab = workspace === 'market' ? (opts.marketTab ?? 'browse') : null
  const wantPath = workspaceWantPath(
    workspace,
    activeId,
    isEmptyDraft,
    projectRoute,
    siteSlug,
    pluginsTab,
    marketTab,
  )
  const routeProjectId = projectRoute?.projectId
  const prevIdRef = useRef<string | undefined>(undefined)
  const prevWorkspaceRef = useRef<WorkspaceView | undefined>(undefined)
  const prevProjectIdRef = useRef<string | undefined>(undefined)
  const prevSiteSlugRef = useRef<string | null | undefined>(undefined)
  const prevPluginsTabRef = useRef<PluginsSkillsRouteTab | null | undefined>(undefined)
  useEffect(() => {
    if (!enabled) return
    // 深链恢复未决：不回写（否则把 URL 里的 /s/<id> 或 /p/<id> 冲成当前空态的 /）。
    if (pendingSessionId || pendingProject) return
    const prevId = prevIdRef.current
    const prevWorkspace = prevWorkspaceRef.current
    const prevProjectId = prevProjectIdRef.current
    const prevSiteSlug = prevSiteSlugRef.current
    const prevPluginsTab = prevPluginsTabRef.current
    prevIdRef.current = activeId
    prevWorkspaceRef.current = workspace
    prevProjectIdRef.current = routeProjectId
    prevSiteSlugRef.current = siteSlug
    prevPluginsTabRef.current = pluginsTab
    if (location.pathname === wantPath) return // popstate 反灌/深链恢复:URL 已是权威
    let suffix = location.search + location.hash
    if (location.pathname === '/market' && wantPath !== '/market') {
      const cleaned = new URLSearchParams(location.search)
      cleaned.delete('panel')
      cleaned.delete('tab')
      cleaned.delete('kind')
      const q = cleaned.toString()
      suffix = (q ? `?${q}` : '') + location.hash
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
    // 能力市场工作区内切换页签（/market ↔ /market/installed|publish|review）：同一工作区换视角，replace（不压栈）。
    if (workspace === 'market' && prevWorkspace === 'market') {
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
  }, [enabled, pendingSessionId, pendingProject, wantPath, activeId, workspace, routeProjectId, siteSlug, pluginsTab])

  // 面板 → ?panel= query（replaceState；关闭时清参数）。不限工作区：未登录携带
  // ?panel= 深链时面板 state 已在 App 初始化为打开（进工作区即呈现），此 effect 恰好
  // no-op 保参；登出后面板关闭 → 参数即时清理。
  useEffect(() => {
    if (!enabled) return
    const current = new URLSearchParams(location.search)
    const hadLegacyMarket = current.get('panel') === 'market' && activePanel !== 'market'
    const next = withPanelParams(current, activePanel, activeTopic, activeCase, activeCommunity, {
      tab: activeTutorialTab,
      work: activeTutorialWork,
      step: activeTutorialStep,
      settingsSection: activeSettingsSection,
    })
    if (hadLegacyMarket) next.delete('kind')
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
