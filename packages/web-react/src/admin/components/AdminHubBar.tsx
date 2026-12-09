import { cn } from "../../lib/utils";
import { ADMIN_TAB_ALIASES, getAdminHubDef, getAdminHubPeerMetas } from "../routesMeta";

/**
 * 聚合子导航条（Clarvy Atelier 胶囊分段切换）：
 * 当前页所在聚合组存在 >=2 个可见成员时，在页面内容上方展示同域子功能一键切换，
 * 简洁侧栏下也能 1 步直达积分流水、用户容器、特殊模型白名单等低频页。
 * 纯元数据驱动（routesMeta），零页面组件依赖。
 */
export function AdminHubBar({
  currentTab,
  onNavigate,
  selfhostGovernance = false,
  className,
}: {
  currentTab: string;
  onNavigate: (tab: string) => void;
  selfhostGovernance?: boolean;
  className?: string;
}) {
  const peers = getAdminHubPeerMetas(currentTab, { selfhostGovernance });
  if (peers.length < 2) return null;
  const hub = getAdminHubDef(peers[0]?.hubId);
  const hubTitle = hub?.title ?? "相关功能";
  const activeKey = ADMIN_TAB_ALIASES[currentTab] ?? currentTab;

  return (
    <nav
      aria-label={`${hubTitle}相关功能切换`}
      data-testid="admin-hub-bar"
      className={cn("mb-5 flex min-w-0 items-center gap-2.5", className)}
    >
      <span className="hidden shrink-0 text-caption font-semibold uppercase tracking-wider text-faint sm:inline">
        {hubTitle}
      </span>
      <div className="oc-surface-card -mx-1 flex min-w-0 max-w-full items-center gap-1 overflow-x-auto rounded-xl p-1 [scrollbar-width:none]">
        {peers.map((p) => {
          const Icon = p.icon;
          const active = p.key === activeKey;
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => {
                if (!active) onNavigate(p.key);
              }}
              aria-current={active ? "page" : undefined}
              title={p.desc}
              className={cn(
                "oc-btn-tactile inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg px-3 text-meta outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring sm:h-8",
                active
                  ? "bg-sidebar-active font-semibold text-fg shadow-sidebar-active"
                  : "font-medium text-muted hover:bg-hover hover:text-fg",
              )}
            >
              <Icon size={14} strokeWidth={active ? 2.1 : 1.85} className={cn("shrink-0", active && "text-accent")} />
              <span className="whitespace-nowrap">{p.hubLabel ?? p.title}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
