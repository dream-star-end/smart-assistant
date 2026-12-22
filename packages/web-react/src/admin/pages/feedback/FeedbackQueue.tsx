import {
  BarChart3,
  Check,
  CheckCircle2,
  Inbox,
  MessageSquare,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Badge, Button, Checkbox, Progress, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  type Column,
  ChartCard,
  DataTable,
  FilterBar,
  SearchInput,
  SelectFilter,
  StatCard,
  StatCardRow,
  TimeAgo,
  donutConfig,
  useChart,
} from "../../components";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import { FeedbackDetailSheet } from "./FeedbackDetailSheet";
import {
  FEEDBACK_STATUS_LABELS,
  FEEDBACK_STATUS_TONE,
  type FeedbackRow,
  type FeedbackStatus,
} from "./types";
import { type FeedbackFilters, useFeedbackQueue } from "./useFeedbackQueue";

const TRAFFIC_OPTIONS = [
  { label: "真实用户", value: "production_user" },
  { label: "匿名反馈", value: "anonymous" },
  { label: "历史口径不可用", value: "legacy_unavailable" },
  { label: "全部流量", value: "all" },
  { label: "内部管理员", value: "internal_admin" },
  { label: "合成灰度", value: "synthetic_canary" },
  { label: "E2E", value: "e2e" },
];

function trafficLabel(value: FeedbackRow["traffic_class"]): string {
  if (value === "production_user") return "真实用户";
  if (value === "anonymous") return "匿名";
  if (value === "legacy_unavailable") return "历史不可用";
  return value;
}

/** 纯数字或 #数字 视为用户 ID 精确过滤（直传后端）；其余视为内容关键词本地检索。 */
function parseUserIdQuery(raw: string): string {
  const trimmed = raw.trim();
  const m = /^#?(\d+)$/.exec(trimmed);
  return m ? m[1]! : "";
}

/** 反馈队列：KPI + 状态快捷胶囊 + 行内快捷确认/关闭 + 批量处理 + 右侧详情抽屉。 */
export function FeedbackQueue() {
  const toast = useToast();
  const [statusFilter, setStatusFilter] = useState<FeedbackStatus | "">("");
  const [searchQuery, setSearchQuery] = useState("");
  const [trafficClass, setTrafficClass] = useState("production_user");

  const parsedUserId = useMemo(() => parseUserIdQuery(searchQuery), [searchQuery]);
  const filters: FeedbackFilters = useMemo(
    () => ({
      status: statusFilter,
      userId: parsedUserId,
      trafficClass,
    }),
    [statusFilter, parsedUserId, trafficClass],
  );

  const { rows, totals, loading, loadingMore, error, done, loadMore, refresh, patchRow } =
    useFeedbackQueue(filters);

  const [active, setActive] = useState<FeedbackRow | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState<"ack" | "close" | null>(null);

  const keyword = parsedUserId ? "" : searchQuery.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (!keyword) return rows;
    return rows.filter((r) => {
      const hay = [r.description, r.username, r.user_id, r.category, r.request_id]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(keyword);
    });
  }, [rows, keyword]);

  // 列表/筛选变化时清理已不可见的勾选项。
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(visibleRows.map((r) => r.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleRows]);

  const kpi = totals?.by_status ?? { open: 0, acked: 0, closed: 0 };
  const totalCount = totals?.total ?? 0;
  const openPct = totalCount > 0 ? Math.round((kpi.open / totalCount) * 100) : 0;
  const handledPct = totalCount > 0 ? Math.round(((kpi.acked + kpi.closed) / totalCount) * 100) : 0;

  const chartRef = useRef<HTMLCanvasElement>(null);
  useChart(
    chartRef,
    (theme) =>
      donutConfig(theme, {
        labels: ["未处理", "已确认", "已关闭"],
        data: [kpi.open, kpi.acked, kpi.closed],
        colorTokens: ["warning", "success", "muted"],
      }),
    [kpi.open, kpi.acked, kpi.closed],
  );

  const openDetail = (row: FeedbackRow) => {
    setActive(row);
    setSheetOpen(true);
  };

  const quickUpdateRow = async (row: FeedbackRow, action: "ack" | "close") => {
    if (rowBusyId || batchBusy) return;
    setRowBusyId(row.id);
    try {
      const body = action === "close" ? { resolution: "管理员快捷关闭" } : {};
      const resp = await adminSend<{ feedback: FeedbackRow }>(
        "POST",
        `/feedback/${encodeURIComponent(row.id)}/${action}`,
        body,
      );
      patchRow(resp.feedback);
      setSelectedIds((prev) => {
        if (!prev.has(row.id)) return prev;
        const next = new Set(prev);
        next.delete(row.id);
        return next;
      });
      toast(action === "ack" ? `已确认反馈 #${row.id}` : `已关闭反馈 #${row.id}`, "success");
      refresh();
    } catch (e) {
      toast(apiErrorMessage(e, "操作失败"), "error");
    } finally {
      setRowBusyId(null);
    }
  };

  const selectedRows = useMemo(
    () => visibleRows.filter((r) => selectedIds.has(r.id)),
    [visibleRows, selectedIds],
  );
  const ackableSelected = useMemo(
    () => selectedRows.filter((r) => r.status === "open"),
    [selectedRows],
  );
  const closeableSelected = useMemo(
    () => selectedRows.filter((r) => r.status !== "closed"),
    [selectedRows],
  );

  const runBatchAction = async (action: "ack" | "close") => {
    const targets = action === "ack" ? ackableSelected : closeableSelected;
    if (targets.length === 0 || batchBusy) return;
    setBatchBusy(action);
    try {
      const body = action === "close" ? { resolution: "管理员批量关闭" } : {};
      const results = await Promise.allSettled(
        targets.map((r) =>
          adminSend<{ feedback: FeedbackRow }>(
            "POST",
            `/feedback/${encodeURIComponent(r.id)}/${action}`,
            body,
          ),
        ),
      );
      let okCount = 0;
      for (const res of results) {
        if (res.status === "fulfilled") {
          okCount += 1;
          if (res.value?.feedback) patchRow(res.value.feedback);
        }
      }
      const failCount = targets.length - okCount;
      setSelectedIds(new Set());
      if (failCount === 0) {
        toast(`已批量${action === "ack" ? "确认" : "关闭"} ${okCount} 条反馈`, "success");
      } else {
        toast(
          `批量${action === "ack" ? "确认" : "关闭"}完成：成功 ${okCount} 条，失败 ${failCount} 条`,
          okCount > 0 ? "info" : "error",
        );
      }
      refresh();
    } finally {
      setBatchBusy(null);
    }
  };

  const allSelected = visibleRows.length > 0 && selectedIds.size === visibleRows.length;
  const someSelected = selectedIds.size > 0 && selectedIds.size < visibleRows.length;

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleRows.map((r) => r.id)));
    }
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const quickStatusPills: Array<{ value: FeedbackStatus | ""; label: string }> = [
    { value: "open", label: `待处理（${kpi.open}）` },
    { value: "", label: `全部（${totalCount}）` },
    { value: "acked", label: `已确认（${kpi.acked}）` },
    { value: "closed", label: `已关闭（${kpi.closed}）` },
  ];

  const columns: Column<FeedbackRow>[] = [
    {
      key: "select",
      title: (
        <div
          onClick={(e) => e.stopPropagation()}
          data-row-click-ignore="true"
          className="flex items-center justify-center"
        >
          <Checkbox
            aria-label="全选当前列表反馈"
            checked={allSelected}
            indeterminate={someSelected}
            disabled={visibleRows.length === 0}
            onChange={toggleAll}
          />
        </div>
      ),
      width: 44,
      align: "center",
      render: (r) => (
        <div
          onClick={(e) => e.stopPropagation()}
          data-row-click-ignore="true"
          className="flex items-center justify-center"
        >
          <Checkbox
            aria-label={`选择反馈 #${r.id}`}
            checked={selectedIds.has(r.id)}
            onChange={() => toggleOne(r.id)}
          />
        </div>
      ),
    },
    {
      key: "status",
      title: "状态",
      width: 84,
      render: (r) => (
        <Badge tone={FEEDBACK_STATUS_TONE[r.status]}>{FEEDBACK_STATUS_LABELS[r.status]}</Badge>
      ),
    },
    {
      key: "category",
      title: "分类",
      width: 88,
      render: (r) => <Badge tone="neutral">{r.category}</Badge>,
    },
    {
      key: "user",
      title: "用户",
      width: 140,
      render: (r) =>
        r.user_id ? (
          <span className="truncate font-medium text-fg">
            {r.username ? `${r.username} ` : ""}
            <span className="font-mono text-caption text-faint">#{r.user_id}</span>
          </span>
        ) : (
          <span className="text-faint">匿名</span>
        ),
    },
    {
      key: "traffic_class",
      title: "流量",
      width: 88,
      render: (r) => (
        <Badge tone={r.traffic_class === "production_user" ? "success" : "neutral"}>
          {trafficLabel(r.traffic_class)}
        </Badge>
      ),
    },
    {
      key: "priority",
      title: "优先级",
      width: 72,
      render: (r) =>
        r.priority ? (
          <Badge
            tone={
              r.priority === "urgent" ? "danger" : r.priority === "high" ? "warning" : "neutral"
            }
          >
            {{ low: "低", normal: "普通", high: "高", urgent: "紧急" }[r.priority]}
          </Badge>
        ) : (
          <span className="text-faint">未设置</span>
        ),
    },
    {
      key: "description",
      title: "内容摘要",
      render: (r) => (
        <span className="line-clamp-2 max-w-[24rem] text-body text-muted" title={r.description}>
          {r.description}
        </span>
      ),
    },
    {
      key: "created_at",
      title: "时间",
      width: 88,
      render: (r) => <TimeAgo value={r.created_at} className="text-meta tabular-nums text-muted" />,
    },
    {
      key: "actions",
      title: "快捷操作",
      width: 132,
      align: "right",
      render: (r) => {
        const busy = rowBusyId === r.id || batchBusy !== null;
        return (
          <div
            onClick={(e) => e.stopPropagation()}
            data-row-click-ignore="true"
            className="inline-flex items-center justify-end gap-1"
          >
            {r.status === "open" && (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                aria-label={`确认反馈 #${r.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void quickUpdateRow(r, "ack");
                }}
                className="oc-btn-tactile h-7 px-2 text-caption max-sm:min-h-11"
              >
                <Check size={12.5} />
                确认
              </Button>
            )}
            {r.status !== "closed" ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={`关闭反馈 #${r.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void quickUpdateRow(r, "close");
                }}
                className="oc-btn-tactile h-7 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11"
              >
                <XCircle size={12.5} />
                关闭
              </Button>
            ) : (
              <span className="text-caption text-faint">已闭环</span>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <StatCardRow>
        <StatCard
          label="待处理"
          value={kpi.open}
          icon={Inbox}
          tone={kpi.open > 0 ? "warning" : "success"}
          hint="点击筛选待处理"
          onClick={() => setStatusFilter("open")}
        />
        <StatCard
          label="已确认"
          value={kpi.acked}
          icon={CheckCircle2}
          tone="success"
          hint="点击筛选已确认"
          onClick={() => setStatusFilter("acked")}
        />
        <StatCard
          label="已关闭"
          value={kpi.closed}
          icon={CheckCircle2}
          tone="neutral"
          hint="点击筛选已关闭"
          onClick={() => setStatusFilter("closed")}
        />
        <StatCard
          label="反馈总数"
          value={totalCount}
          icon={MessageSquare}
          tone="neutral"
          hint={`当前列表已加载 ${rows.length} 条`}
          onClick={() => setStatusFilter("")}
        />
      </StatCardRow>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="flex min-w-0 flex-col gap-3">
          {/* 状态快捷筛选胶囊 */}
          <fieldset
            aria-label="反馈状态快捷筛选"
            className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {quickStatusPills.map((pill) => {
              const activePill = statusFilter === pill.value;
              return (
                <button
                  key={pill.value || "all"}
                  type="button"
                  aria-pressed={activePill}
                  onClick={() => setStatusFilter(pill.value)}
                  className={cn(
                    "oc-btn-tactile rounded-full px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                    activePill
                      ? "oc-surface-card font-semibold text-accent"
                      : "oc-surface-recessed font-medium text-muted hover:text-fg",
                  )}
                >
                  {pill.label}
                </button>
              );
            })}
          </fieldset>

          <FilterBar>
            <SearchInput
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder="搜用户 ID、用户名或反馈内容…"
              className="sm:w-64"
            />
            <SelectFilter
              label="流量"
              value={trafficClass}
              options={TRAFFIC_OPTIONS}
              onChange={setTrafficClass}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={refresh}
              className="oc-btn-tactile gap-1.5 max-sm:min-h-11"
            >
              <RefreshCw size={14} />
              刷新
            </Button>
            {keyword && (
              <span className="ml-auto text-caption tabular-nums text-faint">
                正文命中 {visibleRows.length} / {rows.length} 条
              </span>
            )}
          </FilterBar>

          {selectedIds.size > 0 && (
            <div className="oc-callout oc-callout-info flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2">
              <span className="text-meta font-medium text-fg tabular-nums">
                已选择 {selectedIds.size} 条反馈
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={ackableSelected.length === 0 || batchBusy !== null}
                  onClick={() => void runBatchAction("ack")}
                  className="oc-btn-tactile gap-1 max-sm:min-h-11"
                >
                  <Check size={13.5} />
                  {batchBusy === "ack" ? "处理中…" : `批量确认（${ackableSelected.length}）`}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={closeableSelected.length === 0 || batchBusy !== null}
                  onClick={() => void runBatchAction("close")}
                  className="oc-btn-tactile gap-1 max-sm:min-h-11"
                >
                  <XCircle size={13.5} />
                  {batchBusy === "close" ? "处理中…" : `批量关闭（${closeableSelected.length}）`}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={batchBusy !== null}
                  onClick={() => setSelectedIds(new Set())}
                  className="oc-btn-tactile max-sm:min-h-11"
                >
                  取消选择
                </Button>
              </div>
            </div>
          )}

          {error ? (
            <Alert tone="danger">加载失败：{apiErrorMessage(error, "加载失败")}</Alert>
          ) : (
            <DataTable
              columns={columns}
              rows={visibleRows}
              rowKey={(r) => r.id}
              loading={loading}
              onRowClick={openDetail}
              emptyTitle="无反馈"
              emptyHint={
                keyword
                  ? "当前已加载列表中没有包含该关键词的反馈，可清空搜索词或加载更多。"
                  : "当前过滤条件下没有反馈记录。"
              }
              footer={
                !done && rows.length > 0 ? (
                  <div className="flex justify-center">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={loadMore}
                      disabled={loadingMore}
                      className="oc-btn-tactile max-sm:min-h-11"
                    >
                      {loadingMore ? "加载中…" : "加载更多"}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          )}
        </div>

        <div className="flex flex-col gap-4">
          <ChartCard title="状态构成" hint="按当前筛选的服务端全量统计" height={240}>
            {totalCount === 0 ? (
              <div className="flex h-full items-center justify-center text-meta text-faint">
                暂无数据
              </div>
            ) : (
              <canvas ref={chartRef} />
            )}
          </ChartCard>

          <div className="oc-surface-card rounded-xl p-4">
            <div className="flex items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                <BarChart3 size={15} strokeWidth={1.95} />
              </span>
              <div className="min-w-0">
                <h3 className="text-body font-semibold text-fg">闭环推进度</h3>
                <p className="text-caption text-muted">服务端全量占比概览</p>
              </div>
            </div>
            <div className="mt-3.5 flex flex-col gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between text-caption">
                  <span className="font-medium text-muted">已处理闭环率</span>
                  <span className="font-mono font-semibold tabular-nums text-fg">{handledPct}%</span>
                </div>
                <Progress value={handledPct} tone="success" aria-label="已处理闭环率" />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between text-caption">
                  <span className="font-medium text-muted">待处理占比</span>
                  <span className="font-mono font-semibold tabular-nums text-warning">{openPct}%</span>
                </div>
                <Progress value={openPct} tone="warning" aria-label="待处理占比" />
              </div>
            </div>
          </div>
        </div>
      </div>

      <FeedbackDetailSheet
        key={active?.id ?? "closed"}
        row={active}
        open={sheetOpen}
        onOpenChange={(nextOpen) => {
          setSheetOpen(nextOpen);
          if (!nextOpen) setActive(null);
        }}
        onUpdated={(updated) => {
          patchRow(updated);
          refresh();
        }}
      />
    </div>
  );
}
