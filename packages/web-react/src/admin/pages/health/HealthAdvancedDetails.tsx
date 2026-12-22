import type { ChartConfiguration } from "chart.js";
import {
  Activity,
  Bot,
  Boxes,
  CreditCard,
  ExternalLink,
} from "lucide-react";
import { useMemo, useRef } from "react";
import { Badge, Button } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  type ChartTheme,
  ChartCard,
  type Column,
  DataTable,
  SectionCard,
  StatCard,
  StatCardRow,
  type StatTone,
  barConfig,
  donutConfig,
  useChart,
} from "../../components";
import { AdvancedDetailsSection } from "../../components/AdvancedDetailsSection";
import {
  type AcctRow,
  type Diagnostics,
  type HealthView,
  type HistRow,
  positiveEntriesDesc,
  statusColorToken,
} from "./promMetrics";

const fmtInt = (n: number): string =>
  Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
const fmtMs = (sec: number): string => (sec > 0 ? `${(sec * 1000).toFixed(0)} ms` : "—");
const fmtKB = (bytes: number): string => (bytes > 0 ? `${(bytes / 1024).toFixed(1)} KB` : "—");
const fmtSec = (sec: number): string => (sec > 0 ? `${sec.toFixed(1)} s` : "—");

export function HealthAdvancedDetails({
  view,
  diag,
  loading,
  onOpenRawMetrics,
}: {
  view: HealthView | null;
  diag: Diagnostics | null;
  loading: boolean;
  onOpenRawMetrics: () => void;
}) {
  return (
    <AdvancedDetailsSection
      title="底层工程指标与 Prometheus 诊断明细"
      hint="按需展开进程级 HTTP 状态码、代理延迟直方图、长连接缓冲与原始 JSON"
    >
      <div className="flex flex-col gap-4">
        <div className="oc-surface-recessed flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-2.5">
          <p className="text-meta text-muted">
            以下为当前服务进程自启动以来的原始计数器与直方图明细，供研发或运维深入排障时核对。
          </p>
          <Button
            variant="secondary"
            size="sm"
            onClick={onOpenRawMetrics}
            className="oc-btn-tactile gap-1.5"
          >
            <ExternalLink size={14} />
            查看原始 metrics
          </Button>
        </div>

        <KpiRow view={view} loading={loading} />
        <ChartsSection view={view} loading={loading} />
        <TablesSection view={view} loading={loading} />

        {diag && (
          <details className="oc-surface-card rounded-xl px-4 py-3 text-meta">
            <summary className="cursor-pointer select-none font-medium text-muted transition-colors hover:text-fg">
              查看原始 diagnostics JSON
            </summary>
            <div className="oc-code-shell mt-3">
              <div className="oc-code-shell-header flex items-center justify-between px-3.5 py-1.5 text-caption font-medium text-faint">
                <span>diagnostics.json</span>
                <span>/api/admin/diagnostics</span>
              </div>
              <pre className="max-h-80 overflow-auto p-3.5 font-mono text-caption leading-relaxed text-muted">
                {JSON.stringify(diag, null, 2)}
              </pre>
            </div>
          </details>
        )}
      </div>
    </AdvancedDetailsSection>
  );
}

function KpiRow({ view, loading }: { view: HealthView | null; loading: boolean }) {
  const debit = view?.debitByResult ?? {};
  const claude = view?.claudeByStatus ?? {};
  const debitErr = debit.error || 0;
  const debitInsuf = debit.insufficient || 0;
  const claudeErr = claude.error || 0;

  const debitTone: StatTone = debitErr > 0 ? "danger" : debitInsuf > 0 ? "warning" : "success";

  return (
    <StatCardRow>
      <StatCard
        label="HTTP 请求（自本进程启动）"
        value={view ? fmtInt(view.reqTotal) : "—"}
        hint={view ? `OK ${fmtInt(view.okStatusSum)} · 5xx ${fmtInt(view.errStatusSum)}` : undefined}
        tone={view && view.errStatusSum > 0 ? "danger" : "success"}
        icon={Activity}
        loading={loading}
      />
      <StatCard
        label="运行中容器"
        value={view ? fmtInt(view.containersRunning) : "—"}
        hint="当前在线智能体容器数"
        tone="accent"
        icon={Boxes}
        loading={loading}
      />
      <StatCard
        label="计费成功（自本进程启动）"
        value={view ? fmtInt(debit.success || 0) : "—"}
        hint={`余额不足 ${fmtInt(debitInsuf)} · 错误 ${fmtInt(debitErr)}`}
        tone={debitTone}
        icon={CreditCard}
        loading={loading}
      />
      <StatCard
        label="Claude 调用成功（自本进程启动）"
        value={view ? fmtInt(claude.success || 0) : "—"}
        hint={`错误 ${fmtInt(claudeErr)}`}
        tone={claudeErr > 0 ? "danger" : "success"}
        icon={Bot}
        loading={loading}
      />
    </StatCardRow>
  );
}

function ChartsSection({ view, loading }: { view: HealthView | null; loading: boolean }) {
  const statusEntries = view ? positiveEntriesDesc(view.reqByStatus) : [];
  const rejectEntries = view ? positiveEntriesDesc(view.rejectByReason) : [];
  const ttftEntries = view ? positiveEntriesDesc(view.ttftMsByModel) : [];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ChartPanel
          title="HTTP 状态码分布"
          hint={view ? `自本进程启动 · 共 ${fmtInt(view.reqTotal)} 请求` : undefined}
          loading={loading}
          empty={statusEntries.length === 0}
          data={statusEntries}
          build={(t) =>
            donutConfig(t, {
              labels: statusEntries.map(([k]) => k),
              data: statusEntries.map(([, v]) => v),
              colorTokens: statusEntries.map(([k]) => statusColorToken(k)),
            })
          }
        />
        <ChartPanel
          title="代理拒绝原因"
          hint="anthropic_proxy_reject"
          loading={loading}
          empty={rejectEntries.length === 0}
          data={rejectEntries}
          build={(t) =>
            barConfig(t, {
              labels: rejectEntries.map(([k]) => k),
              series: [
                {
                  label: "拒绝次数",
                  data: rejectEntries.map(([, v]) => v),
                  colorToken: "danger",
                },
              ],
            })
          }
        />
      </div>
      <ChartPanel
        title="代理延迟 TTFT · 按模型平均 (ms)"
        hint="anthropic_proxy_ttft_seconds"
        loading={loading}
        empty={ttftEntries.length === 0}
        data={ttftEntries}
        build={(t) =>
          barConfig(t, {
            labels: ttftEntries.map(([k]) => k),
            series: [{ label: "TTFT (ms)", data: ttftEntries.map(([, v]) => v) }],
          })
        }
      />
    </div>
  );
}

function ChartPanel({
  title,
  hint,
  height = 260,
  loading,
  empty,
  data,
  build,
}: {
  title: string;
  hint?: string;
  height?: number;
  loading?: boolean;
  empty?: boolean;
  data: unknown;
  build: (theme: ChartTheme) => ChartConfiguration;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useChart(ref, build, [data, loading, empty]);
  return (
    <ChartCard title={title} hint={hint} height={height}>
      {loading ? (
        <div className="h-full w-full animate-pulse rounded-lg bg-skeleton" />
      ) : empty ? (
        <div className="flex h-full w-full items-center justify-center text-body text-faint">
          无数据
        </div>
      ) : (
        <canvas ref={ref} />
      )}
    </ChartCard>
  );
}

function TablesSection({ view, loading }: { view: HealthView | null; loading: boolean }) {
  const auditFail = view?.auditFailByAction ?? {};
  const hasAuditFail = Object.keys(auditFail).length > 0;

  return (
    <div className="flex flex-col gap-4">
      <SectionCard title="HTTP 请求按状态码" hint="自本进程启动累计" bodyClassName="p-0">
        <KvTable obj={view?.reqByStatus ?? {}} keyHeader="状态码" valHeader="次数" loading={loading} />
      </SectionCard>

      <SectionCard
        title="Anthropic 代理结算与拒绝"
        bodyClassName="grid grid-cols-1 gap-4 lg:grid-cols-2"
      >
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">成功收尾种类</h3>
          <KvTable obj={view?.settleByKind ?? {}} keyHeader="类型" valHeader="次数" loading={loading} />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">拒绝原因</h3>
          <KvTable obj={view?.rejectByReason ?? {}} keyHeader="原因" valHeader="次数" loading={loading} />
        </div>
      </SectionCard>

      <SectionCard
        title="账号池健康"
        hint={view ? `共 ${view.acctRows.length} 个账号` : undefined}
        bodyClassName="p-0"
      >
        <AccountPoolTable rows={view?.acctRows ?? []} loading={loading} />
      </SectionCard>

      <SectionCard title="代理延迟（按模型 / 平均）" bodyClassName="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">TTFT 首字延迟</h3>
          <HistTable
            rows={view?.ttftHist ?? []}
            keyHeader="模型"
            avgHeader="TTFT 平均"
            fmtAvg={(h) => fmtMs(h.avg)}
            loading={loading}
          />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">流式总时长</h3>
          <HistTable
            rows={view?.streamHist ?? []}
            keyHeader="模型"
            avgHeader="总时长平均"
            fmtAvg={(h) => fmtMs(h.avg)}
            loading={loading}
          />
        </div>
      </SectionCard>

      <SectionCard title="WS Bridge" bodyClassName="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">缓冲字节（按方向）</h3>
          <HistTable
            rows={view?.bridgeBufferedHist ?? []}
            keyHeader="方向"
            avgHeader="平均"
            fmtAvg={(h) => fmtKB(h.avg)}
            loading={loading}
          />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-meta font-medium text-muted">会话时长（按结束原因）</h3>
          <HistTable
            rows={view?.bridgeSessionHist ?? []}
            keyHeader="原因"
            avgHeader="平均时长"
            fmtAvg={(h) => fmtSec(h.avg)}
            loading={loading}
          />
        </div>
      </SectionCard>

      {hasAuditFail && (
        <SectionCard
          title="审计日志写入异常"
          hint="审计落库失败计数（非空即需关注）"
          className="border-warning/40"
          bodyClassName="p-0"
        >
          <KvTable obj={auditFail} keyHeader="操作类型" valHeader="次数" loading={loading} />
        </SectionCard>
      )}
    </div>
  );
}

function KvTable({
  obj,
  keyHeader,
  valHeader,
  loading,
}: {
  obj: Record<string, number>;
  keyHeader: string;
  valHeader: string;
  loading?: boolean;
}) {
  const rows = useMemo(
    () =>
      Object.entries(obj)
        .map(([k, v]) => ({ k, v }))
        .sort((a, b) => b.v - a.v),
    [obj],
  );
  const columns: Column<{ k: string; v: number }>[] = [
    {
      key: "k",
      title: keyHeader,
      render: (r) => <code className="font-mono text-meta text-fg">{r.k}</code>,
    },
    {
      key: "v",
      title: valHeader,
      align: "right",
      cellClassName: "tabular-nums",
      render: (r) => fmtInt(r.v),
    },
  ];
  return (
    <DataTable
      variant="embedded"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.k}
      loading={loading}
      emptyTitle="无数据"
    />
  );
}

function HistTable({
  rows,
  keyHeader,
  avgHeader,
  fmtAvg,
  loading,
}: {
  rows: HistRow[];
  keyHeader: string;
  avgHeader: string;
  fmtAvg: (h: HistRow) => string;
  loading?: boolean;
}) {
  const sorted = useMemo(() => [...rows].sort((a, b) => b.count - a.count), [rows]);
  const columns: Column<HistRow>[] = [
    {
      key: "key",
      title: keyHeader,
      render: (h) => <code className="font-mono text-meta text-fg">{h.key}</code>,
    },
    {
      key: "count",
      title: "请求数",
      align: "right",
      cellClassName: "tabular-nums",
      render: (h) => fmtInt(h.count),
    },
    {
      key: "avg",
      title: avgHeader,
      align: "right",
      cellClassName: "tabular-nums",
      render: (h) => fmtAvg(h),
    },
  ];
  return (
    <DataTable
      columns={columns}
      rows={sorted}
      rowKey={(h) => h.key}
      loading={loading}
      emptyTitle="无数据"
    />
  );
}

const ACCT_TONE: Record<string, "neutral" | "success" | "warning" | "danger"> = {
  active: "success",
  cooldown: "warning",
  disabled: "neutral",
  banned: "danger",
};

const ACCT_LABEL: Record<string, string> = {
  active: "正常",
  cooldown: "冷却中",
  disabled: "已禁用",
  banned: "已封禁",
};

function AccountPoolTable({ rows, loading }: { rows: AcctRow[]; loading?: boolean }) {
  const columns: Column<AcctRow>[] = [
    {
      key: "account_id",
      title: "账号 ID",
      render: (r) => <code className="font-mono text-meta text-fg">{r.account_id}</code>,
    },
    {
      key: "status",
      title: "状态",
      render: (r) => (
        <Badge tone={ACCT_TONE[r.status] ?? "neutral"} title={r.status}>
          {ACCT_LABEL[r.status] ?? r.status}
        </Badge>
      ),
    },
    {
      key: "health",
      title: "健康分",
      align: "right",
      cellClassName: cn("tabular-nums"),
      render: (r) => r.health.toFixed(0),
    },
  ];
  return (
    <DataTable
      variant="embedded"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.account_id}
      loading={loading}
      emptyTitle="无数据"
    />
  );
}
