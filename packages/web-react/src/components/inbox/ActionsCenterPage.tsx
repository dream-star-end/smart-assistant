/**
 * 用户侧独立行动中心页面（`/actions` · OCP-06 Wave 2 Track 4）。
 *
 * 直连 Wave 1 单源 `usePendingDecisionsHub`，仅消费 4 类闭集人工决策源
 * （`turn_permission` / `connector_write` / `taskboard` / `browser_handoff`），
 * 严禁混入 `SystemActionBlock` / `system_proposal`；100% 消费 Clarvy Atelier 设计原语。
 */
import { PENDING_DECISION_SOURCES, isInteractiveOnlyPendingDecision } from "@openclaude/client-core/pendingDecisions/index";
import type { PendingDecisionAction, PendingDecisionItem, PendingDecisionRiskLevel, PendingDecisionSource } from "@openclaude/protocol/browser";
import { type BrowserHandoffResumeWhen, normalizeBrowserHandoffResumeWhen } from "@openclaude/protocol/liveBrowser";
import { ArrowUpRight, Check, CheckCircle2, Globe, ListChecks, Plug, RefreshCw, ShieldCheck, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePendingDecisionsHub } from "../../hooks/usePendingDecisionsHub";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import { apiErrorMessage } from "../../lib/api";
import type { AuthSession } from "../../lib/types";
import { Alert, Badge, Button, Card, Chip, EmptyState, ListSkeleton, TimeAgo, WorkspacePageShell, useToast } from "../ui";

export interface ActionsBrowserHandoffTarget {
  url?: string;
  sessionId?: string | null;
  handoffId?: string;
  continuePrompt?: string;
  resumeWhen?: BrowserHandoffResumeWhen;
}

export interface ActionsCenterPageProps {
  auth?: AuthSession | null;
  wsConnected?: boolean;
  pollIntervalMs?: number | null;
  onBackToChat: () => void;
  onSelectSession?: (sessionId: string) => void;
  onOpenBoard?: (ticketRef?: string) => void;
  onOpenLiveBrowser?: (opts?: ActionsBrowserHandoffTarget) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onRequireLogin?: () => void;
}

const SOURCE_LABELS: Readonly<Record<PendingDecisionSource, string>> = {
  turn_permission: "权限审批",
  connector_write: "连接器写操作",
  taskboard: "任务待拍板",
  browser_handoff: "浏览器接管",
};

const RISK_META: Readonly<Record<PendingDecisionRiskLevel, { label: string; tone: "neutral" | "info" | "warning" | "danger" }>> = {
  low: { label: "低风险", tone: "neutral" },
  medium: { label: "中风险", tone: "info" },
  high: { label: "高风险", tone: "warning" },
  critical: { label: "极高风险", tone: "danger" },
};

function renderSourceIcon(source: PendingDecisionSource) {
  if (source === "turn_permission") return <Terminal size={13} strokeWidth={1.85} aria-hidden />;
  if (source === "connector_write") return <Plug size={13} strokeWidth={1.85} aria-hidden />;
  if (source === "taskboard") return <ListChecks size={13} strokeWidth={1.85} aria-hidden />;
  return <Globe size={13} strokeWidth={1.85} aria-hidden />;
}

function resolveTaskboardTicketRef(item: PendingDecisionItem): string | null {
  if (item.source !== "taskboard") return null;
  const ident = typeof item.metadata?.identifier === "string" ? item.metadata.identifier.trim() : "";
  if (ident) return ident;
  const ticketId = typeof item.metadata?.ticketId === "string" ? item.metadata.ticketId.trim() : "";
  return ticketId || item.sourceId.replace(/@v\d+$/, "").trim() || null;
}

export function ActionsCenterPage({
  auth: authProp, wsConnected, pollIntervalMs, onBackToChat, onSelectSession, onOpenBoard,
  onOpenLiveBrowser, onOpenMobileNav, sidebarCollapsed, onExpandSidebar, sessionUnreadCount, onRequireLogin,
}: ActionsCenterPageProps) {
  const ctxAuth = useOptionalAuth();
  const auth = authProp !== undefined ? authProp : ctxAuth;
  const toast = useToast();
  const hub = usePendingDecisionsHub({ auth, enabled: Boolean(auth), pollIntervalMs, wsConnected });
  const { snapshot, items } = hub;

  const [sourceFilter, setSourceFilter] = useState<PendingDecisionSource | "all">("all");
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const filteredItems = useMemo(
    () => (sourceFilter === "all" ? items : items.filter((item) => item.source === sourceFilter)),
    [items, sourceFilter],
  );

  const handleRefresh = useCallback(() => {
    setConflictNotice(null);
    void hub.refresh({ silent: false, force: true });
  }, [hub]);

  const handleResolve = useCallback(async (item: PendingDecisionItem, decision: PendingDecisionAction) => {
    if (!auth) return;
    setConflictNotice(null);
    const outcome = await hub.resolve(item.id, decision, {
      idempotencyKey: `web-actions-${item.id}-${decision}`,
      originChannel: "web",
      refreshOnError: false,
    });
    if (!mountedRef.current || outcome.staleAuth) return;
    if (outcome.ok && outcome.response) {
      const verb = decision === "approve" ? "已批准" : "已拒绝";
      toast(outcome.response.idempotentReplay ? `${verb}（此前已同步处理）` : `${verb}：${item.title}`, "success");
      return;
    }
    if (outcome.conflict) {
      const msg = "该项决策已被其他终端处理或状态已变化，已自动刷新最新列表。";
      setConflictNotice(msg);
      toast(msg, "info");
      return;
    }
    if (!outcome.inFlight) toast(apiErrorMessage(outcome.error, "提交决策失败，请稍后重试"), "error");
  }, [auth, hub, toast]);

  const handleGotoOrigin = useCallback((item: PendingDecisionItem) => {
    if (item.source === "browser_handoff") {
      const url = typeof item.metadata?.url === "string" ? item.metadata.url : undefined;
      const handoffId = item.sourceId?.trim() || undefined;
      const rawPrompt = typeof item.metadata?.continuePrompt === "string"
        ? item.metadata.continuePrompt
        : typeof item.metadata?.continue_prompt === "string" ? item.metadata.continue_prompt : undefined;
      const continuePrompt = rawPrompt?.trim() || undefined;
      const resumeWhen = normalizeBrowserHandoffResumeWhen(item.metadata?.resumeWhen ?? item.metadata?.resume_when);
      if (item.sessionId && onSelectSession) onSelectSession(item.sessionId);
      onOpenLiveBrowser?.({
        url, sessionId: item.sessionId,
        ...(handoffId ? { handoffId } : {}),
        ...(continuePrompt ? { continuePrompt } : {}),
        ...(resumeWhen ? { resumeWhen } : {}),
      });
      return;
    }
    if (item.source === "taskboard" && onOpenBoard) {
      onOpenBoard(resolveTaskboardTicketRef(item) ?? undefined);
      return;
    }
    if (item.sessionId && onSelectSession) onSelectSession(item.sessionId);
  }, [onOpenBoard, onOpenLiveBrowser, onSelectSession]);

  const shellProps = {
    "data-testid": "actions-center-page",
    title: "行动中心",
    maxWidth: "reading" as const,
    onBackToChat, onOpenMobileNav, sidebarCollapsed, onExpandSidebar, sessionUnreadCount,
  };

  if (!auth) {
    return (
      <WorkspacePageShell {...shellProps}>
        <Card className="mx-auto mt-4 w-full max-w-md">
          <EmptyState
            icon={ShieldCheck}
            title="登录后查看待拍板行动"
            hint="权限审批、连接器写操作、任务待拍板与浏览器接管都需登录后统一处理。"
            action={onRequireLogin ? <Button variant="primary" size="sm" onClick={onRequireLogin}>去登录</Button> : undefined}
          />
        </Card>
      </WorkspacePageShell>
    );
  }

  const totalCount = snapshot.counts.total;
  const isInitialLoading = snapshot.loading && !snapshot.hasLoaded;
  const anyResolving = Boolean(snapshot.activeResolve);

  return (
    <WorkspacePageShell
      {...shellProps}
      count={totalCount > 0 ? <Badge tone="warning" size="sm" data-testid="actions-total-count">{totalCount}</Badge> : undefined}
      headerRight={
        <Button type="button" size="sm" variant="secondary" loading={snapshot.refreshing} onClick={handleRefresh} data-testid="actions-refresh">
          {!snapshot.refreshing && <RefreshCw size={13} strokeWidth={1.85} aria-hidden />}
          刷新
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-meta text-muted">
          汇总需要你人工确认的工具权限、连接器写操作、任务待拍板与浏览器接管，审批状态与聊天工作台实时同步。
        </p>
        <div role="group" aria-label="按来源筛选待拍板" className="flex flex-wrap items-center gap-2" data-testid="actions-source-filters">
          <Chip selected={sourceFilter === "all"} onClick={() => setSourceFilter("all")} data-testid="actions-filter-all">
            <span>全部</span>
            <span className="font-mono tabular-nums">{totalCount}</span>
          </Chip>
          {PENDING_DECISION_SOURCES.map((source) => (
            <Chip
              key={source}
              selected={sourceFilter === source}
              onClick={() => setSourceFilter(sourceFilter === source ? "all" : source)}
              data-testid={`actions-filter-${source}`}
            >
              {renderSourceIcon(source)}
              <span>{SOURCE_LABELS[source]}</span>
              <span className="font-mono tabular-nums">{snapshot.counts.bySource[source] ?? 0}</span>
            </Chip>
          ))}
        </div>
      </div>

      {snapshot.lastError && (
        <Alert
          tone="danger" density="compact" title="加载待拍板列表失败" data-testid="actions-error-alert"
          action={<Button type="button" size="sm" variant="secondary" onClick={handleRefresh}>重试</Button>}
        >
          {snapshot.lastError.message}
        </Alert>
      )}
      {conflictNotice && (
        <Alert tone="warning" density="compact" onDismiss={() => setConflictNotice(null)} data-testid="actions-conflict-alert">
          {conflictNotice}
        </Alert>
      )}
      {snapshot.warnings.length > 0 && (
        <Alert tone="warning" density="compact" data-testid="actions-warnings-alert">
          部分决策源暂未同步：{snapshot.warnings.map((w) => SOURCE_LABELS[w.source]).join("、")}
        </Alert>
      )}
      {snapshot.activeResolve && (
        <Alert tone="info" density="compact" data-testid="actions-submitting-alert">
          正在提交{snapshot.activeResolve.action === "approve" ? "批准" : "拒绝"}决策，请稍候…
        </Alert>
      )}

      {isInitialLoading ? (
        <Card padding="md" data-testid="actions-loading"><ListSkeleton rows={3} /></Card>
      ) : filteredItems.length === 0 && !anyResolving ? (
        <Card data-testid="actions-empty-state">
          <EmptyState
            icon={CheckCircle2}
            title={totalCount === 0 ? "暂无待你拍板的事项" : `当前暂无「${sourceFilter === "all" ? "全部" : SOURCE_LABELS[sourceFilter]}」事项`}
            hint={totalCount === 0 ? "当助手请求工具权限、连接器外部写入、任务验收或浏览器接管时，会第一时间出现在这里。" : "可切换到「全部」查看其他来源的待拍板事项。"}
            action={
              totalCount === 0
                ? <Button type="button" variant="secondary" size="sm" onClick={onBackToChat}>返回对话</Button>
                : <Button type="button" variant="secondary" size="sm" onClick={() => setSourceFilter("all")}>查看全部（{totalCount}）</Button>
            }
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-3" data-testid="actions-list">
          {filteredItems.map((item) => {
            const interactiveOnly = isInteractiveOnlyPendingDecision(item);
            const resolvingEntry = snapshot.resolvingById[item.id];
            const busy = Boolean(resolvingEntry);
            const approving = resolvingEntry?.action === "approve";
            const denying = resolvingEntry?.action === "deny";
            const canDeny = item.allowedActions.includes("deny");
            const risk = RISK_META[item.riskLevel];
            const canGoto =
              (item.source === "browser_handoff" && Boolean(onOpenLiveBrowser || (item.sessionId && onSelectSession))) ||
              (item.source === "taskboard" && Boolean(onOpenBoard)) ||
              Boolean(item.sessionId && onSelectSession);

            return (
              <Card
                key={item.id} role="article" padding="md" data-testid="actions-item"
                data-decision-id={item.id} data-decision-source={item.source} data-risk={item.riskLevel}
                className="flex flex-col gap-3 transition-colors"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="neutral" size="sm">{renderSourceIcon(item.source)}{SOURCE_LABELS[item.source]}</Badge>
                  <Badge tone={risk.tone} size="sm" data-testid="actions-item-risk">{risk.label}</Badge>
                  {item.createdAt && <TimeAgo value={item.createdAt} tooltip={false} className="ml-auto text-caption text-faint" />}
                </div>
                <div className="min-w-0 space-y-1">
                  <h2 className="text-body font-semibold text-fg">{item.title}</h2>
                  {item.summary && <p className="text-meta leading-relaxed text-muted">{item.summary}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {interactiveOnly ? (
                    canGoto ? (
                      <Button type="button" size="sm" variant="accent" data-testid="actions-item-goto" onClick={() => handleGotoOrigin(item)}>
                        <ArrowUpRight size={14} strokeWidth={1.85} aria-hidden />
                        前往原会话处理
                      </Button>
                    ) : (
                      <span className="text-caption text-faint">请前往对应会话或终端处理</span>
                    )
                  ) : (
                    <>
                      <Button
                        type="button" size="sm" variant="accent" loading={approving} disabled={busy || anyResolving}
                        data-testid="actions-item-approve" onClick={() => void handleResolve(item, "approve")}
                      >
                        {!approving && <Check size={14} strokeWidth={2} aria-hidden />}
                        批准
                      </Button>
                      {canDeny && (
                        <Button
                          type="button" size="sm" variant="secondary" loading={denying} disabled={busy || anyResolving}
                          data-testid="actions-item-deny" onClick={() => void handleResolve(item, "deny")}
                        >
                          {!denying && <X size={14} strokeWidth={2} aria-hidden />}
                          拒绝
                        </Button>
                      )}
                      {canGoto && (
                        <Button
                          type="button" size="sm" variant="ghost" data-testid="actions-item-open-source"
                          onClick={() => handleGotoOrigin(item)} className="ml-auto text-muted hover:text-fg"
                        >
                          <ArrowUpRight size={14} strokeWidth={1.85} aria-hidden />
                          {item.source === "taskboard" ? "查看任务单" : "查看原会话"}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </WorkspacePageShell>
  );
}

export default ActionsCenterPage;
