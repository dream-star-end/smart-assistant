import { Sparkles } from "lucide-react";
import { buildPluginAiPrompt } from "../../../lib/chatCreateTemplates";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { AuthSession, MarketplaceMyPublish } from "../../../lib/types";
import { domainViews, viewSlot } from "../../../hooks/domainViews";
import type { ScopedPublishesState } from "../../../hooks/useScopedPublishes";
import { Button, Sheet } from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";
import { RemoteMcpSection } from "./RemoteMcpSection";

const MyPublishesSection = viewSlot(async () => (await domainViews().publish()).MyPublishesSection);

export interface PluginDeveloperDrawerProps {
  auth: AuthSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  servers?: RemoteMcpServerView[];
  onServersChange?: (servers: RemoteMcpServerView[]) => void;
  onConnectorPublished?: () => void;
  onAskInChat?: (text: string) => void;
  onOpenAiPublish?: () => void;
  onOpenPublish?: () => void;
  onEditAndResubmit?: (row: MarketplaceMyPublish) => void;
  publishes?: ScopedPublishesState;
  initialAddOpen?: boolean;
  initialOpenApiOpen?: boolean;
  onOpenApiOpenChange?: (open: boolean) => void;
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
  onOpenAiPublish,
  onOpenPublish,
  onEditAndResubmit,
  publishes,
  initialAddOpen,
  initialOpenApiOpen,
  onOpenApiOpenChange,
  initialEditingServerId,
  onEditingServerConsumed,
}: PluginDeveloperDrawerProps) {
  const showEmptyPublishCard = Boolean(
    publishes && !publishes.loading && !publishes.error && publishes.items.length === 0,
  );

  const handleTriggerAiPublish = () => {
    onOpenChange(false);
    if (onOpenAiPublish) {
      onOpenAiPublish();
    } else if (onAskInChat) {
      onAskInChat(buildPluginAiPrompt("publish"));
    } else if (onOpenPublish) {
      onOpenPublish();
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      srTitle="插件高级管理"
      closeButton
      className="w-[36rem] max-w-[95vw] bg-bg"
    >
      <div
        data-testid="plugin-developer-drawer"
        className="flex min-h-0 flex-1 flex-col"
      >
        <header className="shrink-0 border-b border-border bg-surface px-5 pb-4 pr-12 pt-5">
          <h2 className="text-title font-semibold tracking-tight text-fg">
            高级管理
          </h2>
          <p className="mt-1 text-meta leading-relaxed text-muted">
            管理已接入的自定义 MCP、导入 OpenAPI 接口，或查看你的社区发布记录。
          </p>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <RemoteMcpSection
            auth={auth}
            servers={servers}
            externalAddOpen={Boolean(open && initialAddOpen)}
            externalOpenApiOpen={Boolean(open && initialOpenApiOpen)}
            onExternalOpenApiOpenChange={onOpenApiOpenChange}
            externalEditingServerId={open ? initialEditingServerId : null}
            onExternalEditingServerConsumed={onEditingServerConsumed}
            onConnectorPublished={onConnectorPublished}
            onServersChange={onServersChange}
          />

          {publishes && showEmptyPublishCard ? (
            <section
              data-testid="my-publishes-section-connector"
              aria-label="我的社区插件发布"
              className="rounded-2xl border border-border bg-surface p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-body font-semibold text-fg">我的社区发布</h3>
                {onOpenPublish && (
                  <button
                    type="button"
                    data-testid="drawer-manual-publish-btn"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenPublish();
                    }}
                    className="rounded-md px-1.5 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    手动发布
                  </button>
                )}
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border/80 bg-bg/40 px-3.5 py-3 text-meta text-muted">
                <span>还没有社区发布记录，说一句话即可让 AI 帮你生成并提交审核。</span>
                {(onOpenAiPublish || onAskInChat || onOpenPublish) && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="drawer-ai-publish-btn"
                    onClick={handleTriggerAiPublish}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    <span>让 AI 帮我发布</span>
                  </Button>
                )}
              </div>
            </section>
          ) : publishes ? (
            <MyPublishesSection
              kind="connector"
              variant="compact"
              items={publishes.items}
              loading={publishes.loading}
              error={publishes.error}
              busyVersionId={publishes.busyVersionId}
              busySlug={publishes.busySlug}
              onRefresh={() => void publishes.refresh()}
              onPublishNew={
                onOpenPublish
                  ? () => {
                      onOpenChange(false);
                      onOpenPublish();
                    }
                  : undefined
              }
              onEditAndResubmit={
                onEditAndResubmit
                  ? (row) => {
                      onOpenChange(false);
                      onEditAndResubmit(row);
                    }
                  : undefined
              }
              onWithdraw={(row) => void publishes.withdraw(row)}
              onUnlist={(row) => void publishes.unlist(row)}
              renderItemIcon={(row, size) => (
                <PluginBrandIcon slug={row.slug} name={row.name} size={size} />
              )}
            />
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}
