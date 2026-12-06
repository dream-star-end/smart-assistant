import { Check, CheckCircle2, ClipboardList, Code2, MessageSquareText, RotateCcw, Save, Search, Sparkles, X, } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, Badge, Button, IconButton, Input, Sheet, Textarea, useToast } from "../../../components/ui";
import { Select } from "../../../components/ui/Select";
import { CopyChip, KeyValue, TimeAgo } from "../../components";
import { ApiError, adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import type { TraceInfo, TraceLookupResp } from "../audit/types";
import {
  FEEDBACK_STATUS_LABELS,
  FEEDBACK_STATUS_TONE,
  type FeedbackPriority,
  type FeedbackRow,
} from "./types";

function fmt(ts: string | null): string {
  if (!ts) return "—";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString("zh-CN");
}

/**
 * 反馈详情抽屉（右侧 Sheet）：完整描述 + 上下文 + meta（JSON pretty）+ 请求ID在线反查，
 * open 态可就地确认处理（POST /feedback/:id/ack）。ack 成功回传更新后的行给父组件就地打补丁。
 */
export function FeedbackDetailSheet({
  row,
  open,
  onOpenChange,
  onUpdated,
}: {
  row: FeedbackRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (updated: FeedbackRow) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [traceBusy, setTraceBusy] = useState(false);
  const [traceResult, setTraceResult] = useState<
    | { status: "found"; trace: TraceInfo }
    | { status: "notfound" }
    | { status: "error"; message: string }
    | null
  >(null);
  const [current, setCurrent] = useState(row);
  const [owner, setOwner] = useState(row?.assigned_to ?? "");
  const [priority, setPriority] = useState<FeedbackPriority | "">(row?.priority ?? "");
  const [resolution, setResolution] = useState(row?.resolution ?? "");

  useEffect(() => {
    setCurrent(row);
    setOwner(row?.assigned_to ?? "");
    setPriority(row?.priority ?? "");
    setResolution(row?.resolution ?? "");
    setTraceResult(null);
  }, [row]);

  const acceptUpdate = (updated: FeedbackRow, message: string) => {
    setCurrent(updated);
    setOwner(updated.assigned_to ?? "");
    setPriority(updated.priority ?? "");
    setResolution(updated.resolution ?? "");
    onUpdated(updated);
    toast(message, "success");
  };

  const mutate = async (
    action: "ack" | "assign" | "priority" | "resolution" | "close" | "reopen",
    body: Record<string, unknown>,
    success: string,
  ) => {
    if (!current || busy) return;
    setBusy(true);
    try {
      const resp = await adminSend<{ feedback: FeedbackRow }>(
        "POST",
        `/feedback/${encodeURIComponent(current.id)}/${action}`,
        body,
      );
      acceptUpdate(resp.feedback, success);
    } catch (e) {
      toast(apiErrorMessage(e, "更新失败"), "error");
    } finally {
      setBusy(false);
    }
  };

  const ack = async () => {
    if (!current) return;
    await mutate("ack", {}, `已确认反馈 #${current.id}`);
  };

  const saveOwner = () => {
    const value = owner.trim();
    if (value && !/^[1-9]\d{0,19}$/.test(value)) {
      toast("负责人必须是管理员数字 ID", "error");
      return;
    }
    void mutate("assign", { assigned_to: value || null }, "负责人已更新");
  };

  const lookupTrace = async () => {
    if (!current?.request_id || traceBusy) return;
    setTraceBusy(true);
    setTraceResult(null);
    try {
      const data = await adminGet<TraceLookupResp>(
        `/trace/${encodeURIComponent(current.request_id)}`,
      );
      setTraceResult({ status: "found", trace: data.trace });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setTraceResult({ status: "notfound" });
      } else {
        setTraceResult({ status: "error", message: apiErrorMessage(e, "请求失败") });
      }
    } finally {
      setTraceBusy(false);
    }
  };

  const metaText =
    current?.meta && Object.keys(current.meta).length > 0 ? JSON.stringify(current.meta, null, 2) : "（无 meta）";

  const statusCallout =
    current?.status === "open"
      ? {
          cls: "oc-callout oc-callout-warning",
          text: "该反馈尚待确认，建议核对上下文后指派负责人或点击底部「确认收到」。",
        }
      : current?.status === "acked"
        ? {
            cls: "oc-callout oc-callout-info",
            text: "已确认受理中，补充解决结论后即可关闭闭环。",
          }
        : {
            cls: "oc-callout oc-callout-success",
            text: "该反馈已关闭闭环；如有后续回归可随时重新打开。",
          };

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      srTitle="反馈详情"
      className="oc-surface-popover w-[36rem] max-w-[94vw] bg-surface"
    >
      {current && (
        <>
          <div className="flex items-center justify-between gap-3 border-b border-border/80 bg-sidebar/45 px-5 py-4 dark:bg-elevated/45">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl">
                <MessageSquareText size={16} strokeWidth={1.95} />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-title font-semibold tracking-tight text-fg">
                    反馈 #{current.id}
                  </h2>
                  <Badge tone={FEEDBACK_STATUS_TONE[current.status]}>
                    {FEEDBACK_STATUS_LABELS[current.status]}
                  </Badge>
                </div>
                <p className="mt-0.5 text-caption tabular-nums text-muted">
                  提交于 {fmt(current.created_at)}
                </p>
              </div>
            </div>
            <IconButton
              size="sm"
              aria-label="关闭"
              onClick={() => onOpenChange(false)}
              className="oc-icon-btn-tactile"
            >
              <X size={16} />
            </IconButton>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className={`${statusCallout.cls} flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-meta text-fg`}>
              <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-muted" />
              <span className="leading-relaxed">{statusCallout.text}</span>
            </div>

            <div className="oc-surface-card divide-y divide-border/70 rounded-xl px-4 py-1">
              <KeyValue label="提交时间" value={<span className="tabular-nums">{fmt(current.created_at)}</span>} />
              <KeyValue
                label="用户"
                value={
                  current.user_id ? (
                    <span>
                      {current.username ? `${current.username} ` : ""}
                      <span className="font-mono text-faint">#{current.user_id}</span>
                    </span>
                  ) : (
                    <span className="text-faint">匿名</span>
                  )
                }
              />
              <KeyValue label="分类" value={<Badge tone="neutral">{current.category}</Badge>} />
              {current.handled_by && (
                <KeyValue
                  label="确认操作人"
                  value={
                    <span className="tabular-nums">
                      admin <span className="font-mono text-faint">#{current.handled_by}</span> ·{" "}
                      {fmt(current.handled_at)}
                    </span>
                  }
                />
              )}
            </div>

            <div>
              <p className="mb-1.5 text-caption font-semibold uppercase tracking-wider text-faint">
                描述
              </p>
              <pre className="oc-surface-recessed max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-xl px-3.5 py-3 text-body leading-relaxed text-fg">
                {current.description}
              </pre>
            </div>

            <div>
              <p className="mb-1.5 text-caption font-semibold uppercase tracking-wider text-faint">
                上下文
              </p>
              <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3">
                {current.request_id && (
                  <div className="flex items-center gap-2 text-meta">
                    <span className="w-20 shrink-0 text-faint">request_id</span>
                    <CopyChip value={current.request_id} />
                  </div>
                )}
                {current.session_id && (
                  <div className="flex items-center gap-2 text-meta">
                    <span className="w-20 shrink-0 text-faint">session_id</span>
                    <CopyChip value={current.session_id} />
                  </div>
                )}
                {current.version && (
                  <div className="flex items-center gap-2 text-meta">
                    <span className="w-20 shrink-0 text-faint">version</span>
                    <span className="font-mono text-fg">{current.version}</span>
                  </div>
                )}
                {current.user_agent && (
                  <div className="flex items-start gap-2 text-meta">
                    <span className="w-20 shrink-0 text-faint">UA</span>
                    <span className="break-all font-mono text-muted">{current.user_agent}</span>
                  </div>
                )}
                {!current.request_id && !current.session_id && !current.version && !current.user_agent && (
                  <span className="text-meta text-faint">（无附加上下文）</span>
                )}
              </div>
            </div>

            <div>
              <p className="mb-1.5 text-caption font-semibold uppercase tracking-wider text-faint">
                meta（JSON）
              </p>
              <div className="oc-code-shell">
                <div className="oc-code-shell-header flex items-center justify-between px-3 py-1.5 text-caption text-muted">
                  <span className="inline-flex items-center gap-1.5 font-mono">
                    <Code2 size={12} />
                    payload.json
                  </span>
                  <span className="font-mono text-micro text-faint">
                    {current.meta ? `${Object.keys(current.meta).length} keys` : "empty"}
                  </span>
                </div>
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-caption leading-relaxed text-fg/90">
                  {metaText}
                </pre>
              </div>
            </div>

            {current.request_id && (
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <p className="text-caption font-semibold uppercase tracking-wider text-faint">
                    请求归属
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={traceBusy}
                    onClick={lookupTrace}
                    className="oc-btn-tactile"
                  >
                    <Search size={14} />
                    {traceBusy ? "反查中…" : "一键反查"}
                  </Button>
                </div>
                {traceResult?.status === "found" && (
                  <div className="oc-surface-card divide-y divide-border/70 rounded-xl px-3.5 py-1">
                    <KeyValue
                      label="用户"
                      value={
                        <span>
                          {traceResult.trace.username ? `${traceResult.trace.username} ` : ""}
                          <CopyChip
                            value={traceResult.trace.user_id}
                            label={`#${traceResult.trace.user_id}`}
                          />
                        </span>
                      }
                    />
                    <KeyValue
                      label="会话"
                      value={<CopyChip value={traceResult.trace.session_key} />}
                    />
                    <KeyValue
                      label="Agent"
                      value={traceResult.trace.agent_id ?? <span className="text-faint">—</span>}
                    />
                    <KeyValue
                      label="模型"
                      value={
                        traceResult.trace.model ? (
                          <span className="font-mono text-fg">{traceResult.trace.model}</span>
                        ) : (
                          <span className="text-faint">—</span>
                        )
                      }
                    />
                    <KeyValue
                      label="时间"
                      value={<TimeAgo value={traceResult.trace.created_at} className="tabular-nums" />}
                    />
                  </div>
                )}
                {traceResult?.status === "notfound" && (
                  <Alert tone="warning">没有找到该请求ID对应的 turn trace。</Alert>
                )}
                {traceResult?.status === "error" && (
                  <Alert tone="danger">反查失败：{traceResult.message}</Alert>
                )}
              </div>
            )}

            <div className="oc-surface-card rounded-xl p-4">
              <div className="flex items-start gap-2.5">
                <span className="oc-icon-badge oc-icon-badge-info mt-0.5 size-8 rounded-lg">
                  <ClipboardList size={15} strokeWidth={1.95} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-body font-semibold text-fg">处理闭环</h3>
                  <p className="mt-0.5 text-caption text-muted">
                    负责人独立于确认操作人；优先级和解决结论可分别维护。
                  </p>
                </div>
              </div>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5 text-meta font-medium text-muted">
                  <label htmlFor="feedback-owner-input">负责人</label>
                  <div className="flex gap-2">
                    <Input
                      id="feedback-owner-input"
                      aria-label="反馈负责人"
                      value={owner}
                      onChange={(event) => setOwner(event.target.value)}
                      placeholder="管理员数字 ID；留空取消指派"
                      inputMode="numeric"
                      disabled={busy}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || owner.trim() === (current.assigned_to ?? "")}
                      onClick={saveOwner}
                      className="oc-btn-tactile"
                    >
                      <Save size={14} />保存
                    </Button>
                  </div>
                </div>
                <div className="flex flex-col gap-1.5 text-meta font-medium text-muted">
                  <label htmlFor="feedback-priority-select">优先级</label>
                  <div className="flex gap-2">
                    <Select
                      id="feedback-priority-select"
                      aria-label="反馈优先级"
                      inputSize="sm"
                      className="min-w-0 flex-1"
                      value={priority}
                      onValueChange={(next) => setPriority(next as FeedbackPriority | "")}
                      disabled={busy}
                      options={[
                        { value: "", label: "未设置" },
                        { value: "low", label: "低" },
                        { value: "normal", label: "普通" },
                        { value: "high", label: "高" },
                        { value: "urgent", label: "紧急" },
                      ]}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || priority === (current.priority ?? "")}
                      onClick={() => void mutate("priority", { priority: priority || null }, "优先级已更新")}
                      className="oc-btn-tactile"
                    >
                      <Save size={14} />保存
                    </Button>
                  </div>
                </div>
              </div>
              <div className="mt-4 flex flex-col gap-1.5 text-meta font-medium text-muted">
                <label htmlFor="feedback-resolution-textarea">解决结论</label>
                <Textarea
                  id="feedback-resolution-textarea"
                  aria-label="反馈解决结论"
                  value={resolution}
                  onChange={(event) => setResolution(event.target.value)}
                  placeholder="记录已采取的处理、用户影响或无需处理的理由"
                  rows={4}
                  disabled={busy}
                />
              </div>
              <div className="mt-2.5 flex justify-end">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || resolution.trim() === (current.resolution ?? "")}
                  onClick={() => void mutate("resolution", { resolution: resolution.trim() || null }, "解决结论已更新")}
                  className="oc-btn-tactile"
                >
                  <Save size={14} />保存结论
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-sidebar/50 px-5 py-3.5 dark:bg-elevated/50">
            <span className="inline-flex items-center gap-1.5 text-caption text-faint">
              <Sparkles size={13} className="text-accent" />
              操作将即时同步至队列
            </span>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy} className="oc-btn-tactile">
                退出详情
              </Button>
              {current.status === "open" && (
                <Button variant="secondary" onClick={ack} disabled={busy} className="oc-btn-tactile">
                  <Check size={15} />确认收到
                </Button>
              )}
              {current.status !== "closed" ? (
                <Button
                  variant="primary"
                  onClick={() => void mutate("close", resolution.trim() ? { resolution: resolution.trim() } : {}, "反馈已关闭")}
                  disabled={busy}
                  className="oc-btn-tactile"
                >
                  <Check size={15} />关闭反馈
                </Button>
              ) : (
                <Button
                  variant="primary"
                  onClick={() => void mutate("reopen", {}, "反馈已重新打开")}
                  disabled={busy}
                  className="oc-btn-tactile"
                >
                  <RotateCcw size={15} />重新打开
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </Sheet>
  );
}
