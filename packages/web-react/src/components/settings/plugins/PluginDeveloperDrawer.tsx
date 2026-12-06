import { ArrowUpRight, Sparkles } from "lucide-react";
import { CHAT_CREATE_TEMPLATES } from "../../../lib/chatCreateTemplates";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { AuthSession } from "../../../lib/types";
import { Sheet } from "../../ui";
import { RemoteMcpSection } from "./RemoteMcpSection";

export interface PluginDeveloperDrawerProps {
  auth: AuthSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  servers?: RemoteMcpServerView[];
  onServersChange?: (servers: RemoteMcpServerView[]) => void;
  onConnectorPublished?: () => void;
  onAskInChat?: (text: string) => void;
  initialAddOpen?: boolean;
  initialOpenApiOpen?: boolean;
  initialEditingServerId?: string | null;
  onEditingServerConsumed?: () => void;
}

export function PluginDeveloperDrawer({
  auth,
  open,
  onOpenChange,
  servers,
  onServersChange,
  onConnectorPublished,
  onAskInChat,
  initialAddOpen,
  initialOpenApiOpen,
  initialEditingServerId,
  onEditingServerConsumed,
}: PluginDeveloperDrawerProps) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      srTitle="插件开发者配置"
      closeButton
      className="w-[38rem] max-w-[95vw] bg-bg"
    >
      <div
        data-testid="plugin-developer-drawer"
        className="flex min-h-0 flex-1 flex-col"
      >
        <header className="shrink-0 border-b border-border bg-surface px-5 pb-4 pr-12 pt-5">
          <h2 className="text-title font-semibold tracking-tight text-fg">
            开发者配置
          </h2>
          <p className="mt-1 text-meta leading-relaxed text-muted">
            接入自定义 Remote MCP 服务或导入 OpenAPI 3.x 接口。
          </p>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {onAskInChat && (
            <div className="grid grid-cols-1 gap-2.5">
              <button
                type="button"
                data-testid="developer-drawer-chat-create"
                onClick={() => {
                  onOpenChange(false);
                  onAskInChat(CHAT_CREATE_TEMPLATES.connector);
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
                    <span className="truncate">对话创建自定义插件</span>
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
            </div>
          )}

          <RemoteMcpSection
            auth={auth}
            servers={servers}
            externalAddOpen={Boolean(open && initialAddOpen)}
            externalOpenApiOpen={Boolean(open && initialOpenApiOpen)}
            externalEditingServerId={open ? initialEditingServerId : null}
            onExternalEditingServerConsumed={onEditingServerConsumed}
            onConnectorPublished={onConnectorPublished}
            onServersChange={onServersChange}
          />
        </div>
      </div>
    </Sheet>
  );
}
