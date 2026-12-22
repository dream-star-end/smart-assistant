import { RefreshCw } from "lucide-react";
import { useSyncExternalStore } from "react";
import { appUpdate } from "../lib/appUpdate";
import { isRunningInDesktopApp } from "../lib/desktopClientEnv";
import { Button } from "./ui";

/**
 * 版本更新横幅(版本握手的**非自动**出口)。只在 reload governor 判定"不能/不宜
 * 自动软刷"时出现:该目标已自动刷过一次仍不匹配(G1)、storage 不可用(G3)、
 * 或更新挂起超时(用户一直在忙,G4)。「立即刷新」走 governor.reloadNow()(保留
 * G1/G2 记账);「稍后」按目标记忆,不再打扰(收起后只剩顶栏的 UpdatePill)。自动软刷成功的
 * 用户永远看不到它。桌面客户端内交由原生更新流处理，不渲染网页刷新横幅。
 */
export function UpdateBanner() {
  const visible = useSyncExternalStore(appUpdate.subscribe, appUpdate.getBannerVisible);
  if (!visible || isRunningInDesktopApp()) return null;
  return (
    <div className="mx-auto mb-2 max-w-3xl px-4">
      <div
        role="status"
        aria-live="polite"
        data-testid="update-banner"
        className="oc-status-banner oc-status-banner-info flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl px-3.5 py-2.5 animate-in sm:flex-nowrap"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="oc-icon-badge oc-icon-badge-info size-7 rounded-full"
          >
            <RefreshCw size={13.5} strokeWidth={1.9} />
          </span>
          <span className="min-w-0 text-body font-medium leading-snug text-fg">
            新版本已就绪，刷新页面即可更新。
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 max-sm:ml-auto">
          <Button
            size="sm"
            shape="pill"
            variant="ghost"
            className="px-3 text-meta text-muted hover:text-fg"
            onClick={() => appUpdate.dismissBanner()}
          >
            稍后
          </Button>
          <Button
            size="sm"
            shape="pill"
            variant="accent"
            className="gap-1.5 px-3.5 text-meta font-medium"
            onClick={() => appUpdate.reloadNow()}
          >
            <RefreshCw size={12.5} strokeWidth={2} aria-hidden="true" />
            立即刷新
          </Button>
        </div>
      </div>
    </div>
  );
}
