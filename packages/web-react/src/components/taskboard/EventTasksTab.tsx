import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  Code2,
  Copy,
  ExternalLink,
  History,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { useDeveloperMode } from "../../lib/developerMode";
import { userFacingError } from "../../lib/userErrorView";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  StatusDot,
  Switch,
  Textarea,
  TimeAgo,
} from "../ui";
import { WebhookFormModal, webhookDeliverLabel, webhookNeedsSignature } from "./WebhookFormModal";
import { humanizeTicketStatus } from "./fourColumnModel";

import { EventPluginSources } from "./EventPluginSources";
import { WebhookTemplateStrip } from "./WebhookTemplates";
import {
  type EventTasksTabProps, fullWebhookUrl, shortWebhookName, buildWebhookCurl,
  formatWebhookDuration, buildSamplePayload, useEventTasks,
} from "./useEventTasks";
export { fullWebhookUrl, type EventTasksTabProps } from "./useEventTasks";

function webhookFailure(error?: string, fallback = "上次执行失败"): string {
  if (error === "missing signature") return "未收到签名，请检查发送方的签名设置";
  if (error === "invalid signature") return "签名验证失败，请检查发送方的签名设置";
  return userFacingError(error, fallback);
}

type EventTasksState = ReturnType<typeof useEventTasks>;
type WebhookRecord = EventTasksState["webhookList"][number];

function EventChatOrchestratorCard({
  onSelect,
}: {
  onSelect: EventTasksState["handleTemplateSelect"];
}) {
  return (
    <section
      aria-label="对话编排触发器"
      data-testid="event-chat-orchestrator-card"
      className="oc-surface-card flex flex-col items-start justify-between gap-3 rounded-xl p-4 sm:flex-row sm:items-center"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span
          aria-hidden="true"
          className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-9 shrink-0 rounded-lg"
        >
          <MessageSquarePlus size={16} strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <h2 className="text-section font-semibold tracking-tight text-fg">对话编排触发器</h2>
          <p className="mt-0.5 text-meta leading-relaxed text-muted">
            不用研究接口或代码，直接用日常语言告诉助手「收到什么事件、怎么处理、通知到哪里」，一步帮你配好。
          </p>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="primary"
        data-testid="event-chat-orchestrator-btn"
        onClick={() =>
          onSelect({
            id: "natural-event",
            title: "对话编排触发器",
            sourceTag: "自然语言配置",
            description: "",
            icon: MessageSquarePlus,
            kind: "chat",
          })
        }
        className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
      >
        <MessageSquarePlus size={14} aria-hidden="true" />
        一句话编排
      </Button>
    </section>
  );
}

function WebhookCreatedBanner({
  webhook,
  copiedId,
  createdSecret,
  copiedCreatedSecret,
  onCopyUrl,
  onCopySecret,
  onDismiss,
}: {
  webhook: WebhookRecord;
  copiedId: string | null;
  createdSecret: { id: string; secret: string } | null;
  copiedCreatedSecret: boolean;
  onCopyUrl: () => void;
  onCopySecret: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      data-testid="webhook-created-banner"
      className="flex flex-col gap-2.5 rounded-xl border border-accent/35 bg-accent-soft/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <div className="text-body font-semibold text-fg">
          触发器「{webhook.label || webhook.id}」已就绪
        </div>
        <p className="mt-0.5 truncate font-mono text-caption text-muted">
          {fullWebhookUrl(webhook)}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="accent"
          data-testid="webhook-created-copy-url"
          onClick={onCopyUrl}
          className="gap-1.5 [@media(hover:none)]:min-h-11"
        >
          {copiedId === webhook.id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copiedId === webhook.id ? "已复制链接" : "复制回调链接"}
        </Button>
        {createdSecret?.id === webhook.id && webhookNeedsSignature(webhook) && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="webhook-created-copy-secret"
            onClick={onCopySecret}
            className="gap-1.5 [@media(hover:none)]:min-h-11"
          >
            {copiedCreatedSecret ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copiedCreatedSecret ? "已复制密钥" : "复制签名密钥"}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label="关闭提示"
          onClick={onDismiss}
          className="size-8 p-0 text-muted hover:text-fg max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
        >
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function WebhookExamplePanel({
  wh, name, url, needsSig, developerMode, copiedCurl, testing, busy,
  customJson, customJsonErr, onCopyCurl, onCustomTest, onJsonChange,
}: {
  wh: WebhookRecord; name: string; url: string; needsSig: boolean; developerMode: boolean;
  copiedCurl: boolean; testing: boolean; busy: boolean; customJson: string;
  customJsonErr?: string | null; onCopyCurl: () => void; onCustomTest: () => void;
  onJsonChange: (val: string) => void;
}) {
  return (
    <div
      data-testid={`webhook-example-panel-${wh.id}`}
      className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption font-semibold text-fg">
            {developerMode ? "cURL 接入示例" : "开发者接入示例"}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid={`webhook-copy-curl-${wh.id}`}
            onClick={onCopyCurl}
            className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
          >
            {copiedCurl ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {copiedCurl ? "已复制" : "复制命令"}
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-lg border border-border/70 bg-surface p-2.5 font-mono text-caption leading-relaxed text-fg">
          <code>{buildWebhookCurl(wh, url)}</code>
        </pre>
        {needsSig && (
          <p className="text-caption text-muted">
            {developerMode ? (
              <>
                示例默认使用 <code className="font-mono">&lt;your-webhook-secret&gt;</code>{" "}
                占位符，请替换为创建或重置时保存的密钥；支持{" "}
                <code className="font-mono">X-Webhook-Secret</code> 或 GitHub 风格的{" "}
                <code className="font-mono">X-Hub-Signature-256: sha256=&lt;hmac&gt;</code>。
              </>
            ) : (
              "请将示例中的密钥占位符替换为创建或重置时保存的签名密钥。"
            )}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption font-semibold text-fg">自定义测试内容（JSON）</span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid={`webhook-custom-test-send-${wh.id}`}
            loading={testing}
            disabled={testing || busy}
            onClick={onCustomTest}
            className="h-7 gap-1 px-2.5 text-caption max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
          >
            <Play size={11} aria-hidden="true" />
            发送测试
          </Button>
        </div>
        <Textarea
          aria-label={`「${name}」测试 JSON`}
          data-testid={`webhook-custom-json-${wh.id}`}
          rows={3}
          value={customJson}
          onChange={(e) => onJsonChange(e.target.value)}
          className="font-mono text-caption md:text-caption"
        />
        {customJsonErr && <p className="text-caption text-danger">{customJsonErr}</p>}
      </div>
    </div>
  );
}

function WebhookLogsPanel({
  webhookId, logsState, onRefresh, onOpenSession,
}: {
  webhookId: string;
  logsState?: EventTasksState["logsById"][string];
  onRefresh: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <div
      data-testid={`webhook-logs-panel-${webhookId}`}
      className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-caption font-semibold text-fg">最近触发日志（最多保留 20 条）</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={logsState?.loading}
          data-testid={`webhook-logs-refresh-${webhookId}`}
          onClick={onRefresh}
          className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
        >
          <RefreshCw size={11} className={logsState?.loading ? "animate-spin" : undefined} aria-hidden="true" />
          刷新
        </Button>
      </div>
      {logsState?.loading && !logsState.items ? (
        <p className="py-2 text-caption text-muted">正在加载触发日志…</p>
      ) : logsState?.error ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/70 px-2.5 py-2 text-caption text-danger">
          <span>{logsState.error}</span>
          <Button type="button" size="sm" variant="secondary" onClick={onRefresh}>重试</Button>
        </div>
      ) : !logsState?.items || logsState.items.length === 0 ? (
        <p className="py-1 text-caption text-muted">
          暂无触发记录，可点击「测试触发」验证回调与执行效果。
        </p>
      ) : (
        <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto pr-0.5">
          {logsState.items.map((entry) => (
            <li
              key={entry.id}
              data-testid={`webhook-log-item-${entry.id}`}
              className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-surface px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-caption">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={entry.status === "ok" ? "success" : "danger"} size="sm">
                    {entry.status === "ok" ? "成功" : "失败"}
                  </Badge>
                  {entry.isTest && <Badge tone="neutral" size="sm">测试</Badge>}
                  <span className="tabular-nums text-faint"><TimeAgo value={entry.timestamp} /></span>
                  <span className="tabular-nums text-faint">· {formatWebhookDuration(entry.durationMs)}</span>
                </div>
                {entry.sessionId && onOpenSession && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid={`webhook-log-session-${entry.id}`}
                    onClick={() => onOpenSession(entry.sessionId!)}
                    className="h-6 gap-1 px-1.5 text-caption text-accent hover:text-accent max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                  >
                    <ExternalLink size={11} aria-hidden="true" />
                    查看会话
                  </Button>
                )}
              </div>
              {entry.payloadSummary && (
                <p className="line-clamp-2 break-all rounded bg-hover/65 px-2 py-1 font-mono text-caption text-muted">
                  {entry.payloadSummary}
                </p>
              )}
              {entry.status === "error" && entry.error && (
                <p className="text-caption text-danger">
                  {webhookFailure(entry.error, "本次执行失败")}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function EventTasksTab(props: EventTasksTabProps) {
  const { auth, webhookTickets = [], onOpenTicket, onOpenSession, onAskInChat, onOpenPlugins } = props;
  const [developerMode] = useDeveloperMode();
  const {
    webhooks, agents, loading, err, setReloadTick, pendingIds, testingIds, copiedId, copiedCurlId,
    copiedCreatedSecret, setCopiedCreatedSecret, highlightedId, setHighlightedId, createdSecret,
    setCreatedSecret, expandedExampleId, expandedLogsId, logsById, customJsonMap, setCustomJsonMap,
    customJsonErrMap, setCustomJsonErrMap, modalState, setModalState, confirmDialogEl,
    eventPluginAccounts, agentNameById, openCreateModal, openEditModal, loadWebhookLogs,
    toggleLogsPanel, handleCopyUrl, handleCopyCurl, handleCopyCreatedSecret, handleToggle, handleTest,
    handleCustomTest, handleDelete, handleSaved, handleSecretRotated, handleTemplateSelect,
    toggleExamplePanel, webhookList, highlightedWebhook,
  } = useEventTasks(props);

  const pluginSourcesSection = (
    <EventPluginSources
      auth={auth}
      loading={loading}
      eventPluginAccounts={eventPluginAccounts}
      onOpenPlugins={onOpenPlugins}
    />
  );

  const chatOrchestratorSection = !developerMode ? (
    <EventChatOrchestratorCard onSelect={handleTemplateSelect} />
  ) : null;

  const webhookSectionBody = (
    <section aria-label="Webhook 触发器" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-section font-semibold tracking-tight text-fg">
            {developerMode ? "Webhook 触发器" : "外部回调触发器（Webhook）"}
          </h2>
          <p className="mt-0.5 text-caption text-muted">
            {developerMode
              ? "为外部系统生成专属回调地址，收到 JSON 推送后自动唤醒专家执行指令。"
              : "为外部应用生成专属接收地址，收到事件通知后自动唤醒专家处理。"}
          </p>
        </div>
        {webhookList.length > 0 && (
          <span className="text-caption tabular-nums text-faint">
            共 {webhookList.length} 个 · {webhookList.filter((w) => w.enabled !== false).length}{" "}
            个监听中
          </span>
        )}
      </div>

      {/* 新建成功后的快速复制引导条 */}
      {highlightedWebhook && (
        <WebhookCreatedBanner
          webhook={highlightedWebhook}
          copiedId={copiedId}
          createdSecret={createdSecret}
          copiedCreatedSecret={copiedCreatedSecret}
          onCopyUrl={() => void handleCopyUrl(highlightedWebhook)}
          onCopySecret={() => void handleCopyCreatedSecret()}
          onDismiss={() => {
            setHighlightedId(null);
            setCreatedSecret(null);
            setCopiedCreatedSecret(false);
          }}
        />
      )}

      {loading && webhooks === null ? (
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
          {[0, 1].map((i) => (
            <div
              key={i}
              className="h-44 animate-pulse rounded-xl border border-border bg-surface/80"
            />
          ))}
        </div>
      ) : webhookList.length === 0 ? (
        <div className="flex flex-col gap-4">
          <div
            data-testid="webhook-empty"
            className="oc-surface-card rounded-2xl p-6 text-center"
          >
            <EmptyState
              icon={Webhook}
              title="还没有 Webhook 触发器"
              hint="创建一个专属回调链接，将 GitHub、监控告警、iOS 快捷指令或自动化流程的事件实时交给专家处理。"
              action={
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="webhook-empty-create"
                  onClick={() => openCreateModal(null)}
                >
                  <Plus size={14} aria-hidden="true" />
                  新建 Webhook 触发器
                </Button>
              }
            />
          </div>

          <WebhookTemplateStrip onSelect={handleTemplateSelect} />
        </div>
      ) : (
        <>
          <ul
            data-testid="webhook-list-grid"
            className="grid grid-cols-1 gap-3.5 lg:grid-cols-2"
          >
            {webhookList.map((wh) => {
              const enabled = wh.enabled !== false;
              const title = wh.label || wh.id;
              const name = shortWebhookName(wh);
              const url = fullWebhookUrl(wh);
              const needsSig = webhookNeedsSignature(wh);
              const busy = pendingIds.includes(wh.id);
              const testing = testingIds.includes(wh.id);
              const isHighlighted = highlightedId === wh.id;
              const exampleOpen = expandedExampleId === wh.id;
              const logsOpen = expandedLogsId === wh.id;
              const logsState = logsById[wh.id];
              const agentLabel = agentNameById.get(wh.agent) ?? wh.agent;
              const fireCount = wh.fireCount ?? 0;
              const lastFailure = wh.lastStatus === "error" ? webhookFailure(wh.lastError) : null;

              return (
                <li
                  key={wh.id}
                  data-webhook-card={wh.id}
                  className={cn(
                    "oc-surface-card oc-surface-card-hover flex flex-col gap-3 rounded-xl p-4 transition-shadow",
                    isHighlighted && "border-accent/45 ring-2 ring-accent/30",
                  )}
                >
                  {/* 顶部：图标 + 标题 + 启停开关 */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg",
                          enabled ? "oc-icon-badge-accent" : "",
                        )}
                      >
                        <Webhook size={16} strokeWidth={1.75} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span
                            className={cn(
                              "truncate text-section font-semibold tracking-tight",
                              enabled ? "text-fg" : "text-muted",
                            )}
                          >
                            {title}
                          </span>
                          <span
                            data-webhook-status={enabled ? "active" : "paused"}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                          >
                            <StatusDot tone={enabled ? "success" : "neutral"} />
                            <span>{enabled ? "监听中" : "已暂停"}</span>
                          </span>
                        </div>

                        {/* 精简元信息行（避免多枚重徽章堆叠） */}
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted">
                          <span className="inline-flex items-center gap-1">
                            <Bot size={11} aria-hidden="true" className="text-faint" />
                            <span>{agentLabel}</span>
                          </span>
                          <span aria-hidden="true" className="text-faint">·</span>
                          <span>{webhookDeliverLabel(wh.deliver)}</span>
                          <span aria-hidden="true" className="text-faint">·</span>
                          <span className="inline-flex items-center gap-1 text-faint">
                            {needsSig ? (
                              <>
                                <ShieldCheck size={11} aria-hidden="true" className="text-accent" />
                                <span>签名校验</span>
                              </>
                            ) : (
                              <>
                                <Link2 size={11} aria-hidden="true" />
                                <span>专属链接</span>
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                    </div>

                    <Switch
                      checked={enabled}
                      disabled={busy}
                      onCheckedChange={() => void handleToggle(wh)}
                      aria-label={`启用「${name}」`}
                    />
                  </div>

                  {/* 回调链接行：开发者模式突出完整地址，普通模式收紧视觉噪音 */}
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5">
                    <span
                      title={url}
                      data-testid={`webhook-url-${wh.id}`}
                      className={cn(
                        "min-w-0 flex-1 truncate font-mono text-caption text-muted select-all",
                        !developerMode && "text-faint",
                      )}
                    >
                      {url}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid={`webhook-copy-url-${wh.id}`}
                      onClick={() => void handleCopyUrl(wh)}
                      className="h-7 shrink-0 gap-1 rounded-md px-2 text-caption text-fg hover:bg-surface max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                    >
                      {copiedId === wh.id ? (
                        <>
                          <Check size={12} className="text-success" aria-hidden="true" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy size={12} aria-hidden="true" />
                          复制链接
                        </>
                      )}
                    </Button>
                  </div>

                  {/* 指令摘要 */}
                  <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                    {wh.prompt}
                  </p>

                  {/* 运行元数据 */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-faint tabular-nums">
                    <span>触发 {fireCount} 次</span>
                    <span>
                      {wh.lastFiredAt ? (
                        <>
                          上次触发 <TimeAgo value={wh.lastFiredAt} />
                        </>
                      ) : (
                        "尚未触发"
                      )}
                    </span>
                    {lastFailure && (
                      <span
                        title={lastFailure}
                        className="oc-callout-danger inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-2 py-0.5 font-medium text-danger"
                      >
                        <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">{lastFailure}</span>
                      </span>
                    )}
                  </div>

                  {/* 展开的接入示例 & 自定义 JSON 测试面板 */}
                  {exampleOpen && (
                    <WebhookExamplePanel
                      wh={wh}
                      name={name}
                      url={url}
                      needsSig={needsSig}
                      developerMode={developerMode}
                      copiedCurl={copiedCurlId === wh.id}
                      testing={testing}
                      busy={busy}
                      customJson={
                        customJsonMap[wh.id] ?? JSON.stringify(buildSamplePayload(wh), null, 2)
                      }
                      customJsonErr={customJsonErrMap[wh.id]}
                      onCopyCurl={() => void handleCopyCurl(wh)}
                      onCustomTest={() => void handleCustomTest(wh)}
                      onJsonChange={(val) => {
                        setCustomJsonMap((cur) => ({ ...cur, [wh.id]: val }));
                        setCustomJsonErrMap((cur) => ({ ...cur, [wh.id]: null }));
                      }}
                    />
                  )}

                  {/* 展开的触发日志面板（最近 20 条调用明细） */}
                  {logsOpen && (
                    <WebhookLogsPanel
                      webhookId={wh.id}
                      logsState={logsState}
                      onRefresh={() => void loadWebhookLogs(wh.id)}
                      onOpenSession={onOpenSession}
                    />
                  )}

                  {/* 精简底部操作条：常驻「测试触发」「触发日志」，其余收进 ··· 菜单（P2-4） */}
                  <div className="mt-auto flex items-center justify-between gap-1.5 border-t border-border/60 pt-3">
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={testing}
                        disabled={testing || busy}
                        data-testid={`webhook-test-${wh.id}`}
                        aria-label={`测试触发「${name}」`}
                        onClick={() => void handleTest(wh)}
                        className="h-7 gap-1 rounded-lg px-2.5 text-caption [@media(hover:none)]:min-h-11"
                      >
                        <Play size={11} strokeWidth={1.85} aria-hidden="true" />
                        测试触发
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={logsOpen}
                        data-testid={`webhook-logs-toggle-${wh.id}`}
                        onClick={() => toggleLogsPanel(wh.id)}
                        className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                      >
                        <History size={12} strokeWidth={1.75} aria-hidden="true" />
                        {logsOpen ? "收起日志" : "触发日志"}
                      </Button>
                    </div>

                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          type="button"
                          size="sm"
                          shape="square"
                          variant="ghost"
                          disabled={busy}
                          data-testid={`webhook-more-${wh.id}`}
                          aria-label={`「${name}」更多操作`}
                          className="size-7 text-faint hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                        >
                          <MoreHorizontal size={14} />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          data-testid={`webhook-example-${wh.id}`}
                          onSelect={() => toggleExamplePanel(wh)}
                        >
                          <Code2 size={13} strokeWidth={1.75} aria-hidden="true" />
                          <span>{exampleOpen ? "收起接入示例" : "接入示例"}</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={busy}
                          data-testid={`webhook-edit-${wh.id}`}
                          onSelect={() => openEditModal(wh)}
                        >
                          <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
                          <span>编辑</span>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          destructive
                          disabled={busy}
                          data-testid={`webhook-delete-${wh.id}`}
                          onSelect={() => void handleDelete(wh)}
                        >
                          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                          <span>删除</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </li>
              );
            })}
          </ul>

          <WebhookTemplateStrip compact onSelect={handleTemplateSelect} />
        </>
      )}
    </section>
  );

  return (
    <div
      data-testid="event-tasks-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-6 pt-3 sm:px-6"
    >
      {confirmDialogEl}
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        {err && webhooks === null && (
          <Alert
            tone="danger"
            density="compact"
            action={
              <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
                重试
              </Button>
            }
          >
            {err}
          </Alert>
        )}

        {developerMode ? (
          <>
            {webhookSectionBody}
            {pluginSourcesSection}
          </>
        ) : (
          <>
            {pluginSourcesSection}
            {chatOrchestratorSection}
            <details
              open={webhookList.length > 0 || highlightedWebhook != null}
              data-testid="event-developer-webhooks"
              className="group rounded-2xl border border-border/75 bg-surface/40 px-4 py-3"
            >
              <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-body font-semibold text-fg [&::-webkit-details-marker]:hidden">
                <span className="inline-flex items-center gap-2">
                  <Code2 size={15} strokeWidth={1.75} className="text-muted" aria-hidden="true" />
                  <span>开发者接入 · Webhook 触发器</span>
                  {webhookList.length > 0 && (
                    <Badge tone="neutral" size="sm" className="tabular-nums">
                      {webhookList.length}
                    </Badge>
                  )}
                </span>
                <ChevronDown
                  size={15}
                  aria-hidden="true"
                  className="shrink-0 text-faint transition-transform duration-150 group-open:rotate-180"
                />
              </summary>
              <div className="mt-4 border-t border-border/60 pt-4">{webhookSectionBody}</div>
            </details>
          </>
        )}

        {/* 3. 来自外部事件自动生成的看板任务（无数据时不渲染假占位） */}
        {webhookTickets.length > 0 && (
          <section
            aria-label="外部事件生成的看板任务"
            data-testid="event-webhook-records"
            className="flex flex-col gap-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-section font-semibold tracking-tight text-fg">
                  外部事件生成的看板任务
                </h2>
                <p className="mt-0.5 text-caption text-muted">
                  以下仅展示由外部事件自动创建的看板任务；普通 Webhook 的每次调用明细请直接在上方卡片点击「触发日志」查看。
                </p>
              </div>
              <span className="text-caption tabular-nums text-faint">
                共 {webhookTickets.length} 条
              </span>
            </div>
            <ul className="oc-surface-card divide-y divide-border/70 overflow-hidden rounded-xl">
              {webhookTickets.slice(0, 10).map((ticket) => (
                <li key={ticket.id}>
                  <button
                    type="button"
                    onClick={() => onOpenTicket?.(ticket)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/65 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="oc-icon-badge size-7 shrink-0 rounded-md" aria-hidden="true">
                        <Webhook size={13} strokeWidth={1.75} />
                      </span>
                      <span className="truncate text-body font-medium text-fg">{ticket.title}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge tone="neutral" size="sm">
                        {humanizeTicketStatus(ticket.status)}
                      </Badge>
                      <span className="text-caption tabular-nums text-faint">
                        <TimeAgo value={ticket.updatedAt} format="short" />
                      </span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {/* 新建 / 编辑 Webhook 触发器弹窗 */}
      {modalState.open && (
        <WebhookFormModal
          key={`${modalState.webhook?.id ?? "new-webhook"}-${modalState.nonce}`}
          open={modalState.open}
          onOpenChange={(next) => {
            if (!next) setModalState((cur) => ({ open: false, nonce: cur.nonce }));
          }}
          auth={auth}
          webhook={modalState.webhook}
          seed={modalState.seed}
          agents={agents}
          onSaved={handleSaved}
          onSecretRotated={handleSecretRotated}
          onDelete={modalState.webhook ? (wh) => void handleDelete(wh) : undefined}
          deleteDisabled={modalState.webhook ? pendingIds.includes(modalState.webhook.id) : false}
        />
      )}
    </div>
  );
}
