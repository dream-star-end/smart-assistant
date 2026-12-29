import {
  Bell,
  Check,
  CheckCheck,
  ChevronLeft,
  Copy,
  MailOpen,
  MessageSquare,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import {
  buildInboxAssistantPrompt,
  fmtInboxAbsTime,
  fmtInboxClockTime,
  fmtInboxRelativeTime,
  stripHtmlComments,
  type InboxGroup,
  type InboxSeverityKind,
} from "../../lib/inboxIntelligence";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Markdown } from "../Markdown";
import { badgeVariants, Button, Modal, Spinner, Textarea } from "../ui";

const SEVERITY_TAG_CLASS: Record<InboxSeverityKind, string> = {
  critical: badgeVariants({ tone: "danger", size: "sm" }),
  warning: "bg-warning-soft text-warning",
  change: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  notice: "bg-info-soft text-info",
  promo: "bg-accent-soft text-accent",
  info: "bg-hover text-muted",
};

const TONE_TEXT_CLASS: Record<string, string> = {
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
  info: "text-info",
  default: "text-fg",
};

function extractAppealStrikeId(body: string): string | null {
  const match = /<!--\s*oc-appeal:(\d+)\s*-->/.exec(body);
  return match?.[1] ?? null;
}

function InboxDetailEmptyState({
  developerMode,
  unreadCount,
}: {
  developerMode: boolean;
  unreadCount: number;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center bg-surface px-8 py-12 text-center">
      <span
        className="oc-icon-badge oc-icon-badge-accent size-12 rounded-2xl"
        aria-hidden
      >
        <Bell size={20} strokeWidth={1.8} />
      </span>
      <p className="mt-4 text-title font-semibold text-fg">
        选择一条消息查看详情
      </p>
      <p className="mt-1.5 max-w-[22rem] text-meta leading-relaxed text-muted">
        {developerMode
          ? "点击左侧列表中的消息即可阅读完整内容、结构化指标与排查建议。"
          : "点击左侧列表中的消息即可阅读完整内容与处理建议。"}
      </p>
      {unreadCount > 0 && (
        <span className="mt-3 inline-flex items-center rounded-full bg-accent-soft px-3 py-1 text-caption font-semibold tabular-nums text-accent">
          当前还有 {unreadCount} 条未读消息
        </span>
      )}
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3 text-caption text-faint">
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">J</kbd>
          <kbd className="oc-kbd">K</kbd>
          <span>切换消息</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">E</kbd>
          <span>已读/未读</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">/</kbd>
          <span>搜索</span>
        </span>
      </div>
    </div>
  );
}

function InboxDetailDiffBlock({
  diffPreview,
}: {
  diffPreview: NonNullable<InboxGroup["parsed"]["diffPreview"]>;
}) {
  let seq = 0;
  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-code">
      {diffPreview.title && (
        <div className="border-b border-border px-3.5 py-1.5 text-caption font-medium text-faint">
          {diffPreview.title}
        </div>
      )}
      <div className="max-w-full space-y-0.5 overflow-x-auto px-3.5 py-2.5 font-mono text-caption leading-relaxed">
        {diffPreview.lines.map((line) => {
          seq += 1;
          return (
            <div
              key={`${line.kind}:${line.text}:${seq}`}
              className={cn(
                "whitespace-pre",
                line.kind === "del"
                  ? "text-danger"
                  : line.kind === "add"
                    ? "text-success"
                    : "text-muted",
              )}
            >
              {line.kind === "del" && !line.text.startsWith("-") ? `- ${line.text}` : null}
              {line.kind === "add" && !line.text.startsWith("+") ? `+ ${line.text}` : null}
              {line.kind === "ctx" ||
              (line.kind === "del" && line.text.startsWith("-")) ||
              (line.kind === "add" && line.text.startsWith("+"))
                ? line.text
                : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function InboxDetailCommandBlocks({
  commandBlocks,
  copiedKey,
  onCopy,
}: {
  commandBlocks: InboxGroup["parsed"]["commandBlocks"];
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-2.5">
      {commandBlocks.map((block, idx) => {
        const key = `cmd-${idx}`;
        const isCopied = copiedKey === key;
        return (
          <div
            key={`${block.label}-${idx}`}
            className="min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-code"
          >
            <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-caption font-semibold text-faint">
                <Terminal size={12} strokeWidth={2} aria-hidden className="shrink-0" />
                <span className="truncate" title={block.label}>{block.label}</span>
              </span>
              <button
                type="button"
                onClick={() => onCopy(key, block.commands.join("\n"))}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-caption font-medium text-muted transition-colors hover:border-border-strong hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {isCopied ? (
                  <>
                    <Check size={11} strokeWidth={2.2} aria-hidden />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy size={11} strokeWidth={1.8} aria-hidden />
                    复制命令
                  </>
                )}
              </button>
            </div>
            <pre className="max-w-full overflow-x-auto px-3.5 py-2.5 font-mono text-caption leading-relaxed text-fg">
              {block.commands.join("\n")}
            </pre>
          </div>
        );
      })}
    </div>
  );
}

function InboxDetailTimeline({
  group,
  activeMessageId,
  developerMode,
  onSelectItem,
}: {
  group: InboxGroup;
  activeMessageId: string;
  developerMode: boolean;
  onSelectItem: (id: string) => void;
}) {
  const { severity } = group;
  return (
    <div className="min-w-0 rounded-xl border border-border bg-bg p-3.5">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-meta font-semibold text-fg">
          {developerMode ? "同类告警记录" : "同类通知记录"} ({group.totalCount})
        </span>
        <span className="text-caption font-medium text-accent">
          按时间倒序
        </span>
      </div>
      <div className="relative space-y-1.5 pl-4 before:pointer-events-none before:absolute before:inset-y-2 before:left-[3px] before:w-[1.5px] before:bg-border-strong">
        {group.timeline.map((entry, idx) => {
          const isLatest = idx === 0;
          const isActive = entry.id === activeMessageId;
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => onSelectItem(entry.id)}
              className={cn(
                "relative flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-meta transition-colors",
                isActive ? "bg-hover text-fg" : "text-muted hover:bg-hover/60",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "absolute top-1/2 -left-[16px] -translate-y-1/2 rounded-full border-2 border-bg",
                  isLatest
                    ? severity === "critical" || severity === "warning"
                      ? "size-2.5 bg-danger"
                      : "size-2.5 bg-accent"
                    : "size-2 bg-faint",
                )}
              />
              <span className="min-w-0 flex-1 truncate" title={entry.label}>
                {entry.label}
                {entry.highlightValue &&
                  !entry.label.includes(entry.highlightValue) && (
                    <strong className="ml-1.5 font-semibold text-fg">
                      {entry.highlightValue}
                    </strong>
                  )}
              </span>
              <span className="shrink-0 text-caption tabular-nums text-faint">
                {fmtInboxClockTime(entry.createdAt)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function InboxDetailDiskMetricCards({
  metric,
  metricPercent,
  totalCount,
}: {
  metric: Extract<NonNullable<InboxGroup["parsed"]["metric"]>, { kind: "disk_usage" }>;
  metricPercent: number;
  totalCount: number;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2">
      <div className="min-w-0 rounded-xl border border-border bg-bg p-3">
        <div className="text-caption text-faint">
          当前{metric.mountPath ? ` (${metric.mountPath})` : ""}
          使用率
        </div>
        <div className="mt-1 flex items-baseline gap-2 tabular-nums">
          <span
            className={cn(
              "text-lg font-bold",
              metricPercent >= (metric.threshold ?? 85) ? "text-danger" : "text-warning",
            )}
          >
            {metricPercent}%
          </span>
          {metric.deltaText && (
            <span className="text-caption font-medium text-faint">{metric.deltaText}</span>
          )}
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-hover">
          <div
            className="h-full rounded-full"
            style={{
              width: `${metricPercent}%`,
              background: "linear-gradient(90deg, var(--warning) 0%, var(--danger) 100%)",
            }}
          />
        </div>
      </div>

      <div className="min-w-0 rounded-xl border border-border bg-bg p-3">
        <div className="text-caption text-faint">告警阈值 / 建议</div>
        <div className="mt-1 flex items-baseline gap-2 tabular-nums">
          <span className="text-lg font-bold text-fg">
            {metric.threshold != null ? `${metric.threshold}%` : "持续监控"}
          </span>
          {totalCount > 1 && (
            <span className="text-caption font-medium text-faint">已触发 {totalCount} 次</span>
          )}
        </div>
        <p className="mt-1.5 break-words text-caption leading-relaxed text-muted">
          {metric.hint ?? "建议排查大文件、日志或镜像缓存占用"}
        </p>
      </div>
    </div>
  );
}

export interface InboxDetailPaneProps {
  group: InboxGroup | null;
  auth: AuthSession | null;
  unreadCount: number;
  canMarkUnread?: boolean;
  onBack?: () => void;
  onMarkGroupRead: (group: InboxGroup) => void;
  onToggleGroupRead: (group: InboxGroup) => void;
  onAskAssistant?: (prompt: string) => void;
}

export function InboxDetailPane({
  group,
  auth,
  unreadCount,
  canMarkUnread = true,
  onBack,
  onMarkGroupRead,
  onToggleGroupRead,
  onAskAssistant,
}: InboxDetailPaneProps) {
  const [developerMode] = useDeveloperMode();
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [appealState, setAppealState] = useState<"idle" | "sending" | "sent">("idle");
  const [appealErr, setAppealErr] = useState<string | null>(null);
  const [appealModalOpen, setAppealModalOpen] = useState(false);
  const [appealText, setAppealText] = useState("");
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  const leadId = group?.lead.id ?? null;

  useEffect(() => {
    setActiveItemId(leadId);
    setCopiedKey(null);
  }, [leadId]);

  const activeMessage =
    group?.items.find((item) => item.id === activeItemId) ?? group?.lead ?? null;
  const activeMessageId = activeMessage?.id ?? null;

  useEffect(() => {
    if (activeMessageId !== undefined) {
      setAppealState("idle");
      setAppealErr(null);
      setAppealModalOpen(false);
      setAppealText("");
    }
    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
  }, [activeMessageId]);

  const copyText = (key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(key);
        window.setTimeout(() => {
          setCopiedKey((cur) => (cur === key ? null : cur));
        }, 1800);
      })
      .catch(() => {});
  };

  if (!group || !activeMessage) {
    return <InboxDetailEmptyState developerMode={developerMode} unreadCount={unreadCount} />;
  }

  const { parsed, severity } = group;
  const isViewingLead = activeMessage.id === group.lead.id;
  const activeBody = isViewingLead
    ? parsed.cleanBodyMd
    : stripHtmlComments(activeMessage.body_md);
  const strikeId = isViewingLead
    ? parsed.appealStrikeId
    : extractAppealStrikeId(activeMessage.body_md);

  const metricPercent =
    parsed.metric?.kind === "disk_usage"
      ? Math.max(0, Math.min(100, Math.round(parsed.metric.percent)))
      : null;

  const canToggleRead = !group.allRead || canMarkUnread;

  const handleAskAssistant = () => {
    const prompt = buildInboxAssistantPrompt(group);
    if (onAskAssistant) {
      onAskAssistant(prompt);
    } else {
      copyText("assistant", prompt);
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-surface">
      {/* 详情顶部栏：移动端返回 + 桌面标签 + 标未读/标已读切换 */}
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2 lg:px-6 lg:py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {onBack && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onBack}
              className="-ml-2 gap-1 px-2 font-semibold text-fg lg:hidden"
            >
              <ChevronLeft size={16} strokeWidth={2.2} aria-hidden />
              站内信
            </Button>
          )}
          <div className="hidden flex-wrap items-center gap-1.5 lg:flex">
            <span
              className={cn(
                "inline-flex h-5 items-center rounded-md px-2 text-caption font-semibold",
                SEVERITY_TAG_CLASS[severity],
              )}
            >
              {severity === "critical"
                ? `${parsed.categoryTag} · 严重故障`
                : parsed.categoryTag}
            </span>
            {parsed.secondaryTag && (
              <span className="inline-flex h-5 items-center rounded-md bg-hover px-2 text-caption font-medium text-muted">
                {parsed.secondaryTag}
              </span>
            )}
            {group.totalCount > 1 && (
              <span className="inline-flex h-5 items-center rounded-md border border-border-strong bg-surface px-2 text-caption font-semibold tabular-nums text-fg">
                已聚合 {group.totalCount} 次
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canToggleRead && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onToggleGroupRead(group)}
              className="gap-1.5 text-accent hover:bg-accent-soft hover:text-accent"
            >
              {group.allRead ? (
                <>
                  <MailOpen size={14} strokeWidth={2} aria-hidden />
                  标为未读
                </>
              ) : (
                <>
                  <Check size={14} strokeWidth={2.2} aria-hidden />
                  标为已读
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* 专注阅读滚动正文 */}
      <div
        ref={scrollBodyRef}
        data-inbox-detail-body="true"
        className="min-h-0 min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 py-4 lg:px-7 lg:py-6"
      >
        {/* 头部信息区 */}
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-1.5 lg:hidden">
            <span
              className={cn(
                "inline-flex h-5 items-center rounded-md px-2 text-caption font-semibold",
                SEVERITY_TAG_CLASS[severity],
              )}
            >
              {severity === "critical"
                ? `${parsed.categoryTag} · 严重故障`
                : parsed.categoryTag}
            </span>
            {parsed.secondaryTag && (
              <span className="inline-flex h-5 items-center rounded-md bg-hover px-2 text-caption font-medium text-muted">
                {parsed.secondaryTag}
              </span>
            )}
            {group.totalCount > 1 && (
              <span className="inline-flex h-5 items-center rounded-md border border-border-strong bg-surface px-2 text-caption font-semibold tabular-nums text-fg">
                已聚合 {group.totalCount} 次
              </span>
            )}
          </div>

          <h2 className="break-words [overflow-wrap:anywhere] text-base font-bold leading-snug tracking-tight text-fg lg:text-lg">
            {activeMessage.title || parsed.displayTitle}
          </h2>

          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta tabular-nums text-faint">
            <span>
              {group.totalCount > 1 && isViewingLead ? "最新触发" : "时间"}：
              {fmtInboxAbsTime(activeMessage.created_at)}
            </span>
            <span>({fmtInboxRelativeTime(activeMessage.created_at)})</span>
            {parsed.sourceLabel && (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 break-all">来源：{parsed.sourceLabel}</span>
              </>
            )}
          </div>
        </div>

        {/* 结构化 1：磁盘指标双卡 */}
        {parsed.metric?.kind === "disk_usage" && metricPercent !== null && (
          <InboxDetailDiskMetricCards
            metric={parsed.metric}
            metricPercent={metricPercent}
            totalCount={group.totalCount}
          />
        )}

        {/* 结构化 2：诊断三栏卡 */}
        {parsed.diagItems.length > 0 && (
          <div className="grid min-w-0 grid-cols-1 divide-y divide-border rounded-xl border border-border bg-bg px-3.5 py-1 sm:grid-cols-3 sm:gap-3 sm:divide-y-0 sm:p-3.5">
            {parsed.diagItems.map((item, idx) => (
              <div key={`${item.label}-${idx}`} className="min-w-0 py-2.5 sm:py-0">
                <div className="text-caption text-faint">{item.label}</div>
                <div
                  className={cn(
                    "mt-0.5 break-all font-mono text-body font-semibold",
                    TONE_TEXT_CLASS[item.tone ?? "default"],
                  )}
                >
                  {item.value}
                </div>
                {item.sub && (
                  <div className="mt-0.5 break-words text-caption text-muted">{item.sub}</div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* 结构化 3：KV 信息表（支持一键复制；移动端值自动换行不撑爆视口） */}
        {parsed.kvEntries.length > 0 && (
          <div
            data-inbox-kv-list="true"
            className="min-w-0 divide-y divide-border overflow-hidden rounded-xl border border-border bg-bg"
          >
            {parsed.kvEntries.map((entry, idx) => {
              const key = `kv-${idx}`;
              const isCopied = copiedKey === key;
              return (
                <div
                  key={`${entry.label}-${idx}`}
                  className="flex min-w-0 flex-col gap-1 px-3.5 py-2.5 text-meta sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:py-2"
                >
                  <span className="shrink-0 text-caption text-faint sm:text-meta">
                    {entry.label}
                  </span>
                  <span className="flex w-full min-w-0 items-start justify-between gap-2 sm:w-auto sm:flex-1 sm:items-center sm:justify-end">
                    <span
                      className={cn(
                        "min-w-0 break-all [overflow-wrap:anywhere] sm:truncate sm:text-right",
                        entry.mono && "font-mono text-caption leading-relaxed",
                        TONE_TEXT_CLASS[entry.tone ?? "default"],
                      )}
                      title={entry.copyValue ?? entry.value}
                    >
                      {entry.value}
                    </span>
                    {entry.copyValue && (
                      <button
                        type="button"
                        onClick={() => copyText(key, entry.copyValue!)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-active hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-1.5"
                      >
                        {isCopied ? (
                          <>
                            <Check size={11} strokeWidth={2.2} aria-hidden />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy size={11} strokeWidth={1.8} aria-hidden />
                            复制
                          </>
                        )}
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* 结构化 4：配置变更 Diff 预览块 */}
        {parsed.diffPreview && parsed.diffPreview.lines.length > 0 && (
          <InboxDetailDiffBlock diffPreview={parsed.diffPreview} />
        )}

        {/* 结构化 5：推荐排查命令卡 */}
        {parsed.commandBlocks.length > 0 && (
          <InboxDetailCommandBlocks
            commandBlocks={parsed.commandBlocks}
            copiedKey={copiedKey}
            onCopy={copyText}
          />
        )}

        {/* 同类告警时间线（可点选切换查看某一条原始正文） */}
        {group.totalCount > 1 && group.timeline.length > 1 && (
          <InboxDetailTimeline
            group={group}
            activeMessageId={activeMessage.id}
            developerMode={developerMode}
            onSelectItem={setActiveItemId}
          />
        )}

        {/* 完整 Markdown 渲染区（始终渲染以保证富文本/图片/图表与申诉流程完整可用） */}
        <div
          className={cn(
            "min-w-0 max-w-full overflow-hidden [overflow-wrap:anywhere] text-body leading-relaxed text-fg",
            parsed.hasStructuredView &&
              "rounded-xl border border-border bg-surface p-4",
          )}
        >
          {parsed.hasStructuredView && (
            <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-border pb-2 text-caption font-medium text-faint">
              <span>{developerMode ? "原始报文" : "完整通知内容"}</span>
              {!isViewingLead && (
                <span className="tabular-nums">
                  {fmtInboxAbsTime(activeMessage.created_at)}
                </span>
              )}
            </div>
          )}

          <Markdown signMedia readOnly>
            {activeBody}
          </Markdown>

          {strikeId && auth ? (
            <div className="mt-3">
              {appealState === "sent" ? (
                <p className="text-caption text-muted">申诉已提交，等待审核。</p>
              ) : (
                <Button
                  disabled={appealState === "sending"}
                  onClick={() => {
                    setAppealErr(null);
                    setAppealModalOpen(true);
                  }}
                >
                  申诉
                </Button>
              )}
              {appealErr && !appealModalOpen ? (
                <p className="mt-2 text-caption text-danger">{appealErr}</p>
              ) : null}

              <Modal
                open={appealModalOpen}
                onOpenChange={(open) => {
                  if (appealState === "sending") return;
                  setAppealModalOpen(open);
                }}
                size="sm"
                mobile="center"
                title="提交内容申诉"
                description="请说明你认为该内容未违规的具体原因，我们会尽快复核处理。"
                footer={
                  <>
                    <Button
                      variant="ghost"
                      disabled={appealState === "sending"}
                      onClick={() => setAppealModalOpen(false)}
                    >
                      取消
                    </Button>
                    <Button
                      variant="primary"
                      disabled={appealState === "sending" || !appealText.trim()}
                      onClick={() => {
                        const statement = appealText.trim();
                        if (!statement) return;
                        setAppealState("sending");
                        setAppealErr(null);
                        void api
                          .appealContentStrike(auth, strikeId, statement)
                          .then(() => {
                            setAppealState("sent");
                            setAppealModalOpen(false);
                            setAppealText("");
                          })
                          .catch((err: unknown) => {
                            setAppealState("idle");
                            setAppealErr(apiErrorMessage(err, "提交申诉失败，请重试"));
                          });
                      }}
                    >
                      {appealState === "sending" ? (
                        <>
                          <Spinner size={14} />
                          提交中…
                        </>
                      ) : (
                        "提交申诉"
                      )}
                    </Button>
                  </>
                }
              >
                <div className="flex flex-col gap-2">
                  <label htmlFor="inbox-appeal-statement" className="text-meta font-medium text-fg">
                    申诉说明
                  </label>
                  <Textarea
                    id="inbox-appeal-statement"
                    rows={4}
                    maxLength={500}
                    value={appealText}
                    onChange={(e) => setAppealText(e.target.value)}
                    placeholder="请填写申诉说明（例如使用背景、具体上下文等）"
                    disabled={appealState === "sending"}
                  />
                  <div className="flex items-center justify-between gap-2 text-caption text-faint">
                    <span>支持多行说明，提交后可在站内信查看复核结果。</span>
                    <span className="shrink-0 tabular-nums">{appealText.trim().length}/500</span>
                  </div>
                  {appealErr ? (
                    <p role="alert" className="text-caption text-danger">
                      {appealErr}
                    </p>
                  ) : null}
                </div>
              </Modal>
            </div>
          ) : null}
        </div>
      </div>

      {/* 底部动作条 */}
      <div
        data-inbox-detail-footer="true"
        className="flex min-w-0 shrink-0 flex-col gap-2 border-t border-border bg-bg/70 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between lg:px-6"
      >
        {group.unreadCount > 0 ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onMarkGroupRead(group)}
            className="w-full gap-1.5 sm:w-auto"
          >
            <CheckCheck size={14} strokeWidth={2} aria-hidden />
            {group.totalCount > 1 ? "整组标已读" : "标为已读"}
          </Button>
        ) : (
          <span className="hidden text-caption text-faint sm:inline">
            点开即已自动标为已读
          </span>
        )}

        <div className="flex w-full min-w-0 items-center gap-2 sm:ml-auto sm:w-auto">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => copyText("body", activeBody)}
            className="shrink-0 gap-1.5"
          >
            {copiedKey === "body" ? (
              <>
                <Check size={14} strokeWidth={2.2} aria-hidden />
                已复制
              </>
            ) : (
              <>
                <Copy size={14} strokeWidth={1.8} aria-hidden />
                复制原文
              </>
            )}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleAskAssistant}
            className="min-w-0 flex-1 gap-1.5 sm:flex-none"
          >
            <MessageSquare size={14} strokeWidth={2} aria-hidden />
            <span className="truncate">
              {copiedKey === "assistant" ? "已复制排查提示" : "带入对话让助手排查"}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
