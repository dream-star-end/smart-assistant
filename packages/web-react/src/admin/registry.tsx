import type { ComponentType } from 'react'
import { type RetryableLazyComponent, createRetryableLazy } from '../components/ui/retryableLazy'
import {
  ADMIN_GROUP_ORDER,
  ADMIN_HUBS,
  ADMIN_PAGE_METAS,
  ADMIN_SIMPLE_GROUP_ORDER,
  ADMIN_TAB_ALIASES,
  type AdminGroup,
  type AdminHubDef,
  type AdminHubId,
  type AdminPageMeta,
  type AdminSimpleGroup,
  type AdminSimpleGroupEntry,
  type AdminSimpleNavOptions,
  type AdminVisibilityOptions,
  SELFHOST_GOVERNANCE_META,
  SELFHOST_MOVE_META,
  adminTabKeys,
  buildAdminHubPeers,
  buildSimpleAdminGroups,
  getAdminHubDef,
} from './routesMeta'

/**
 * 管理后台页面注册表 —— 懒加载页面组件装配点。
 * 元数据与路由白名单已抽离至 `./routesMeta.ts`（零页面组件依赖），本文件只负责装配 `Component`。
 */
export {
  ADMIN_GROUP_ORDER,
  ADMIN_HUBS,
  ADMIN_SIMPLE_GROUP_ORDER,
  ADMIN_TAB_ALIASES,
  type AdminGroup,
  type AdminHubDef,
  type AdminHubId,
  type AdminPageMeta,
  type AdminSimpleGroup,
  type AdminSimpleGroupEntry,
  type AdminSimpleNavOptions,
  type AdminVisibilityOptions,
  adminTabKeys,
  getAdminHubDef,
}

export type AdminPage = AdminPageMeta & {
  Component: RetryableLazyComponent<ComponentType>
}

// 逐页可重建懒块（chunk 404 时清缓存重试，配合 AdminShell 的 LazyBoundary 兜底）。
const lz = (loader: () => Promise<{ default: ComponentType }>) => createRetryableLazy(loader)

const ADMIN_PAGE_COMPONENTS: Record<string, RetryableLazyComponent<ComponentType>> = {
  dashboard: lz(() => import('./pages/dashboard')),
  statusWall: lz(() => import('./pages/statusWall')),
  users: lz(() => import('./pages/users')),
  pools: lz(() => import('./pages/accounts')),
  remotePools: lz(() => import('./pages/remotePools')),
  accountGroups: lz(() => import('./pages/accountGroups')),
  egressProxies: lz(() => import('./pages/egressProxies')),
  containers: lz(() => import('./pages/containers')),
  hosts: lz(() => import('./pages/hosts')),
  siteDbHosts: lz(() => import('./pages/siteDbHosts')),
  ledger: lz(() => import('./pages/ledger')),
  orders: lz(() => import('./pages/orders')),
  pricing: lz(() => import('./pages/pricing')),
  plans: lz(() => import('./pages/plans')),
  org: lz(() => import('./pages/org')),
  modelGrants: lz(() => import('./pages/modelGrants')),
  sitePay: lz(() => import('./pages/sitePay')),
  feedback: lz(() => import('./pages/feedback')),
  autoDreamFindings: lz(() => import('./pages/autoDreamFindings')),
  productFriction: lz(() =>
    import('./pages/audit/ProductFrictionTab').then((m) => ({ default: m.ProductFrictionTab })),
  ),
  inbox: lz(() => import('./pages/inbox')),
  marketplace: lz(() => import('./pages/marketplace')),
  blog: lz(() => import('./pages/blog')),
  tutorials: lz(() => import('./pages/tutorials')),
  literature: lz(() => import('./pages/literature')),
  settings: lz(() => import('./pages/settings')),
  health: lz(() => import('./pages/health')),
  alerts: lz(() => import('./pages/alerts')),
  contentReviews: lz(() => import('./pages/contentReviews')),
  selfheal: lz(() => import('./pages/selfheal')),
  audit: lz(() => import('./pages/audit')),
  systemEval: lz(() => import('./pages/systemEval')),
  traceWaterfall: lz(() => import('./pages/traceWaterfall')),
  rsiCockpit: lz(() => import('./pages/rsiCockpit')),
}

export const adminPages: AdminPage[] = ADMIN_PAGE_METAS.map((meta) => ({
  ...meta,
  Component: ADMIN_PAGE_COMPONENTS[meta.key]!,
}))

/** 个人版自托管专属页：不进默认 29 商业通用页列表，仅在服务端探测确认启用后按需注入。 */
export const SELFHOST_GOVERNANCE_PAGE: AdminPage = {
  ...SELFHOST_GOVERNANCE_META,
  Component: lz(() => import('./pages/governance')),
}

const selfhostPages: AdminPage[] = [
  SELFHOST_GOVERNANCE_PAGE,
  { ...SELFHOST_MOVE_META, Component: lz(() => import('./pages/hostMove')) },
]

/** 取某 tab 的元数据与组件；非法 key 回落 dashboard（第一页）。 */
export function getAdminPage(tab: string): AdminPage {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab
  return adminPages.find((p) => p.key === key) ?? adminPages[0]!
}

/** 按可见性解析当前页；未确认个人版治理启用时，深链 `#tab=governance` 强制回落 dashboard。 */
export function getVisibleAdminPage(tab: string, opts?: AdminVisibilityOptions): AdminPage {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab
  if (opts?.selfhostGovernance) {
    const gated = selfhostPages.find((p) => p.key === key)
    if (gated) return gated
  }
  return getAdminPage(key)
}

/** 按 ADMIN_GROUP_ORDER 分组后的页面（默认 29 商业通用页）。 */
export const adminGroups: { group: AdminGroup; pages: AdminPage[] }[] = ADMIN_GROUP_ORDER.map(
  (group) => ({ group, pages: adminPages.filter((p) => p.group === group) }),
)

/** 按可见性生成侧栏分组（商业版恒为 29 通用页，零功能存在性泄漏）。 */
export function getVisibleAdminGroups(
  opts?: AdminVisibilityOptions,
): { group: AdminGroup; pages: AdminPage[] }[] {
  if (!opts?.selfhostGovernance) return adminGroups
  return adminGroups.map((entry) => {
    const extra = selfhostPages.filter((p) => p.group === entry.group)
    return extra.length ? { ...entry, pages: [...entry.pages, ...extra] } : entry
  })
}

/** 当前可见的全部页面（29 通用页 + 确认启用后的个人版专属页）。 */
function listVisibleAdminPages(opts?: AdminVisibilityOptions): AdminPage[] {
  return opts?.selfhostGovernance ? [...adminPages, ...selfhostPages] : adminPages
}

/**
 * 「简洁模式」侧栏：5 个白话分组，仅含核心高频页（`essential`）。
 * 若 `activeTab` 是低频高级页，则把它临时附带进所属分组（紧随同聚合组成员），并标出 `transientKey`，
 * 管理员从深链或 ⌘K 直达低频页时侧栏仍能定位当前位置，绝不迷路。
 */
export function getSimpleAdminGroups(
  opts?: AdminSimpleNavOptions,
): AdminSimpleGroupEntry<AdminPage>[] {
  return buildSimpleAdminGroups(listVisibleAdminPages(opts), opts?.activeTab)
}

/** 某 tab 所在聚合组的全部可见成员（含自身，按聚合组顺序）；无聚合组时返回空数组。 */
export function getAdminHubPeers(tab: string, opts?: AdminVisibilityOptions): AdminPage[] {
  return buildAdminHubPeers(listVisibleAdminPages(opts), tab)
}
