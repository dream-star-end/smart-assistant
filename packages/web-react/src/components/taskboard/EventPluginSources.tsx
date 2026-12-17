import { ArrowRight, ExternalLink, Plug, Settings2, Zap } from "lucide-react";
import { useState } from "react";
import type { RuntimePluginAccount } from "../../lib/connectors";
import type { AuthSession } from "../../lib/types";
import { Button, StatusDot } from "../ui";

import { domainViews, viewSlot } from "../../hooks/domainViews";

const KnowledgePlanetAutomationPanel = viewSlot(async () =>
  (await domainViews().automation()).KnowledgePlanetAutomationPanel,
);

export function EventPluginSources({ auth, loading, eventPluginAccounts, onOpenPlugins }: {
  auth: AuthSession;
  loading: boolean;
  eventPluginAccounts: readonly RuntimePluginAccount[];
  onOpenPlugins?: () => void;
}) {
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  return (
    <section aria-label="外部事件源触发" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-section font-semibold tracking-tight text-fg">
            外部事件源自动触发
          </h2>
          <p className="mt-0.5 text-caption text-muted">
            连接外部应用后，当新动态或新消息到达时，自动按规则响应。
          </p>
        </div>
        {onOpenPlugins && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="events-open-plugins-link"
            onClick={onOpenPlugins}
            className="gap-1.5 text-muted hover:text-fg"
          >
            <Plug size={13} strokeWidth={1.75} aria-hidden="true" />
            管理已连接事件源
          </Button>
        )}
      </div>

      {loading ? (
        <div className="h-28 animate-pulse rounded-xl border border-border bg-surface/80" />
      ) : eventPluginAccounts.length > 0 ? (
        <div className="flex flex-col gap-3" data-testid="event-plugin-sources">
          {eventPluginAccounts.map((account) => {
            const expanded = expandedAccountId === account.id;
            const displayName = account.displayName || account.accountHint || "知识星球";
            return (
              <div
                key={account.id}
                data-event-plugin-card={account.id}
                className="oc-surface-card flex flex-col overflow-hidden rounded-xl"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span
                      aria-hidden="true"
                      className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-9 shrink-0 rounded-lg"
                    >
                      <Zap size={16} strokeWidth={1.8} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-section font-semibold text-fg">
                          知识星球 · {displayName}
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                          <StatusDot tone="success" />
                          <span>已连接</span>
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-caption">
                        <span className="inline-flex items-center rounded-md border border-border/80 bg-bg px-2 py-0.5 font-medium text-fg">
                          当：收到新主题 / 新提问
                        </span>
                        <ArrowRight
                          size={12}
                          className="shrink-0 text-faint"
                          aria-hidden="true"
                        />
                        <span className="inline-flex items-center rounded-md border border-accent/25 bg-accent-soft/75 px-2 py-0.5 font-medium text-accent">
                          执行：按规则筛选并自动回复
                        </span>
                      </div>
                    </div>
                  </div>

                  <Button
                    type="button"
                    size="sm"
                    variant={expanded ? "secondary" : "primary"}
                    aria-expanded={expanded}
                    data-testid={`event-plugin-manage-${account.id}`}
                    onClick={() =>
                      setExpandedAccountId((cur) => (cur === account.id ? null : account.id))
                    }
                    className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
                  >
                    <Settings2 size={13} strokeWidth={1.75} aria-hidden="true" />
                    {expanded ? "收起规则" : "配置触发规则"}
                  </Button>
                </div>

                {expanded && (
                  <div className="border-t border-border/70 bg-bg/50 p-4">
                    <KnowledgePlanetAutomationPanel auth={auth} account={account} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div
          data-testid="event-plugin-empty"
          className="oc-surface-card flex flex-col items-start justify-between gap-4 rounded-xl p-4 sm:flex-row sm:items-center"
        >
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg"
            >
              <Plug size={16} strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <div className="text-section font-semibold text-fg">尚未连接外部事件源</div>
              <p className="mt-1 text-meta leading-relaxed text-muted">
                连接知识星球等支持事件触发的插件后，可实现“新主题发布时”“收到新提问时”由专家自动响应。
              </p>
            </div>
          </div>
          {onOpenPlugins && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="event-connect-plugin-btn"
              onClick={onOpenPlugins}
              className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
            >
              去插件与技能连接事件源
              <ExternalLink size={13} aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
