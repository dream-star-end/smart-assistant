import type { ComponentType } from "react";
import { type RetryableLazyComponent, createRetryableLazy } from "../components/ui/retryableLazy";
import {
  ADMIN_GROUP_ORDER,
  ADMIN_PAGE_METAS,
  ADMIN_TAB_ALIASES,
  type AdminGroup,
  type AdminPageMeta,
  type AdminVisibilityOptions,
  SELFHOST_GOVERNANCE_META,
  adminTabKeys,
} from "./routesMeta";

/**
 * 管理后台页面注册表 —— 懒加载页面组件装配点。
 * 元数据与路由白名单已抽离至 `./routesMeta.ts`（零页面组件依赖），本文件只负责装配 `Component`。
 */
export {
  ADMIN_GROUP_ORDER,
  ADMIN_TAB_ALIASES,
  type AdminGroup,
  type AdminPageMeta,
  type AdminVisibilityOptions,
  adminTabKeys,
};

export type AdminPage = AdminPageMeta & {
  Component: RetryableLazyComponent<ComponentType>;
};

// 逐页可重建懒块（chunk 404 时清缓存重试，配合 AdminShell 的 LazyBoundary 兜底）。
const lz = (loader: () => Promise<{ default: ComponentType }>) => createRetryableLazy(loader);

const ADMIN_PAGE_COMPONENTS: Record<string, RetryableLazyComponent<ComponentType>> = {
  dashboard: lz(() => import("./pages/dashboard")),
  users: lz(() => import("./pages/users")),
  pools: lz(() => import("./pages/accounts")),
  remotePools: lz(() => import("./pages/remotePools")),
  accountGroups: lz(() => import("./pages/accountGroups")),
  egressProxies: lz(() => import("./pages/egressProxies")),
  containers: lz(() => import("./pages/containers")),
  hosts: lz(() => import("./pages/hosts")),
  ledger: lz(() => import("./pages/ledger")),
  orders: lz(() => import("./pages/orders")),
  pricing: lz(() => import("./pages/pricing")),
  plans: lz(() => import("./pages/plans")),
  org: lz(() => import("./pages/org")),
  modelGrants: lz(() => import("./pages/modelGrants")),
  sitePay: lz(() => import("./pages/sitePay")),
  feedback: lz(() => import("./pages/feedback")),
  autoDreamFindings: lz(() => import("./pages/autoDreamFindings")),
  productFriction: lz(() =>
    import("./pages/audit/ProductFrictionTab").then((m) => ({ default: m.ProductFrictionTab })),
  ),
  inbox: lz(() => import("./pages/inbox")),
  marketplace: lz(() => import("./pages/marketplace")),
  blog: lz(() => import("./pages/blog")),
  tutorials: lz(() => import("./pages/tutorials")),
  literature: lz(() => import("./pages/literature")),
  settings: lz(() => import("./pages/settings")),
  health: lz(() => import("./pages/health")),
  alerts: lz(() => import("./pages/alerts")),
  contentReviews: lz(() => import("./pages/contentReviews")),
  selfheal: lz(() => import("./pages/selfheal")),
  audit: lz(() => import("./pages/audit")),
};

export const adminPages: AdminPage[] = ADMIN_PAGE_METAS.map((meta) => ({
  ...meta,
  Component: ADMIN_PAGE_COMPONENTS[meta.key]!,
}));

/** 个人版自托管专属页：不进默认 29 商业通用页列表，仅在服务端探测确认启用后按需注入。 */
export const SELFHOST_GOVERNANCE_PAGE: AdminPage = {
  ...SELFHOST_GOVERNANCE_META,
  Component: lz(() => import("./pages/governance")),
};

/** 取某 tab 的元数据与组件；非法 key 回落 dashboard（第一页）。 */
export function getAdminPage(tab: string): AdminPage {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab;
  return adminPages.find((p) => p.key === key) ?? adminPages[0]!;
}

/** 按可见性解析当前页；未确认个人版治理启用时，深链 `#tab=governance` 强制回落 dashboard。 */
export function getVisibleAdminPage(tab: string, opts?: AdminVisibilityOptions): AdminPage {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab;
  if (opts?.selfhostGovernance && key === SELFHOST_GOVERNANCE_PAGE.key) {
    return SELFHOST_GOVERNANCE_PAGE;
  }
  return getAdminPage(key);
}

/** 按 ADMIN_GROUP_ORDER 分组后的页面（默认 29 商业通用页）。 */
export const adminGroups: { group: AdminGroup; pages: AdminPage[] }[] = ADMIN_GROUP_ORDER.map(
  (group) => ({ group, pages: adminPages.filter((p) => p.group === group) }),
);

/** 按可见性生成侧栏分组（商业版恒为 29 通用页，零功能存在性泄漏）。 */
export function getVisibleAdminGroups(
  opts?: AdminVisibilityOptions,
): { group: AdminGroup; pages: AdminPage[] }[] {
  if (!opts?.selfhostGovernance) return adminGroups;
  return adminGroups.map((entry) =>
    entry.group === SELFHOST_GOVERNANCE_PAGE.group
      ? { ...entry, pages: [...entry.pages, SELFHOST_GOVERNANCE_PAGE] }
      : entry,
  );
}
