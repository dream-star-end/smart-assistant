import { AlertTriangle, RefreshCw, RotateCcw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, IconButton, Sheet, useToast } from "../../../components/ui";
import {
  type Column,
  CopyChip,
  DataTable,
  FilterBar,
  KeyValue,
  LevelBadge,
  SelectFilter,
  TimeAgo,
} from "../../components";
import { ApiError, adminGet, adminSend } from "../../lib/adminApi";
import { OUTBOX_STATUS_META } from "./constants";
import { useReloadable } from "./useReloadable";
import type { AlertChannel, EventMeta, OutboxRow, OutboxStatus, Severity } from "./types";
import { errText } from "./util";

const MAX_LIMIT = 200;
const PAGE = 50;

const SEVERITY_OPTS: { label: string; value: "" | Severity }[] = [
  { label: "全部严重度", value: "" },
  { label: "严重", value: "critical" },
  { label: "警告", value: "warning" },
  { label: "信息", value: "info" },
];
const STATUS_OPTS: { label: string; value: "" | OutboxStatus }[] = [
  { label: "全部状态", value: "" },
  { label: "待发送", value: "pending" },
  { label: "已发送", value: "sent" },
  { label: "失败", value: "failed" },
  { label: "已抑制", value: "suppressed" },
  { label: "已跳过", value: "skipped" },
];

type OutboxErrorSheetProps = {
  errorDetail: OutboxRow | null;
  formatChannel: (id: string | null) => string;
  retrying: Set<string>;
  bulkRetrying: boolean;
  onClose: () => void;
  onRetry: (row: OutboxRow) => void;
};

function OutboxErrorSheet({
  errorDetail,
  formatChannel,
  retrying,
  bulkRetrying,
  onClose,
  onRetry,
}: OutboxErrorSheetProps) {
  return (
    <Sheet
      open={errorDetail !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      side="right"
      srTitle={errorDetail ? `投递报错详情 #${errorDetail.id}` : "投递报错详情"}
      className="oc-surface-popover w-[36rem] max-w-[94vw] bg-surface"
    >
      {errorDetail && (
        <>
          <div className="flex items-center justify-between gap-3 border-b border-border/80 bg-sidebar/45 px-5 py-4 dark:bg-elevated/45">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-title font-semibold text-fg">投递报错详情</h2>
                <Badge tone="danger">{OUTBOX_STATUS_META[errorDetail.status]?.label ?? errorDetail.status}</Badge>
              </div>
              <p className="mt-0.5 font-mono text-caption text-muted">{errorDetail.event_type}</p>
            </div>
            <IconButton
              size="sm"
              aria-label="关闭"
              onClick={onClose}
              className="oc-icon-btn-tactile max-sm:size-11"
            >
              <X size={16} />
            </IconButton>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="oc-callout oc-callout-danger rounded-xl px-4 py-3">
              <div className="mb-1.5 flex items-center gap-1.5 text-meta font-semibold text-danger">
                <AlertTriangle size={14} className="shrink-0" />
                完整报错信息
              </div>
              <pre className="whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-fg">
                {errorDetail.last_error}
              </pre>
            </div>

            <div className="oc-surface-recessed rounded-xl px-4 py-2">
              <KeyValue label="记录编号" value={<CopyChip value={errorDetail.id} />} />
              <KeyValue label="事件类型" value={<span className="font-mono text-meta">{errorDetail.event_type}</span>} />
              <KeyValue label="严重度" value={<LevelBadge level={errorDetail.severity} />} />
              <KeyValue label="目标通道" value={<span className="text-meta">{formatChannel(errorDetail.channel_id)}</span>} />
              <KeyValue label="尝试次数" value={<span className="tabular-nums">{errorDetail.attempts} 次</span>} />
              <KeyValue label="入队时间" value={<TimeAgo value={errorDetail.created_at} />} />
              {errorDetail.title && <KeyValue label="告警标题" value={errorDetail.title} />}
            </div>

            {errorDetail.body && (
              <div className="oc-code-shell">
                <div className="oc-code-shell-header px-3.5 py-1.5 text-caption font-medium text-faint">
                  消息正文
                </div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words p-3.5 font-mono text-caption leading-relaxed text-muted">
                  {errorDetail.body}
                </pre>
              </div>
            )}
          </div>

          {errorDetail.status === "failed" && errorDetail.attempts < 10 && (
            <div className="flex justify-end gap-2 border-t border-border/80 bg-sidebar/45 px-5 py-3 dark:bg-elevated/45">
              <Button variant="ghost" size="sm" onClick={onClose}>
                关闭
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const target = errorDetail;
                  onClose();
                  onRetry(target);
                }}
                disabled={retrying.has(errorDetail.id) || bulkRetrying}
              >
                立即重试
              </Button>
            </div>
          )}
        </>
      )}
    </Sheet>
  );
}

export function OutboxTab({ events }: { events: EventMeta[] }) {
  const toast = useToast();
  const [eventType, setEventType] = useState("");
  const [severity, setSeverity] = useState<"" | Severity>("");
  const [status, setStatus] = useState<"" | OutboxStatus>("");
  const [limit, setLimit] = useState(PAGE);
  const [retrying, setRetrying] = useState<Set<string>>(new Set());
  const [queuedRetryIds, setQueuedRetryIds] = useState<Set<string>>(new Set());
  const [bulkRetrying, setBulkRetrying] = useState(false);
  const [errorDetail, setErrorDetail] = useState<OutboxRow | null>(null);
  const retryTimersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const timer of retryTimersRef.current) window.clearTimeout(timer);
      retryTimersRef.current = [];
    };
  }, []);

  // 非致命拉取通道名称映射，避免列表仅展示裸数字 channel_id。
  const channelsQ = useReloadable<{ rows: AlertChannel[] }>(() =>
    adminGet<{ rows: AlertChannel[] }>("/alerts/channels").catch(() => ({ rows: [] as AlertChannel[] })),
  );
  const channelLabelMap = useMemo(
    () => new Map((channelsQ.data?.rows ?? []).map((c) => [c.id, c.label])),
    [channelsQ.data],
  );
  const eventMetaMap = useMemo(
    () => new Map(events.map((e) => [e.event_type, e])),
    [events],
  );
  const formatChannel = (id: string | null) => {
    if (!id) return "—";
    const label = channelLabelMap.get(id);
    return label ? label : `#${id}`;
  };

  // severity 后端不支持过滤,前端过滤(对齐 vanilla);event_type/status 走后端。
  const { data, loading, error, reload } = useReloadable<{ rows: OutboxRow[]; next_before: string | null }>(
    () => adminGet("/alerts/outbox", { limit, event_type: eventType, status }),
    [eventType, status, limit],
    { intervalMs: 15_000 },
  );

  const scheduleOptimisticRefresh = (ids: string[]) => {
    setQueuedRetryIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    const timer = window.setTimeout(() => {
      setQueuedRetryIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      reload();
    }, 5_000);
    retryTimersRef.current.push(timer);
  };

  const rows = useMemo(() => {
    const r = data?.rows ?? [];
    return severity ? r.filter((x) => x.severity === severity) : r;
  }, [data, severity]);

  const retryableFailed = useMemo(
    () => rows.filter((r) => r.status === "failed" && r.attempts < 10),
    [rows],
  );

  const activeFilterCount = (eventType ? 1 : 0) + (severity ? 1 : 0) + (status ? 1 : 0);

  const eventOpts = useMemo(
    () => [{ label: "全部事件", value: "" }, ...events.map((e) => ({ label: e.event_type, value: e.event_type }))],
    [events],
  );

  const onRetry = async (r: OutboxRow) => {
    setRetrying((s) => new Set(s).add(r.id));
    try {
      await adminSend("POST", `/alerts/outbox/${encodeURIComponent(r.id)}/retry`);
      toast("已排入重试，调度器 5 秒内执行", "success");
      scheduleOptimisticRefresh([r.id]);
      reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_RETRYABLE") {
        toast("该行不可重试（已发送 / 已耗尽预算 / 状态已变更）", "error");
        reload();
      } else {
        toast(errText(e), "error");
      }
    } finally {
      setRetrying((s) => {
        const n = new Set(s);
        n.delete(r.id);
        return n;
      });
    }
  };

  const onRetryAllFailed = async () => {
    if (retryableFailed.length === 0 || bulkRetrying) return;
    setBulkRetrying(true);
    let okCount = 0;
    let failCount = 0;
    const okIds: string[] = [];
    try {
      const results = await Promise.allSettled(
        retryableFailed.map((r) => adminSend("POST", `/alerts/outbox/${encodeURIComponent(r.id)}/retry`)),
      );
      results.forEach((res, idx) => {
        if (res.status === "fulfilled") {
          okCount++;
          const row = retryableFailed[idx];
          if (row) okIds.push(row.id);
        } else {
          failCount++;
        }
      });
      if (okIds.length > 0) scheduleOptimisticRefresh(okIds);
      if (failCount === 0) {
        toast(`已排入重试全部 ${okCount} 条失败项，调度器 5 秒内执行`, "success");
      } else {
        toast(`批量重试完成：成功 ${okCount} 条，失败 ${failCount} 条`, okCount > 0 ? "info" : "error");
      }
      reload();
    } finally {
      setBulkRetrying(false);
    }
  };

  const columns: Column<OutboxRow>[] = [
    {
      key: "created_at",
      title: "时间",
      width: 96,
      render: (r) => <TimeAgo value={r.created_at} className="tabular-nums text-muted" />,
    },
    {
      key: "event_type",
      title: "事件",
      render: (r) => {
        const desc = eventMetaMap.get(r.event_type)?.description;
        return (
          <div className="min-w-0">
            {desc && <div className="text-body font-medium text-fg">{desc}</div>}
            <span className="font-mono text-caption text-muted">{r.event_type}</span>
          </div>
        );
      },
    },
    {
      key: "severity",
      title: "严重度",
      width: 92,
      render: (r) => <LevelBadge level={r.severity} />,
    },
    {
      key: "channel_id",
      title: "通道",
      width: 112,
      render: (r) => (
        <span className="text-meta text-muted" title={r.channel_id ? `通道 #${r.channel_id}` : undefined}>
          {formatChannel(r.channel_id)}
        </span>
      ),
    },
    {
      key: "status",
      title: "状态",
      width: 108,
      render: (r) => {
        if (queuedRetryIds.has(r.id) && r.status === "failed") {
          return <Badge tone="info">重试排队中…</Badge>;
        }
        const m = OUTBOX_STATUS_META[r.status] ?? { label: r.status, tone: "neutral" as const };
        return <Badge tone={m.tone}>{m.label}</Badge>;
      },
    },
    {
      key: "attempts",
      title: "尝试",
      width: 60,
      align: "right",
      cellClassName: "tabular-nums",
      render: (r) => r.attempts,
    },
    {
      key: "title",
      title: "标题 / 错误",
      render: (r) =>
        r.status === "failed" && r.last_error ? (
          <button
            type="button"
            onClick={() => setErrorDetail(r)}
            className="line-clamp-1 max-w-[360px] text-left text-danger underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            title="点击查看完整报错"
          >
            {r.last_error}
          </button>
        ) : (
          <span className="line-clamp-1 max-w-[360px] text-fg">{r.title || "—"}</span>
        ),
    },
    {
      key: "actions",
      title: "操作",
      width: 80,
      align: "right",
      render: (r) =>
        r.status === "failed" && r.attempts < 10 ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onRetry(r)}
            disabled={retrying.has(r.id) || bulkRetrying}
            className="oc-btn-tactile"
          >
            重试
          </Button>
        ) : null,
    },
  ];

  const canLoadMore = (data?.rows.length ?? 0) >= limit && limit < MAX_LIMIT;

  return (
    <div className="flex flex-col gap-3.5">
      <FilterBar
        activeCount={activeFilterCount}
        onReset={() => {
          setEventType("");
          setSeverity("");
          setStatus("");
        }}
      >
        <SelectFilter label="事件" value={eventType} options={eventOpts} onChange={setEventType} />
        <SelectFilter label="严重度" value={severity} options={SEVERITY_OPTS} onChange={setSeverity} />
        <SelectFilter label="状态" value={status} options={STATUS_OPTS} onChange={setStatus} />
        <Button variant="secondary" size="sm" onClick={reload} disabled={loading} className="oc-btn-tactile">
          <RefreshCw size={14} className={loading ? "animate-spin" : undefined} /> 刷新
        </Button>
        {retryableFailed.length > 0 && (
          <Button
            variant="primary"
            size="sm"
            onClick={() => void onRetryAllFailed()}
            disabled={bulkRetrying}
            className="oc-btn-tactile gap-1.5"
          >
            <RotateCcw size={14} className={bulkRetrying ? "animate-spin" : undefined} />
            {bulkRetrying ? "重试中…" : `一键重试全部失败项（${retryableFailed.length}）`}
          </Button>
        )}
      </FilterBar>

      {error && (
        <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-xl px-4 py-3 text-body text-danger">
          <AlertTriangle size={15} className="shrink-0" />
          加载投递历史失败: {errText(error)}
        </div>
      )}

      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        loading={loading}
        emptyTitle="无投递记录"
        emptyHint="尚无告警进入投递队列，或当前过滤条件下无匹配。"
        footer={
          canLoadMore ? (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setLimit((l) => Math.min(MAX_LIMIT, l + PAGE))}
                className="oc-btn-tactile"
              >
                加载更多
              </Button>
            </div>
          ) : undefined
        }
      />

      <OutboxErrorSheet
        errorDetail={errorDetail}
        formatChannel={formatChannel}
        retrying={retrying}
        bulkRetrying={bulkRetrying}
        onClose={() => setErrorDetail(null)}
        onRetry={(target) => void onRetry(target)}
      />
    </div>
  );
}
