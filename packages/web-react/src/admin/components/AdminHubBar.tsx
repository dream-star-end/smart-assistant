import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { ADMIN_TAB_ALIASES, getAdminHubDef, getAdminHubPeerMetas } from "../routesMeta";

/**
 * 聚合子导航条（贴流轻量底线导航，去外层套盒）：
 * 当前页所在聚合组存在 >=2 个可见成员时，在页面内容上方展示同域子功能一键切换，
 * 溢出时提供左右边缘渐隐线索并自动将当前激活项滚动至可见区域。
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
  const activeKey = ADMIN_TAB_ALIASES[currentTab] ?? currentTab;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });

  const updateFade = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>('[aria-current="page"]');
    activeEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    updateFade();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateFade) : null;
    ro?.observe(el);
    window.addEventListener("resize", updateFade);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateFade);
    };
  }, [activeKey, peers.length, updateFade]);

  if (peers.length < 2) return null;
  const hub = getAdminHubDef(peers[0]?.hubId);
  const hubTitle = hub?.title ?? "相关功能";

  return (
    <nav
      aria-label={`${hubTitle}相关功能切换`}
      data-testid="admin-hub-bar"
      className={cn("mb-4 flex min-w-0 items-center gap-3 border-b border-border/75", className)}
    >
      <span className="hidden shrink-0 pb-2 text-caption font-semibold uppercase tracking-wider text-faint sm:inline">
        {hubTitle}
      </span>
      <div className="relative min-w-0 flex-1">
        <div
          ref={scrollerRef}
          onScroll={updateFade}
          className="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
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
                  "oc-btn-tactile relative inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-meta outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring sm:h-8",
                  active
                    ? "bg-accent-soft/60 font-semibold text-fg after:absolute after:inset-x-2 after:-bottom-1.5 after:h-0.5 after:rounded-full after:bg-accent"
                    : "font-medium text-muted hover:bg-hover hover:text-fg",
                )}
              >
                <Icon size={14} strokeWidth={active ? 2.1 : 1.85} className={cn("shrink-0", active && "text-accent")} />
                <span className="whitespace-nowrap">{p.hubLabel ?? p.title}</span>
              </button>
            );
          })}
        </div>
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-bg to-transparent transition-opacity duration-150",
            fade.left ? "opacity-100" : "opacity-0",
          )}
        />
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-bg to-transparent transition-opacity duration-150",
            fade.right ? "opacity-100" : "opacity-0",
          )}
        />
      </div>
    </nav>
  );
}
