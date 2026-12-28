import {
  AlertTriangle,
  Bot,
  Check,
  Code2,
  Copy,
  ExternalLink,
  History,
  Link2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { userFacingError } from "../../lib/userErrorView";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, EmptyState, StatusDot, Switch, Textarea, TimeAgo } from "../ui";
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

export function EventTasksTab(props: EventTasksTabProps) {
  const { auth, webhookTickets = [], onOpenTicket, onOpenSession, onAskInChat, onOpenPlugins } = props;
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

        {/* 1. Webhook 触发器（核心板块，首屏可见） */}
        <section aria-label="Webhook 触发器" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-section font-semibold tracking-tight text-fg">Webhook 触发器</h2>
              <p className="mt-0.5 text-caption text-muted">
                为外部系统生成专属回调地址，收到 JSON 推送后自动唤醒专家执行指令。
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
            <div
              data-testid="webhook-created-banner"
              className="flex flex-col gap-2.5 rounded-xl border border-accent/35 bg-accent-soft/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="text-body font-semibold text-fg">
                  触发器「{highlightedWebhook.label || highlightedWebhook.id}」已就绪
                </div>
                <p className="mt-0.5 truncate font-mono text-caption text-muted">
                  {fullWebhookUrl(highlightedWebhook)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="accent"
                  data-testid="webhook-created-copy-url"
                  onClick={() => void handleCopyUrl(highlightedWebhook)}
                  className="gap-1.5 [@media(hover:none)]:min-h-11"
                >
                  {copiedId === highlightedWebhook.id ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      已复制链接
                    </>
                  ) : (
                    <>
                      <Copy size={13} aria-hidden="true" />
                      复制回调链接
                    </>
                  )}
                </Button>
                {createdSecret?.id === highlightedWebhook.id &&
                  webhookNeedsSignature(highlightedWebhook) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="webhook-created-copy-secret"
                      onClick={() => void handleCopyCreatedSecret()}
                      className="gap-1.5 [@media(hover:none)]:min-h-11"
                    >
                      {copiedCreatedSecret ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          已复制密钥
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          复制签名密钥
                        </>
                      )}
                    </Button>
                  )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="关闭提示"
                  onClick={() => {
                    setHighlightedId(null);
                    setCreatedSecret(null);
                    setCopiedCreatedSecret(false);
                  }}
                  className="size-8 p-0 text-muted hover:text-fg max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </div>
            </div>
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
                  hint="创建一个专属回调链接，将 GitHub、监控告警、iOS 快捷指令或 n8n 的事件实时交给专家处理。"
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
                            </div>

                            {/* 状态行：监听中/已暂停 + 安全模式 + 专家 + 通知方式 */}
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption">
                              <span
                                data-webhook-status={enabled ? "active" : "paused"}
                                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 font-medium text-muted"
                              >
                                <StatusDot tone={enabled ? "success" : "neutral"} />
                                <span>{enabled ? "监听中" : "已暂停"}</span>
                              </span>

                              <Badge tone={needsSig ? "accent" : "neutral"} size="sm">
                                {needsSig ? (
                                  <span className="inline-flex items-center gap-1">
                                    <ShieldCheck size={11} aria-hidden="true" />
                                    签名校验
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1">
                                    <Link2 size={11} aria-hidden="true" />
                                    专属链接
                                  </span>
                                )}
                              </Badge>

                              <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                <Bot size={11} aria-hidden="true" className="text-faint" />
                                {agentLabel}
                              </span>

                              <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                {webhookDeliverLabel(wh.deliver)}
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

                      {/* 回调 URL 展示行 */}
                      <div className="oc-surface-recessed flex items-center gap-2 rounded-lg px-2.5 py-1.5">
                        <span
                          title={url}
                          data-testid={`webhook-url-${wh.id}`}
                          className="min-w-0 flex-1 truncate font-mono text-caption text-muted select-all"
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
                            <span className="truncate">
                              {lastFailure}
                            </span>
                          </span>
                        )}
                      </div>

                      {/* 展开的接入示例 & 自定义 JSON 测试面板 */}
                      {exampleOpen && (
                        <div
                          data-testid={`webhook-example-panel-${wh.id}`}
                          className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3"
                        >
                          <div className="flex flex-col gap-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-caption font-semibold text-fg">
                                cURL 接入示例
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                data-testid={`webhook-copy-curl-${wh.id}`}
                                onClick={() => void handleCopyCurl(wh)}
                                className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                              >
                                {copiedCurlId === wh.id ? (
                                  <>
                                    <Check size={12} className="text-success" aria-hidden="true" />
                                    已复制
                                  </>
                                ) : (
                                  <>
                                    <Copy size={12} aria-hidden="true" />
                                    复制命令
                                  </>
                                )}
                              </Button>
                            </div>
                            <pre className="overflow-x-auto rounded-lg border border-border/70 bg-surface p-2.5 font-mono text-caption leading-relaxed text-fg">
                              <code>{buildWebhookCurl(wh, url)}</code>
                            </pre>
                            {needsSig && (
                              <p className="text-caption text-muted">
                                示例默认使用{" "}
                                <code className="font-mono">&lt;your-webhook-secret&gt;</code>{" "}
                                占位符，请替换为创建或重置时保存的密钥；支持{" "}
                                <code className="font-mono">X-Webhook-Secret</code> 或 GitHub
                                风格的{" "}
                                <code className="font-mono">
                                  X-Hub-Signature-256: sha256=&lt;hmac&gt;
                                </code>
                                。
                              </p>
                            )}
                          </div>

                          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-caption font-semibold text-fg">
                                自定义测试 JSON
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                data-testid={`webhook-custom-test-send-${wh.id}`}
                                loading={testing}
                                disabled={testing || busy}
                                onClick={() => void handleCustomTest(wh)}
                                className="h-7 gap-1 px-2.5 text-caption max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                              >
                                <Play size={11} aria-hidden="true" />
                                发送此 JSON
                              </Button>
                            </div>
                            <Textarea
                              aria-label={`「${name}」测试 JSON`}
                              data-testid={`webhook-custom-json-${wh.id}`}
                              rows={3}
                              value={
                                customJsonMap[wh.id] ??
                                JSON.stringify(buildSamplePayload(wh), null, 2)
                              }
                              onChange={(e) => {
                                setCustomJsonMap((cur) => ({ ...cur, [wh.id]: e.target.value }));
                                setCustomJsonErrMap((cur) => ({ ...cur, [wh.id]: null }));
                              }}
                              className="font-mono text-caption md:text-caption"
                            />
                            {customJsonErrMap[wh.id] && (
                              <p className="text-caption text-danger">{customJsonErrMap[wh.id]}</p>
                            )}
                          </div>
                        </div>
                      )}

                      {/* 展开的触发日志面板（最近 20 条调用明细） */}
                      {logsOpen && (
                        <div
                          data-testid={`webhook-logs-panel-${wh.id}`}
                          className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-caption font-semibold text-fg">
                              最近触发日志（最多保留 20 条）
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={logsState?.loading}
                              data-testid={`webhook-logs-refresh-${wh.id}`}
                              onClick={() => void loadWebhookLogs(wh.id)}
                              className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                            >
                              <RefreshCw
                                size={11}
                                className={logsState?.loading ? "animate-spin" : undefined}
                                aria-hidden="true"
                              />
                              刷新
                            </Button>
                          </div>

                          {logsState?.loading && !logsState.items ? (
                            <p className="py-2 text-caption text-muted">正在加载触发日志…</p>
                          ) : logsState?.error ? (
                            <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/70 px-2.5 py-2 text-caption text-danger">
                              <span>{logsState.error}</span>
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() => void loadWebhookLogs(wh.id)}
                              >
                                重试
                              </Button>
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
                                      <Badge
                                        tone={entry.status === "ok" ? "success" : "danger"}
                                        size="sm"
                                      >
                                        {entry.status === "ok" ? "成功" : "失败"}
                                      </Badge>
                                      {entry.isTest && (
                                        <Badge tone="neutral" size="sm">
                                          测试
                                        </Badge>
                                      )}
                                      <span className="tabular-nums text-faint">
                                        <TimeAgo value={entry.timestamp} />
                                      </span>
                                      <span className="tabular-nums text-faint">
                                        · {formatWebhookDuration(entry.durationMs)}
                                      </span>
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
                      )}

                      {/* 底部操作条 */}
                      <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-3">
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
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-expanded={exampleOpen}
                            data-testid={`webhook-example-${wh.id}`}
                            onClick={() => toggleExamplePanel(wh)}
                            className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                          >
                            <Code2 size={12} strokeWidth={1.75} aria-hidden="true" />
                            {exampleOpen ? "收起示例" : "接入示例"}
                          </Button>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            data-testid={`webhook-edit-${wh.id}`}
                            aria-label={`编辑「${name}」`}
                            onClick={() => openEditModal(wh)}
                            className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                          >
                            <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                            编辑
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            data-testid={`webhook-delete-${wh.id}`}
                            aria-label={`删除「${name}」`}
                            onClick={() => void handleDelete(wh)}
                            className="h-7 gap-1 rounded-lg px-2 text-caption text-faint hover:bg-danger-soft hover:text-danger [@media(hover:none)]:min-h-11"
                          >
                            <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                            删除
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <WebhookTemplateStrip compact onSelect={handleTemplateSelect} />
            </>
          )}
        </section>

        <EventPluginSources auth={auth} loading={loading} eventPluginAccounts={eventPluginAccounts} onOpenPlugins={onOpenPlugins} />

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
