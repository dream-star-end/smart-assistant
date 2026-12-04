import { ArrowUpRight, Sparkles, Store } from "lucide-react";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { AuthSession } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Sheet } from "../../ui";
import { RemoteMcpSection } from "./RemoteMcpSection";

export interface PluginDeveloperDrawerProps {
  auth: AuthSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onServersChange?: (servers: RemoteMcpServerView[]) => void;
  onConnectorPublished?: () => void;
  onAskInChat?: (text: string) => void;
  onOpenMarketplace?: () => void;
  initialAddOpen?: boolean;
  initialOpenApiOpen?: boolean;
}

export function PluginDeveloperDrawer({
  auth,
  open,
  onOpenChange,
  onServersChange,
  onConnectorPublished,
  onAskInChat,
  onOpenMarketplace,
  initialAddOpen,
  initialOpenApiOpen,
}: PluginDeveloperDrawerProps) {
  const showQuickActions = Boolean(onAskInChat || onOpenMarketplace);
  const bothQuickActions = Boolean(onAskInChat && onOpenMarketplace);

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      srTitle="插件高级与开发者配置"
      closeButton
      className="w-[38rem] max-w-[95vw] bg-bg"
    >
      <div
        data-testid="plugin-developer-drawer"
        className="flex min-h-0 flex-1 flex-col"
      >
        <header className="shrink-0 border-b border-border bg-surface px-5 pb-4 pr-12 pt-5">
          <h2 className="text-title font-semibold tracking-tight text-fg">
            高级与开发者配置
          </h2>
          <p className="mt-1 text-meta leading-relaxed text-muted">
            自定义 Remote MCP 服务、导入 OpenAPI 接口与底层协议调试。普通使用直接返回插件商店即可。
          </p>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {showQuickActions && (
            <div
              className={cn(
                "grid grid-cols-1 gap-2.5",
                bothQuickActions && "sm:grid-cols-2",
              )}
            >
              {onAskInChat && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onAskInChat("帮我搭建一个自定义插件并接入当前工作区");
                  }}
                  className="oc-surface-card oc-surface-card-hover group flex items-start justify-between gap-3 rounded-xl p-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-body font-medium text-fg">
                      <Sparkles
                        size={15}
                        className="shrink-0 text-accent"
                        aria-hidden="true"
                      />
                      <span className="truncate">让助手帮你搭建自定义插件</span>
                    </div>
                    <p className="mt-1 text-caption text-muted">
                      描述接口或场景，由助手协助生成配置
                    </p>
                  </div>
                  <ArrowUpRight
                    size={15}
                    aria-hidden="true"
                    className="mt-0.5 shrink-0 text-faint transition-colors group-hover:text-fg"
                  />
                </button>
              )}

              {onOpenMarketplace && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenMarketplace();
                  }}
                  className="oc-surface-card oc-surface-card-hover group flex items-start justify-between gap-3 rounded-xl p-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-body font-medium text-fg">
                      <Store
                        size={15}
                        className="shrink-0 text-accent"
                        aria-hidden="true"
                      />
                      <span className="truncate">打开能力市场</span>
                    </div>
                    <p className="mt-1 text-caption text-muted">
                      浏览更多官方与团队共享的扩展能力
                    </p>
                  </div>
                  <ArrowUpRight
                    size={15}
                    aria-hidden="true"
                    className="mt-0.5 shrink-0 text-faint transition-colors group-hover:text-fg"
                  />
                </button>
              )}
            </div>
          )}

          <RemoteMcpSection
            auth={auth}
            externalAddOpen={Boolean(open && initialAddOpen)}
            externalOpenApiOpen={Boolean(open && initialOpenApiOpen)}
            onConnectorPublished={onConnectorPublished}
            onServersChange={onServersChange}
          />
        </div>
      </div>
    </Sheet>
  );
}
