import {
  Bot,
  Boxes,
  CircleAlert,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  TimerReset,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Badge, Button, Spinner, Tooltip, useConfirm, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  ChartCard,
  type Column,
  CopyChip,
  DataTable,
  FilterBar,
  PageHeader,
  SearchInput,
  SectionCard,
  SelectFilter,
  StatCard,
  StatCardRow,
  TimeAgo,
  barConfig,
  donutConfig,
  useChart,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { launchAdminOpsExpert } from "../../lib/adminCopilotLaunch";
import { useAdminPoll } from "../../lib/useAdminPoll";
import { getAdminPage } from "../../routesMeta";
import { useAdminRoute } from "../../router";
import { ContainerLogsModal } from "./ContainerLogsModal";
import {
  CONTAINER_STATUSES,
  containerRefOf,
  containerStatusLabel,
  containerStatusTone,
  imageDistribution,
  imageTag,
  isAbnormalContainer,
  kpiTones,
  lifecycleOf,
  subscriptionExpiryChip,
} from "./helpers";
import type { ContainerAction, ContainerRow, ContainerStats } from "./types";

// 容器页无原版自动刷新（brief：仅 dashboard/hosts/accounts/health/pricing 30s）。
// useAdminPoll 无「只加载不轮询」档位 → 用超大间隔逼近「首载 + 手动刷新」，
// 仍保留 deps 变化重拉 + 切回可见补拉 + refresh() 手动重拉。
const NO_POLL_MS = 6 * 60 * 60 * 1000;

const STATUS_OPTIONS = [
  { label: "全部", value: "" },
  ...CONTAINER_STATUSES.map((s) => ({ label: containerStatusLabel(s), value: s })),
];

const DONUT_STATES: { key: keyof ContainerStats; label: string; token: string }[] = [
  { key: "running", label: "运行中", token: "success" },
  { key: "provisioning", label: "创建中", token: "warning" },
  { key: "stopped", label: "已停止", token: "muted" },
  { key: "error", label: "异常", token: "danger" },
];

const ACTION_LABEL: Record<ContainerAction, string> = {
  restart: "重启",
  stop: "停止",
  remove: "删除",
};

export default function ContainersPage() {
  const meta = getAdminPage("containers");
  const { params, navigate } = useAdminRoute();
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  // 服务端过滤（URL 为单一权威，可深链 + 跨页跳转携带）：status + host_uuid。
  const statusFilter = params.status ?? "";
  const hostFilter = params.host_uuid ?? "";
  // 客户端文本过滤：从深链 user/user_email 播种，之后本地态（不写回 URL，避免历史堆栈污染）。
  const [userQuery, setUserQuery] = useState(() => params.user ?? params.user_email ?? "");
  const [abnormalOnly, setAbnormalOnly] = useState(false);
  const [logsFor, setLogsFor] = useState<{ id: number; label: string } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState<"restart" | "clean" | null>(null);

  const patchRoute = (patch: Record<string, string | undefined>) =>
    navigate("containers", { status: statusFilter, host_uuid: hostFilter, ...patch });

  const stats = useAdminPoll(() => adminGet<ContainerStats>("/agent-containers/stats"), {
    intervalMs: NO_POLL_MS,
  });

  const list = useAdminPoll(
    () =>
      adminGet<{ rows: ContainerRow[] }>("/agent-containers", {
        limit: 500,
        status: statusFilter || undefined,
        host_uuid: hostFilter || undefined,
      }),
    { intervalMs: NO_POLL_MS, deps: [statusFilter, hostFilter] },
  );

  const rows = list.data?.rows ?? [];
  const q = userQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      rows.filter((c) => {
        if (abnormalOnly && !isAbnormalContainer(c)) return false;
        if (!abnormalOnly && statusFilter && lifecycleOf(c) !== statusFilter) return false;
        if (!q) return true;
        return (
          (c.user_email || "").toLowerCase().includes(q) || String(c.user_id ?? "").includes(q)
        );
      }),
    [rows, q, abnormalOnly, statusFilter],
  );

  // 仅保留当前筛选结果内存在的勾选，避免误操作不可见行。
  const selectedRows = useMemo(
    () => filtered.filter((c) => selectedIds.has(c.id)),
    [filtered, selectedIds],
  );
  const selectedAbnormalRows = useMemo(
    () => selectedRows.filter(isAbnormalContainer),
    [selectedRows],
  );
  const filteredAbnormalRows = useMemo(
    () => filtered.filter(isAbnormalContainer),
    [filtered],
  );
  const allFilteredSelected =
    filtered.length > 0 && selectedRows.length === filtered.length;

  const activeFilterCount =
    (statusFilter ? 1 : 0) + (q ? 1 : 0) + (abnormalOnly ? 1 : 0) + (hostFilter ? 1 : 0);

  const resetFilters = () => {
    setAbnormalOnly(false);
    setUserQuery("");
    if (statusFilter || hostFilter) {
      patchRoute({ status: "", host_uuid: "" });
    }
  };

  const refreshAll = () => {
    stats.refresh();
    list.refresh();
  };

  const toggleOne = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((c) => c.id)));
    }
  };

  const runAction = async (c: ContainerRow, action: ContainerAction) => {
    const refName = containerRefOf(c);
    const userLabel = c.user_email ? `${c.user_email} (#${c.user_id})` : `用户 #${c.user_id}`;
    const isRemove = action === "remove";

    // 单条删除合并为单次信息完整的强确认弹窗（列出容器标识、所属用户与不可逆影响）。
    const ok = await confirm({
      title: isRemove ? `确认删除容器 #${c.id}` : `${ACTION_LABEL[action]}容器 #${c.id}`,
      danger: action !== "restart",
      confirmText: isRemove ? "确认删除" : ACTION_LABEL[action],
      body: (
        <div className="space-y-2 text-body text-muted">
          <div className="oc-surface-recessed space-y-1 rounded-lg px-3 py-2 text-meta">
            <div>
              容器：<span className="font-mono font-medium text-fg">#{c.id}</span>
              {refName !== "—" && <span className="ml-1.5 font-mono text-faint">({refName})</span>}
            </div>
            <div>
              用户：<span className="font-medium text-fg">{userLabel}</span>
            </div>
            <div>
              状态：<span className="font-medium text-fg">{containerStatusLabel(lifecycleOf(c))}</span>
            </div>
          </div>
          <p className={isRemove ? "text-danger" : undefined}>
            {isRemove
              ? "此操作不可撤销：将立即移除该容器实例并中断当前正在运行的任务；用户环境将在下次访问时自动重建。"
              : "当前用户正在运行的任务可能中断，环境会在下次访问时恢复或重建。"}
          </p>
        </div>
      ),
    });
    if (!ok) return;

    setBusyId(c.id);
    try {
      await adminSend("POST", `/agent-containers/${c.id}/${action}`);
      toast(`#${c.id} 已${ACTION_LABEL[action]}`, "success");
      setSelectedIds((prev) => {
        if (!prev.has(c.id)) return prev;
        const next = new Set(prev);
        next.delete(c.id);
        return next;
      });
      refreshAll();
    } catch (e) {
      toast(`失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const runBatchAction = async (mode: "restart" | "clean") => {
    const targets = mode === "restart" ? selectedRows : selectedAbnormalRows;
    if (targets.length === 0 || batchBusy) return;
    const isClean = mode === "clean";
    const preview = targets
      .slice(0, 5)
      .map((c) => `#${c.id} ${c.user_email ?? `用户 #${c.user_id}`}`)
      .join("、");

    const ok = await confirm({
      title: isClean
        ? `批量清理 ${targets.length} 台异常容器？`
        : `批量重启 ${targets.length} 台容器？`,
      danger: isClean,
      confirmText: isClean ? "确认批量清理" : "确认批量重启",
      body: (
        <div className="space-y-2 text-body text-muted">
          <p>
            涉及对象：<span className="font-medium text-fg">{preview}</span>
            {targets.length > 5 ? ` 等共 ${targets.length} 台` : ""}
          </p>
          <p className={isClean ? "text-danger" : undefined}>
            {isClean
              ? "此操作不可撤销：将逐台删除所选异常容器实例，受影响用户在下次访问时自动重建环境。"
              : "将逐台重启所选容器，正在运行中的任务可能短暂中断。"}
          </p>
        </div>
      ),
    });
    if (!ok) return;

    const endpoint = isClean ? "remove" : "restart";
    setBatchBusy(mode);
    try {
      const results = await Promise.allSettled(
        targets.map((c) => adminSend("POST", `/agent-containers/${c.id}/${endpoint}`)),
      );
      let okCount = 0;
      let failCount = 0;
      for (const r of results) {
        if (r.status === "fulfilled") okCount++;
        else failCount++;
      }
      const verb = isClean ? "清理" : "重启";
      if (failCount === 0) {
        toast(`已批量${verb} ${okCount} 台容器`, "success");
      } else {
        toast(`批量${verb}完成：成功 ${okCount} 台，失败 ${failCount} 台`, okCount > 0 ? "info" : "error");
      }
      setSelectedIds(new Set());
      refreshAll();
    } finally {
      setBatchBusy(null);
    }
  };

  const columns: Column<ContainerRow>[] = [
    {
      key: "select",
      width: 40,
      align: "center",
      title: (
        <input
          type="checkbox"
          aria-label="全选当前容器"
          checked={allFilteredSelected}
          onChange={toggleAllFiltered}
          className="size-4 cursor-pointer accent-accent"
        />
      ),
      render: (c) => (
        <input
          type="checkbox"
          data-row-click-ignore
          aria-label={`选择容器 #${c.id}`}
          checked={selectedIds.has(c.id)}
          onChange={() => toggleOne(c.id)}
          className="size-4 cursor-pointer accent-accent"
        />
      ),
    },
    {
      key: "id",
      title: "编号",
      cellClassName: "font-mono tabular-nums",
      render: (c) => c.id,
    },
    {
      key: "row_kind",
      title: "类型",
      render: (c) => (
        <Badge tone={c.row_kind === "v3" ? "success" : "neutral"}>{c.row_kind || "?"}</Badge>
      ),
    },
    {
      key: "user",
      title: "用户",
      render: (c) => {
        const expiry = subscriptionExpiryChip(c);
        return (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-fg">{c.user_email || `#${c.user_id}`}</span>
              {c.user_email && (
                <span className="shrink-0 font-mono text-caption text-faint">#{c.user_id}</span>
              )}
            </div>
            {(c.last_error || expiry) && (
              <div className="mt-1 flex flex-wrap gap-1">
                {c.last_error && (
                  <Tooltip content={c.last_error}>
                    <span>
                      <Badge tone="danger">最近出错</Badge>
                    </span>
                  </Tooltip>
                )}
                {expiry && (
                  <Tooltip content={expiry.title}>
                    <span>
                      <Badge tone={expiry.tone}>{expiry.label}</Badge>
                    </span>
                  </Tooltip>
                )}
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: "lifecycle",
      title: "状态",
      render: (c) => {
        const raw = lifecycleOf(c);
        return (
          <Badge tone={containerStatusTone(raw)} title={raw}>
            {containerStatusLabel(raw)}
          </Badge>
        );
      },
    },
    {
      key: "image",
      title: "镜像",
      render: (c) => (
        <Tooltip content={c.image || ""}>
          <span className="font-mono text-meta text-muted">{imageTag(c.image)}</span>
        </Tooltip>
      ),
    },
    {
      key: "docker",
      title: "容器 ID",
      render: (c) => <span className="font-mono text-meta text-muted">{containerRefOf(c)}</span>,
    },
    {
      key: "host",
      title: "虚机",
      render: (c) =>
        c.host_uuid ? (
          <button
            type="button"
            title={`查看虚机 ${c.host_uuid}`}
            onClick={() => navigate("hosts", { focus_uuid: c.host_uuid ?? "" })}
            className="max-w-36 truncate font-mono text-meta text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {c.host_name || c.host_uuid.slice(0, 8)}
          </button>
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "last_started_at",
      title: "最近启动",
      render: (c) =>
        c.last_started_at ? (
          <TimeAgo value={c.last_started_at} />
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "last_stopped_at",
      title: "最近停止",
      render: (c) =>
        c.last_stopped_at ? (
          <TimeAgo value={c.last_stopped_at} />
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (c) => {
        const busy = busyId === c.id || batchBusy !== null;
        return (
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setLogsFor({ id: c.id, label: `#${c.id} ${c.user_email ?? ""}` })}
            >
              日志
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void runAction(c, "restart")}
            >
              {busyId === c.id ? <Spinner size={13} /> : "重启"}
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void runAction(c, "stop")}>
              停止
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              className="text-danger hover:bg-danger-soft"
              onClick={() => void runAction(c, "remove")}
            >
              删除
            </Button>
          </div>
        );
      },
    },
  ];

  const s = stats.data;
  const tones = s ? kpiTones(s) : null;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Boxes}
        title={meta.title}
        desc={meta.desc}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              className="oc-btn-tactile gap-1.5"
              onClick={() =>
                launchAdminOpsExpert(
                  "请加载管理员运维技能（oc-system skill admin-ops），排查当前处于异常报错或近期出错状态的智能体容器，用通俗白话汇总受影响用户与报错原因，并给出重启或清理建议。",
                )
              }
            >
              <Bot size={14} />
              请运维专家排查异常容器
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={refreshAll}
              disabled={list.loading || stats.loading}
              className="oc-btn-tactile gap-1.5"
            >
              {list.loading || stats.loading ? <Spinner size={14} /> : <RefreshCw size={14} />}
              刷新
            </Button>
          </div>
        }
      />

      {/* KPI */}
      <StatCardRow>
        <StatCard
          label="总容器"
          icon={Boxes}
          loading={stats.loading}
          value={s ? s.total.toLocaleString() : "—"}
          hint={
            s ? `v2 ${s.v2} · v3 ${s.v3} · 已清理 ${s.gone}` : stats.error ? "加载失败" : undefined
          }
        />
        <StatCard
          label="运行中"
          icon={PlayCircle}
          tone={tones?.running ?? "neutral"}
          loading={stats.loading}
          value={s ? s.running.toLocaleString() : "—"}
          hint={s ? `创建中 ${s.provisioning} · 已停止 ${s.stopped}` : undefined}
        />
        <StatCard
          label="错误 / 曾报错"
          icon={CircleAlert}
          tone={tones?.error ?? "neutral"}
          loading={stats.loading}
          value={s ? `${s.error} / ${s.with_last_error}` : "—"}
          hint="当前异常 / 曾有报错记录"
        />
        <StatCard
          label="7 天内订阅到期"
          icon={TimerReset}
          tone={tones?.expiring ?? "neutral"}
          loading={stats.loading}
          value={s ? s.expiring_7d.toLocaleString() : "—"}
          hint={s ? (s.expiring_7d > 0 ? "需关注续订" : "暂无到期风险") : undefined}
        />
      </StatCardRow>

      {/* 状态构成 donut + 镜像版本分布 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <StatusDonut stats={s} loading={stats.loading} />
        <ImageDistCard rows={rows} loading={list.loading} />
      </div>

      {/* 列表 */}
      <SectionCard
        icon={Boxes}
        iconTone="accent"
        title="用户容器列表"
        hint={
          list.loading
            ? "加载中…"
            : q || abnormalOnly || statusFilter
              ? `共 ${filtered.length} / ${rows.length} 条（筛选中）`
              : `共 ${rows.length} 条`
        }
        bodyClassName="flex flex-col gap-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset
            aria-label="容器状态快捷筛选"
            className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {[
              {
                key: "all",
                label: "全部容器",
                active: !abnormalOnly && statusFilter === "",
                onClick: () => {
                  setAbnormalOnly(false);
                  patchRoute({ status: "" });
                },
              },
              {
                key: "running",
                label: "运行中",
                active: !abnormalOnly && statusFilter === "running",
                onClick: () => {
                  setAbnormalOnly(false);
                  patchRoute({ status: "running" });
                },
              },
              {
                key: "abnormal",
                label: "异常容器",
                active: abnormalOnly || statusFilter === "error",
                onClick: () => {
                  setAbnormalOnly(true);
                  patchRoute({ status: "" });
                },
              },
            ].map((pill) => (
              <button
                key={pill.key}
                type="button"
                aria-pressed={pill.active}
                onClick={pill.onClick}
                className={cn(
                  "oc-btn-tactile rounded-full px-3.5 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4",
                  pill.active
                    ? "oc-surface-card font-semibold text-accent"
                    : "oc-surface-recessed font-medium text-muted hover:bg-hover hover:text-fg",
                )}
              >
                {pill.label}
              </button>
            ))}
          </fieldset>

          {filteredAbnormalRows.length > 0 && selectedRows.length === 0 && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setSelectedIds(new Set(filteredAbnormalRows.map((c) => c.id)))}
              className="oc-btn-tactile"
            >
              一键勾选异常容器（{filteredAbnormalRows.length}）
            </Button>
          )}
        </div>

        <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
          <SelectFilter
            label="状态"
            value={statusFilter}
            options={STATUS_OPTIONS}
            onChange={(v) => {
              setAbnormalOnly(false);
              patchRoute({ status: v });
            }}
          />
          <SearchInput
            value={userQuery}
            onChange={setUserQuery}
            placeholder="email / user_id 过滤"
          />
          {hostFilter && (
            <Button variant="ghost" size="sm" onClick={() => patchRoute({ host_uuid: "" })}>
              <X size={14} />
              清除虚机过滤
            </Button>
          )}
        </FilterBar>

        {hostFilter && (
          <div className="oc-surface-recessed inline-flex w-fit items-center gap-2 rounded-lg px-3 py-1.5 text-meta text-muted">
            <span>虚机过滤：</span>
            <CopyChip value={hostFilter} />
          </div>
        )}

        {selectedRows.length > 0 && (
          <div
            role="region"
            aria-label="容器批量操作"
            className="oc-callout oc-callout-info flex flex-wrap items-center justify-between gap-2.5 rounded-xl px-4 py-2.5"
          >
            <div className="flex items-center gap-2 text-meta font-medium text-fg tabular-nums">
              <span>已选 {selectedRows.length} 台容器</span>
              {selectedAbnormalRows.length > 0 && (
                <Badge tone="danger">{selectedAbnormalRows.length} 台异常</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={batchBusy !== null}
                onClick={() => void runBatchAction("restart")}
                className="oc-btn-tactile gap-1.5"
              >
                <RotateCcw size={13} className={batchBusy === "restart" ? "animate-spin" : undefined} />
                {batchBusy === "restart" ? "重启中…" : "批量重启"}
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={batchBusy !== null || selectedAbnormalRows.length === 0}
                onClick={() => void runBatchAction("clean")}
                className="oc-btn-tactile gap-1.5"
                title={
                  selectedAbnormalRows.length === 0
                    ? "仅支持批量清理异常或曾报错容器"
                    : `清理已选中的 ${selectedAbnormalRows.length} 台异常容器`
                }
              >
                <Trash2 size={13} />
                {batchBusy === "clean"
                  ? "清理中…"
                  : `批量清理异常容器（${selectedAbnormalRows.length}）`}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={batchBusy !== null}
                onClick={() => setSelectedIds(new Set())}
              >
                取消选择
              </Button>
            </div>
          </div>
        )}

        {list.error ? (
          <div className="oc-callout oc-callout-danger rounded-xl px-4 py-3 text-body text-danger">
            加载失败：{apiErrorMessage(list.error, "加载失败")}
          </div>
        ) : (
          <DataTable
            variant="embedded"
            columns={columns}
            rows={filtered}
            rowKey={(c) => String(c.id)}
            loading={list.loading}
            emptyTitle="无匹配容器"
            emptyHint={q || statusFilter || hostFilter ? "调整或清除过滤条件后重试" : undefined}
          />
        )}
      </SectionCard>

      <ContainerLogsModal
        id={logsFor?.id ?? null}
        label={logsFor?.label ?? ""}
        onClose={() => setLogsFor(null)}
      />
      {confirmEl}
    </div>
  );
}

/** 容器状态构成 donut（运行中/创建中/已停止/异常，仅 >0）。 */
function StatusDonut({ stats, loading }: { stats: ContainerStats | null; loading: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const present = stats
    ? DONUT_STATES.map((d) => ({ ...d, value: Number(stats[d.key]) || 0 })).filter(
        (d) => d.value > 0,
      )
    : [];
  useChart(
    canvasRef,
    (theme) =>
      donutConfig(theme, {
        labels: present.map((d) => d.label),
        data: present.map((d) => d.value),
        colorTokens: present.map((d) => d.token),
      }),
    [stats],
  );
  return (
    <ChartCard title="容器状态构成" hint="运行中 / 创建中 / 已停止 / 异常" height={240}>
      {loading ? (
        <div className="flex h-full items-center justify-center">
          <Spinner size={20} className="text-muted" />
        </div>
      ) : present.length === 0 ? (
        <div className="flex h-full items-center justify-center text-body text-faint">无容器</div>
      ) : (
        <canvas ref={canvasRef} />
      )}
    </ChartCard>
  );
}

/** 运行镜像版本分布（按当前已加载行聚合 image tag，漂移一眼可见）。 */
function ImageDistCard({ rows, loading }: { rows: ContainerRow[]; loading: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dist = useMemo(() => imageDistribution(rows).slice(0, 8), [rows]);
  useChart(
    canvasRef,
    (theme) =>
      barConfig(theme, {
        labels: dist.map((d) => d.tag),
        series: [{ label: "容器数", data: dist.map((d) => d.count) }],
        horizontal: true,
      }),
    [rows],
  );
  return (
    <ChartCard
      title="运行镜像版本分布"
      hint={dist.length > 1 ? `${dist.length} 个镜像版本（存在漂移）` : "当前加载的容器"}
      height={240}
    >
      {loading ? (
        <div className="flex h-full items-center justify-center">
          <Spinner size={20} className="text-muted" />
        </div>
      ) : dist.length === 0 ? (
        <div className="flex h-full items-center justify-center text-body text-faint">无数据</div>
      ) : (
        <canvas ref={canvasRef} />
      )}
    </ChartCard>
  );
}
