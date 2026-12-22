import {
  Activity,
  AlertTriangle,
  BellRing,
  Bot,
  Database,
  KeyRound,
  RefreshCw,
  Tag,
  Wrench,
} from "lucide-react";
import { type ReactNode, useCallback, useMemo } from "react";
import { Badge, Button, Card, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import { PageHeader, SectionCard } from "../../components";
import { adminGet, adminText, apiErrorMessage } from "../../lib/adminApi";
import { launchAdminOpsExpert } from "../../lib/adminCopilotLaunch";
import { useAdminPoll } from "../../lib/useAdminPoll";
import { getAdminPage } from "../../routesMeta";
import { HealthAdvancedDetails } from "./HealthAdvancedDetails";
import {
  type Diagnostics,
  type HealthView,
  deriveHealthView,
} from "./promMetrics";

const fmtInt = (n: number): string =>
  Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });

function fmtUptime(sec?: number): string {
  if (!sec || sec <= 0) return "—";
  const days = Math.floor(sec / 86_400);
  const hrs = Math.floor((sec % 86_400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days} 天 ${hrs} 小时`;
  if (hrs > 0) return `${hrs} 小时 ${mins} 分钟`;
  return `${mins} 分钟`;
}

/** PG 版本串太长（"PostgreSQL 16.2 on x86_64…"），只取前两段。 */
function pgVersionShort(v?: string): string {
  if (!v) return "版本未知";
  const parts = v.split(/\s+/);
  return parts.slice(0, 2).join(" ") || v.slice(0, 40);
}

type SloWindow = {
  success: number;
  failure: number;
  affected_users: number;
  latency_ms: { p50: number | null; p95: number | null };
};

type OpsOverview = {
  slo: {
    source: "durable" | "unavailable" | "since_process_start" | (string & {});
    windows: {
      last_15m: SloWindow;
      last_1h: SloWindow;
      last_24h: SloWindow;
    };
  } | null;
  current_actions: {
    firing_alerts: Array<{ rule_id: string }>;
    open_incidents: Array<{ id: string; condition_key: string; opened_at: string }>;
    stale_alerts: Array<{ rule_id: string }>;
    recovered_alerts: Array<{ rule_id: string }>;
  } | null;
};

type HealthData = {
  metricsText: string;
  diagnostics: Diagnostics | null;
  opsOverview: OpsOverview | null;
};

export default function HealthPage() {
  const meta = getAdminPage("health");
  const toast = useToast();

  // 30s 轮询：metrics(致命) 与 diagnostics(非致命，失败落 null 仍展示 metrics) 并行。
  const poll = useAdminPoll<HealthData>(
    async () => {
      const [metricsText, diagnostics, opsOverview] = await Promise.all([
        adminText("/metrics"),
        adminGet<Diagnostics>("/diagnostics").catch(() => null),
        adminGet<OpsOverview>("/ops-overview").catch(() => null),
      ]);
      return { metricsText, diagnostics, opsOverview };
    },
    { intervalMs: 30_000 },
  );

  const d = poll.data;
  const first = poll.loading && !d;
  const failed = !!poll.error && !d;

  const metricsText = d?.metricsText;
  const view = useMemo<HealthView | null>(
    () => (metricsText === undefined ? null : deriveHealthView(metricsText)),
    [metricsText],
  );
  const diag = d?.diagnostics ?? null;

  const openRaw = useCallback(async () => {
    try {
      const txt = await adminText("/metrics");
      const blob = new Blob([txt], { type: "text/plain; charset=utf-8" });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      toast(apiErrorMessage(e, "拉取原始指标失败"), "error");
    }
  }, [toast]);

  const handleDiagnose = () => {
    launchAdminOpsExpert(
      "请加载管理员运维技能（oc-system skill admin-ops），执行运行健康与对话体验诊断（admin.ops.overview），用简单易懂的中文告诉我：最近 15 分钟 / 1 小时 / 24 小时用户对话成功率与响应速度是否正常、数据库连接与模型账号池是否健康，并给出需要我处理的事项。",
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Activity}
        title={meta.title}
        desc="实时汇总对话成功率、响应速度与核心底座状态 · 每 30 秒自动更新"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={handleDiagnose}
              className="oc-btn-tactile gap-1.5"
            >
              <Bot size={14} />
              请运维专家诊断
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => poll.refresh()}
              className="oc-btn-tactile gap-1.5"
            >
              <RefreshCw size={14} className={poll.loading ? "animate-spin" : undefined} />
              刷新
            </Button>
          </div>
        }
      />

      {failed ? (
        <Card className="flex flex-col items-center gap-3 px-6 py-12 text-center">
          <span className="oc-icon-badge oc-icon-badge-danger size-12 rounded-xl">
            <AlertTriangle size={22} />
          </span>
          <p className="text-title font-semibold text-fg">运行健康数据拉取失败</p>
          <p className="max-w-md text-meta text-muted">{apiErrorMessage(poll.error, "未知错误")}</p>
          <Button variant="secondary" size="sm" onClick={() => poll.refresh()} className="mt-1 gap-1.5">
            <RefreshCw size={14} />
            重试
          </Button>
        </Card>
      ) : (
        <>
          <CurrentActions overview={d?.opsOverview ?? null} loading={first} />
          <SloSection overview={d?.opsOverview ?? null} loading={first} />
          <DiagnosticsSection diag={diag} loading={first} />
          <HealthAdvancedDetails
            view={view}
            diag={diag}
            loading={first}
            onOpenRawMetrics={openRaw}
          />
        </>
      )}
    </div>
  );
}

function CurrentActions({ overview, loading }: { overview: OpsOverview | null; loading: boolean }) {
  const actions = overview?.current_actions;
  if (loading) return <div className="h-24 animate-pulse rounded-xl bg-skeleton" />;
  if (!actions) {
    return (
      <SectionCard icon={BellRing} title="当前待处理行动" hint="告警与自动修复事项的快捷入口">
        <p className="text-body text-muted">行动汇总暂未就绪，您可分别进入告警中心与自愈修复页面查看。</p>
      </SectionCard>
    );
  }
  const firingLen = actions.firing_alerts.length;
  const openLen = actions.open_incidents.length;
  const active = firingLen + openLen;
  return (
    <SectionCard
      icon={BellRing}
      iconTone={active > 0 ? "danger" : "success"}
      title="当前待处理行动"
      hint={active > 0 ? `当前共有 ${active} 项事项建议跟进处理` : "一切平稳 · 当前没有待确认告警或处理中的自愈事故"}
      bodyClassName="p-0"
    >
      <div className="grid grid-cols-1 divide-y divide-border/80 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <a
          href="#tab=alerts"
          className="block p-4 transition-colors hover:bg-hover/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2.5 text-body font-semibold text-fg">
              <span
                className={cn(
                  "oc-icon-badge size-8 rounded-lg",
                  firingLen > 0 ? "oc-icon-badge-danger" : "oc-icon-badge-success",
                )}
              >
                <BellRing size={15} />
              </span>
              系统告警通知
            </span>
            <Badge tone={firingLen > 0 ? "danger" : "success"}>
              {firingLen > 0 ? `${firingLen} 条触发中` : "无触发告警"}
            </Badge>
          </div>
          <p className="mt-2.5 text-meta text-muted">
            近期已恢复 {actions.recovered_alerts.length} 条 · 陈旧待清理 {actions.stale_alerts.length} 条 · 点击查看与一键确认
          </p>
        </a>
        <a
          href="#tab=selfheal"
          className="block p-4 transition-colors hover:bg-hover/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2.5 text-body font-semibold text-fg">
              <span
                className={cn(
                  "oc-icon-badge size-8 rounded-lg",
                  openLen > 0 ? "oc-icon-badge-danger" : "oc-icon-badge-success",
                )}
              >
                <Wrench size={15} />
              </span>
              自愈修复事故
            </span>
            <Badge tone={openLen > 0 ? "danger" : "success"}>
              {openLen > 0 ? `${openLen} 项处理中` : "全部平稳"}
            </Badge>
          </div>
          <p className="mt-2.5 text-meta text-muted">
            查看异常持续时长、平台自动恢复进展与完整处理记录
          </p>
        </a>
      </div>
    </SectionCard>
  );
}

function fmtLatencyMs(value: number | null): string {
  return value == null ? "—" : `${Math.round(value).toLocaleString("en-US")} ms`;
}

function SloSection({ overview, loading }: { overview: OpsOverview | null; loading: boolean }) {
  const slo = overview?.slo;
  const entries: Array<[string, SloWindow | undefined]> = [
    ["最近 15 分钟", slo?.windows.last_15m],
    ["最近 1 小时", slo?.windows.last_1h],
    ["最近 24 小时", slo?.windows.last_24h],
  ];
  const sourceLabel =
    slo?.source === "durable"
      ? "真实持久化对话记录 · 常规响应（p50） / 慢请求线（p95）"
      : slo?.source === "since_process_start"
        ? "仅统计本次服务启动以来的对话记录 · 常规响应（p50） / 慢请求线（p95）"
        : "暂不可用";
  return (
    <SectionCard
      icon={Activity}
      iconTone="info"
      title="用户对话体验（最近 15 分钟 / 1 小时 / 24 小时）"
      hint={`数据口径：${sourceLabel}`}
      bodyClassName="p-0"
    >
      {loading ? (
        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-28 animate-pulse rounded-lg bg-skeleton" />
          ))}
        </div>
      ) : !slo || slo.source === "unavailable" ? (
        <div className="px-5 py-5 text-body text-muted">
          时间窗口 SLO 暂不可用；不会用进程累计 counter 伪装历史数据。
        </div>
      ) : (
        <div className="grid grid-cols-1 divide-y divide-border/80 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {entries.map(([label, w]) => {
            const succ = w?.success ?? 0;
            const fail = w?.failure ?? 0;
            const total = succ + fail;
            const ratePct = total > 0 ? ((succ / total) * 100).toFixed(1) : null;
            return (
              <div key={label} className="p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-semibold tracking-wide text-faint">{label}</span>
                  {ratePct !== null && (
                    <Badge
                      size="sm"
                      tone={fail === 0 ? "success" : succ / total >= 0.95 ? "warning" : "danger"}
                    >
                      成功率 {ratePct}%
                    </Badge>
                  )}
                </div>
                <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-xl font-semibold tracking-tight tabular-nums text-success">
                    {fmtInt(succ)} 成功
                  </span>
                  <span
                    className={
                      fail > 0
                        ? "text-body font-medium tabular-nums text-danger"
                        : "text-body tabular-nums text-muted"
                    }
                  >
                    {fmtInt(fail)} 失败
                  </span>
                </div>
                <div className="mt-2.5 text-meta leading-relaxed text-muted tabular-nums">
                  受影响用户 {fmtInt(w?.affected_users ?? 0)}
                  <br />
                  延迟 p50 {fmtLatencyMs(w?.latency_ms.p50 ?? null)} · p95{" "}
                  {fmtLatencyMs(w?.latency_ms.p95 ?? null)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}

function DiagnosticsSection({ diag, loading }: { diag: Diagnostics | null; loading: boolean }) {
  return (
    <SectionCard
      icon={Database}
      iconTone="accent"
      title="核心底座健康快照"
      hint="系统版本、数据库连接、告警状态与模型账号池可用率"
      bodyClassName="flex flex-col gap-3.5"
    >
      {loading ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl bg-skeleton" />
          ))}
        </div>
      ) : !diag ? (
        <div className="oc-callout oc-callout-warning flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-body text-warning">
          <AlertTriangle size={15} className="shrink-0" />
          核心底座快照（diagnostics 加载失败）；展开下方明细仍可查看实时进程指标。
        </div>
      ) : (
        <DiagMatrix diag={diag} />
      )}
    </SectionCard>
  );
}

function DiagMatrix({ diag }: { diag: Diagnostics }) {
  const v = diag.server?.version ?? {};
  const db = diag.db ?? {};
  const rules = diag.alerts?.rules ?? {};
  const outbox = diag.alerts?.outbox ?? {};
  const sev = diag.alerts?.events_24h_by_severity ?? {};
  const ap = diag.account_pool ?? {};

  const waiting = db.pool_waiting ?? 0;
  const firing = rules.firing ?? 0;
  const outFailed = outbox.failed ?? 0;
  const outPending = outbox.pending ?? 0;
  const total = ap.total ?? 0;
  const active = ap.active ?? 0;
  const degraded = (ap.cooldown ?? 0) + (ap.disabled ?? 0) + (ap.banned ?? 0);
  const availRate = total > 0 ? `${Math.round((active / total) * 100)}%` : "—";

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <DiagCard
        icon={Tag}
        label="系统版本"
        value={v.tag || "unknown"}
        badge={<Badge tone="success">在线</Badge>}
        hint={`连续运行 ${fmtUptime(diag.server?.uptime_sec)} · 构建于 ${v.builtAt || "—"} · Node ${diag.server?.node || "—"}`}
      />
      <DiagCard
        icon={Database}
        label="数据库连接"
        value={`${db.pool_idle ?? "—"} 空闲 / ${db.pool_total ?? "—"} 总连接`}
        badge={waiting > 0 ? <Badge tone="warning">拥塞</Badge> : <Badge tone="success">正常</Badge>}
        hint={`排队等待 ${waiting} · ${pgVersionShort(db.pg_version)}`}
      />
      <DiagCard
        icon={BellRing}
        label="告警状态"
        value={`${fmtInt(firing)} 触发中`}
        badge={
          firing > 0 ? (
            <Badge tone="danger">触发中</Badge>
          ) : outFailed > 0 ? (
            <Badge tone="warning">投递异常</Badge>
          ) : (
            <Badge tone="success">正常</Badge>
          )
        }
        hint={`通知待发 ${outPending} / 失败 ${outFailed} · 近 24h 严重 ${sev.critical ?? 0}·警告 ${sev.warning ?? 0}·信息 ${sev.info ?? 0}`}
      />
      <DiagCard
        icon={KeyRound}
        label="账号池可用率"
        value={`${fmtInt(active)} / ${fmtInt(total)} 可用`}
        badge={
          active === 0 && total > 0 ? (
            <Badge tone="danger">不可用</Badge>
          ) : degraded > 0 ? (
            <Badge tone="warning">部分受限</Badge>
          ) : (
            <Badge tone="success">正常</Badge>
          )
        }
        hint={`可用率 ${availRate} · 冷却 ${ap.cooldown ?? 0} · 禁用 ${ap.disabled ?? 0} · 封禁 ${ap.banned ?? 0}`}
      />
    </div>
  );
}

function DiagCard({
  icon: Icon,
  label,
  value,
  badge,
  hint,
}: {
  icon: typeof Tag;
  label: string;
  value: ReactNode;
  badge: ReactNode;
  hint?: string;
}) {
  return (
    <div className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-meta font-medium text-muted">
          <span className="oc-icon-badge size-6 rounded-md">
            <Icon size={13} className="shrink-0" />
          </span>
          {label}
        </span>
        <span className="shrink-0">{badge}</span>
      </div>
      <p
        className="truncate text-title font-semibold leading-tight tracking-tight text-fg tabular-nums"
        title={typeof value === "string" ? value : undefined}
      >
        {value}
      </p>
      {hint && <p className="line-clamp-2 text-meta leading-snug text-faint">{hint}</p>}
    </div>
  );
}
