import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Download,
  Flame,
  Gauge,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useMemo } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  Progress,
  SegmentedControl,
  Skeleton,
  TimeAgo,
} from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  type Column,
  DataTable,
  PageHeader,
  SectionCard,
  StatCard,
  StatCardRow,
} from "../../components";
import {
  CATEGORY_LABELS,
  DIRECTION_LABELS,
  GOVERNANCE_TIER_META,
  METRIC_STATUS_META,
  type SystemEvalDataHealth,
  type SystemEvalDirection,
  type SystemEvalGateHealth,
  type SystemEvalLimitHitRow,
  type SystemEvalMetricRow,
  type SystemEvalOverviewResponse,
  type SystemEvalSemanticTone,
  type SystemEvalSummary,
  type SystemEvalViewProps,
  type SystemEvalWindowDays,
} from "./types";

const WINDOW_OPTIONS = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
] as const;

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatMetricValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const rounded = Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (!unit) return rounded;
  return unit === "%" ? `${rounded}%` : `${rounded} ${unit}`;
}

function formatPctValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "待采集";
  return `${value.toFixed(1)}%`;
}

function formatDeltaPct(deltaPct: number | null): string {
  if (deltaPct === null || !Number.isFinite(deltaPct)) return "—";
  const sign = deltaPct > 0 ? "+" : "";
  return `${sign}${deltaPct.toFixed(1)}%`;
}

function deltaToneClass(deltaPct: number | null, direction: SystemEvalDirection): string {
  if (deltaPct === null || !Number.isFinite(deltaPct)) return "text-faint";
  if (Math.abs(deltaPct) < 0.05) return "text-muted";
  if (direction === "lower_is_better") {
    return deltaPct < 0 ? "text-success" : "text-danger";
  }
  if (direction === "higher_is_better") {
    return deltaPct > 0 ? "text-success" : "text-danger";
  }
  return "text-warning";
}

function limitActionTone(actionTaken: string): SystemEvalSemanticTone {
  const key = actionTaken.toLowerCase();
  if (key.includes("fail") || key.includes("reject") || key.includes("block")) return "danger";
  if (key.includes("backpressure") || key.includes("throttle") || key.includes("truncate")) {
    return "warning";
  }
  if (key.includes("artifact") || key.includes("paginate") || key.includes("ref")) return "info";
  return "neutral";
}

function shortCommit(sha: string): string {
  const trimmed = sha.trim();
  if (!trimmed) return "—";
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed;
}

function sharePct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 100);
}

function LoadingView() {
  return (
    <div className="space-y-5" data-testid="system-eval-loading">
      <StatCardRow cols={4}>
        <StatCard label="已采集指标" value="—" loading />
        <StatCard label="越线 / 预警" value="—" loading />
        <StatCard label="窗口回合数" value="—" loading />
        <StatCard label="自动恢复率" value="—" loading />
      </StatCardRow>
      <Card padding="lg" className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-4 w-80" />
        <Skeleton className="h-56 w-full rounded-lg" />
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card padding="lg" className="space-y-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-32 w-full rounded-lg" />
        </Card>
        <Card padding="lg" className="space-y-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-32 w-full rounded-lg" />
        </Card>
      </div>
    </div>
  );
}

function BaselineStrip({ data }: { data: SystemEvalOverviewResponse }) {
  const { baselineManifest } = data;
  return (
    <div
      data-testid="system-eval-manifest"
      className="oc-surface-recessed flex flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-xl px-4 py-2.5 text-meta text-muted"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">基线 Commit</span>
          <code
            className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-caption text-fg"
            title={baselineManifest.commitSha}
          >
            {shortCommit(baselineManifest.commitSha)}
          </code>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">注册表版本</span>
          <span className="font-mono text-caption text-fg">{baselineManifest.registryVersion}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">黄金指标</span>
          <span className="font-medium text-fg tabular-nums">
            {formatInteger(baselineManifest.metricCount)} 项
          </span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">基线采样</span>
          <TimeAgo value={baselineManifest.capturedAt} className="text-fg" />
        </span>
      </div>
      <div className="inline-flex items-center gap-1.5 text-caption text-faint">
        <Clock size={12.5} aria-hidden="true" />
        <span>快照生成于</span>
        <TimeAgo value={data.generatedAt} className="text-muted" />
        <span>·</span>
        <span className="tabular-nums">窗口 {data.windowDays} 天</span>
      </div>
    </div>
  );
}

function ScorecardSection({
  metrics,
  summary,
}: {
  metrics: SystemEvalMetricRow[];
  summary: SystemEvalSummary;
}) {
  const columns = useMemo<Column<SystemEvalMetricRow>[]>(
    () => [
      {
        key: "name",
        title: "指标",
        render: (row) => (
          <div className="min-w-44 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-fg">{row.name}</span>
              <Badge tone="neutral" size="sm">
                {CATEGORY_LABELS[row.category]}
              </Badge>
            </div>
            <div className="font-mono text-caption text-faint">{row.id}</div>
          </div>
        ),
      },
      {
        key: "governanceTier",
        title: "治理分级",
        render: (row) => {
          const tier = GOVERNANCE_TIER_META[row.governanceTier];
          return (
            <div className="space-y-0.5">
              <Badge tone={tier.tone} size="sm" title={tier.desc}>
                {tier.label}
              </Badge>
              <div className="text-caption text-faint">{tier.shortLabel}</div>
            </div>
          );
        },
      },
      {
        key: "baselineValue",
        title: "基线 (B0)",
        align: "right",
        cellClassName: "whitespace-nowrap tabular-nums",
        render: (row) =>
          row.baselineStatus === "B0_pending" || row.baselineValue === null ? (
            <Badge tone="neutral" size="sm">
              B0 待采
            </Badge>
          ) : (
            <span className="text-muted">{formatMetricValue(row.baselineValue, row.unit)}</span>
          ),
      },
      {
        key: "currentValue",
        title: "现值",
        align: "right",
        cellClassName: "whitespace-nowrap tabular-nums",
        render: (row) => (
          <span className="font-medium text-fg">
            {formatMetricValue(row.currentValue, row.unit)}
          </span>
        ),
      },
      {
        key: "deltaPct",
        title: "变化",
        align: "right",
        cellClassName: "whitespace-nowrap tabular-nums",
        render: (row) => (
          <span className={cn("font-medium", deltaToneClass(row.deltaPct, row.direction))}>
            {formatDeltaPct(row.deltaPct)}
          </span>
        ),
      },
      {
        key: "sampleCount",
        title: "样本量",
        align: "right",
        cellClassName: "whitespace-nowrap tabular-nums",
        render: (row) => (
          <span className="font-mono text-meta text-muted">n={formatInteger(row.sampleCount)}</span>
        ),
      },
      {
        key: "targetLabel",
        title: "目标",
        render: (row) => (
          <div className="min-w-24 space-y-0.5">
            <div className="text-meta font-medium text-fg">{row.targetLabel}</div>
            <div className="text-caption text-faint">{DIRECTION_LABELS[row.direction]}</div>
          </div>
        ),
      },
      {
        key: "status",
        title: "状态",
        align: "center",
        render: (row) => {
          const st = METRIC_STATUS_META[row.status];
          return (
            <Badge tone={st.tone} size="sm">
              {st.label}
            </Badge>
          );
        },
      },
      {
        key: "remediation",
        title: "处置动作",
        render: (row) => (
          <p className="max-w-xs text-meta leading-snug text-muted">{row.remediation}</p>
        ),
      },
    ],
    [],
  );

  return (
    <section data-testid="system-eval-scorecard">
      <SectionCard
        title="版本前后对比 Scorecard"
        hint="12 黄金指标基线对照：完整呈现 B0 待采标注、治理分级、样本量 n、目标值与处置动作"
        icon={Gauge}
        iconTone="accent"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="success" size="sm">
              已测 {summary.measuredCount}
            </Badge>
            <Badge tone="neutral" size="sm">
              B0 待采 {summary.b0PendingCount}
            </Badge>
            {summary.warnCount > 0 && (
              <Badge tone="warning" size="sm">
                预警 {summary.warnCount}
              </Badge>
            )}
            {summary.breachCount > 0 && (
              <Badge tone="danger" size="sm">
                越线 {summary.breachCount}
              </Badge>
            )}
          </div>
        }
        bodyClassName="p-0"
      >
        <DataTable
          columns={columns}
          rows={metrics}
          rowKey={(row) => row.id}
          emptyTitle="暂无黄金指标记录"
          emptyHint="请等待系统完成 B0 基线清单加载"
          className="rounded-none border-0 shadow-none"
        />
      </SectionCard>
    </section>
  );
}

function GateHealthSection({ gateHealth }: { gateHealth: SystemEvalGateHealth }) {
  const tierTotal =
    gateHealth.hardGateCount + gateHealth.trendGuardrailCount + gateHealth.pureTelemetryCount;
  const tiers: Array<{
    key: "hard_gate" | "trend_guardrail" | "pure_telemetry";
    count: number;
    progressTone: "danger" | "warning" | "neutral";
  }> = [
    { key: "hard_gate", count: gateHealth.hardGateCount, progressTone: "danger" },
    { key: "trend_guardrail", count: gateHealth.trendGuardrailCount, progressTone: "warning" },
    { key: "pure_telemetry", count: gateHealth.pureTelemetryCount, progressTone: "neutral" },
  ];

  return (
    <section data-testid="system-eval-gate-health">
      <SectionCard
        title="门禁健康与豁免债"
        hint="Hard / Trend / Pure 三层门禁分布、硬上限棘轮基线与死门自动淘汰机制"
        icon={ShieldCheck}
        iconTone="success"
        action={
          <Badge tone="info" size="sm">
            规则总数 {formatInteger(gateHealth.gateRulesCount)}
          </Badge>
        }
      >
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            {tiers.map(({ key, count, progressTone }) => {
              const meta = GOVERNANCE_TIER_META[key];
              const pct = sharePct(count, tierTotal);
              return (
                <div key={key} className="oc-surface-recessed space-y-2.5 rounded-xl p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <Badge tone={meta.tone} size="sm">
                      {meta.label}
                    </Badge>
                    <span className="text-caption text-faint tabular-nums">{pct}%</span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xl font-semibold tracking-tight text-fg tabular-nums">
                      {formatInteger(count)}
                    </span>
                    <span className="text-caption text-muted">{meta.shortLabel}</span>
                  </div>
                  <Progress
                    value={pct}
                    size="sm"
                    tone={progressTone}
                    aria-label={`${meta.label} 占比 ${pct}%`}
                  />
                  <p className="text-caption leading-relaxed text-muted">{meta.desc}</p>
                </div>
              );
            })}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="oc-surface-card flex items-center justify-between gap-3 rounded-xl px-4 py-3">
              <div className="min-w-0">
                <div className="text-meta font-medium text-muted">硬上限基线数</div>
                <p className="mt-0.5 text-caption text-faint">
                  受 `CFG-UNREGISTERED-HARD-LIMIT` 棘轮锁定的存量硬上限总数（只降不升）
                </p>
              </div>
              <div className="shrink-0 text-right">
                {gateHealth.totalHardLimitsBaseline === null ? (
                  <Badge tone="neutral" size="sm">
                    待建基线
                  </Badge>
                ) : (
                  <span className="text-lg font-semibold text-fg tabular-nums">
                    {formatInteger(gateHealth.totalHardLimitsBaseline)}
                  </span>
                )}
              </div>
            </div>

            <div className="oc-surface-card flex items-center justify-between gap-3 rounded-xl px-4 py-3">
              <div className="min-w-0">
                <div className="text-meta font-medium text-muted">死门淘汰周期</div>
                <p className="mt-0.5 text-caption text-faint">
                  长期零触发门禁与到期豁免定期清退，防止门禁膨胀拖慢交付
                </p>
              </div>
              <div className="shrink-0 text-right">
                <span className="text-lg font-semibold text-fg tabular-nums">
                  {formatInteger(gateHealth.sunsetRuleDays)} 天
                </span>
              </div>
            </div>
          </div>

          <Alert
            tone="info"
            density="compact"
            live="off"
            title={`${formatInteger(gateHealth.sunsetRuleDays)} 天死门淘汰说明`}
          >
            凡连续 {formatInteger(gateHealth.sunsetRuleDays)} 天零触发且无回归价值的门禁规则自动进入退场评审；
            所有临时豁免（L3_legacy_ttl）必须携带显式到期日并到期即消，禁止积压无主豁免债。
          </Alert>
        </div>
      </SectionCard>
    </section>
  );
}

function LimitHitsSection({
  summary,
  limitHitsTop,
  windowDays,
}: {
  summary: SystemEvalSummary;
  limitHitsTop: SystemEvalLimitHitRow[];
  windowDays: number;
}) {
  const maxHits = useMemo(
    () => limitHitsTop.reduce((max, row) => Math.max(max, row.hits), 0),
    [limitHitsTop],
  );

  const columns = useMemo<Column<SystemEvalLimitHitRow>[]>(
    () => [
      {
        key: "rank",
        title: "排名",
        width: 64,
        align: "center",
        render: (_row, index) => (
          <span className="font-mono text-caption font-semibold text-faint tabular-nums">
            {index + 1}
          </span>
        ),
      },
      {
        key: "limitId",
        title: "上限 ID",
        render: (row) => <code className="font-mono text-meta text-fg">{row.limitId}</code>,
      },
      {
        key: "category",
        title: "归属域",
        render: (row) => (
          <Badge tone="neutral" size="sm">
            {row.category}
          </Badge>
        ),
      },
      {
        key: "hits",
        title: "撞墙热度",
        render: (row) => {
          const heatPct = maxHits > 0 ? Math.max(6, Math.round((row.hits / maxHits) * 100)) : 0;
          const tone = heatPct >= 80 ? "danger" : heatPct >= 45 ? "warning" : "brand";
          return (
            <div className="flex min-w-36 items-center gap-2.5">
              <span className="w-14 shrink-0 text-right font-semibold text-fg tabular-nums">
                {formatInteger(row.hits)}
              </span>
              <Progress
                value={heatPct}
                size="sm"
                tone={tone}
                aria-label={`${row.limitId} 撞墙 ${row.hits} 次`}
                className="flex-1"
              />
            </div>
          );
        },
      },
      {
        key: "actionTaken",
        title: "触发处置",
        render: (row) => (
          <Badge tone={limitActionTone(row.actionTaken)} size="sm">
            {row.actionTaken}
          </Badge>
        ),
      },
      {
        key: "lastHitAt",
        title: "最近触发",
        align: "right",
        cellClassName: "whitespace-nowrap",
        render: (row) =>
          row.lastHitAt ? (
            <TimeAgo value={row.lastHitAt} className="text-meta text-muted" />
          ) : (
            <span className="text-faint">—</span>
          ),
      },
    ],
    [maxHits],
  );

  return (
    <section data-testid="system-eval-limit-hits">
      <SectionCard
        title="性能与 limit.hit 上限撞墙热力榜"
        hint={`近 ${windowDays} 天前端空白视口、WS 断连放弃、自动恢复率与高频上限撞墙 Top 排行`}
        icon={Flame}
        iconTone={limitHitsTop.length > 0 ? "warning" : "info"}
        action={
          <Badge tone={limitHitsTop.length > 0 ? "warning" : "success"} size="sm">
            Top {limitHitsTop.length} 项
          </Badge>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="oc-surface-recessed rounded-xl px-3.5 py-3">
              <div className="text-caption font-medium text-muted">近窗空白视口数</div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <span className="text-lg font-semibold text-fg tabular-nums">
                  {formatInteger(summary.blankViewportCount)}
                </span>
                <Badge tone={summary.blankViewportCount > 0 ? "danger" : "success"} size="sm">
                  {summary.blankViewportCount > 0 ? "需排查" : "零发生"}
                </Badge>
              </div>
            </div>

            <div className="oc-surface-recessed rounded-xl px-3.5 py-3">
              <div className="text-caption font-medium text-muted">WS 断连放弃数</div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <span className="text-lg font-semibold text-fg tabular-nums">
                  {formatInteger(summary.wsDetachedAbandonedCount)}
                </span>
                <Badge
                  tone={summary.wsDetachedAbandonedCount > 0 ? "warning" : "success"}
                  size="sm"
                >
                  {summary.wsDetachedAbandonedCount > 0 ? "关注重连" : "稳定"}
                </Badge>
              </div>
            </div>

            <div className="oc-surface-recessed rounded-xl px-3.5 py-3">
              <div className="text-caption font-medium text-muted">自动恢复率</div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <span className="text-lg font-semibold text-fg tabular-nums">
                  {formatPctValue(summary.autoRecoveryRatePct)}
                </span>
                <Badge
                  tone={
                    summary.autoRecoveryRatePct === null
                      ? "neutral"
                      : summary.autoRecoveryRatePct >= 95
                        ? "success"
                        : summary.autoRecoveryRatePct >= 85
                          ? "warning"
                          : "danger"
                  }
                  size="sm"
                >
                  {summary.autoRecoveryRatePct === null ? "待采集" : "近窗"}
                </Badge>
              </div>
            </div>

            <div className="oc-surface-recessed rounded-xl px-3.5 py-3">
              <div className="text-caption font-medium text-muted">未归类原因数</div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <span className="text-lg font-semibold text-fg tabular-nums">
                  {formatInteger(summary.otherReasonCount)}
                </span>
                <Badge tone={summary.otherReasonCount > 0 ? "warning" : "neutral"} size="sm">
                  other
                </Badge>
              </div>
            </div>
          </div>

          <DataTable
            columns={columns}
            rows={limitHitsTop}
            rowKey={(row) => `${row.limitId}:${row.category}:${row.actionTaken}`}
            emptyTitle="近窗内暂无 limit.hit 上限撞墙记录"
            emptyHint="当前动态配额与硬上限未触发高频限流或截断"
          />
        </div>
      </SectionCard>
    </section>
  );
}

function DataHealthCard(props: {
  label: string;
  value: number | null;
  targetText: string;
  hint: string;
  lowerIsBetter?: boolean;
  goodThreshold: number;
  warnThreshold: number;
}) {
  const { label, value, targetText, hint, lowerIsBetter, goodThreshold, warnThreshold } = props;
  let tone: "success" | "warning" | "danger" | "neutral" = "neutral";
  let statusText = "待采集";
  if (value !== null && Number.isFinite(value)) {
    if (lowerIsBetter) {
      if (value <= goodThreshold) {
        tone = "success";
        statusText = "健康";
      } else if (value <= warnThreshold) {
        tone = "warning";
        statusText = "偏高";
      } else {
        tone = "danger";
        statusText = "告警";
      }
    } else if (value >= goodThreshold) {
      tone = "success";
      statusText = "健康";
    } else if (value >= warnThreshold) {
      tone = "warning";
      statusText = "需关注";
    } else {
      tone = "danger";
      statusText = "不足";
    }
  }

  return (
    <div className="oc-surface-recessed flex flex-col justify-between gap-2.5 rounded-xl p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="text-meta font-medium text-muted">{label}</span>
        <Badge tone={tone} size="sm">
          {statusText}
        </Badge>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xl font-semibold tracking-tight text-fg tabular-nums">
          {formatPctValue(value)}
        </span>
        <span className="text-caption text-faint">{targetText}</span>
      </div>
      <Progress
        value={value ?? 0}
        size="sm"
        tone={tone}
        aria-label={`${label} ${formatPctValue(value)}`}
      />
      <p className="text-caption leading-relaxed text-muted">{hint}</p>
    </div>
  );
}

function DataHealthSection({ dataHealth }: { dataHealth: SystemEvalDataHealth }) {
  return (
    <section data-testid="system-eval-data-health">
      <SectionCard
        title="埋点数据健康"
        hint="评估口径可信度底座：Trace 贯通率、未分类错误率与主脑显式模型一致率"
        icon={Database}
        iconTone="info"
      >
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <DataHealthCard
              label="Trace 贯通率"
              value={dataHealth.traceLinkedPct}
              targetText="目标 ≥ 95%"
              hint="端到端回合事件完整携带 trace_id 的比例，决定排障与归因覆盖面"
              goodThreshold={95}
              warnThreshold={80}
            />
            <DataHealthCard
              label="未分类错误率"
              value={dataHealth.unknownErrorPct}
              targetText="目标 ≤ 2%"
              hint="落入 unknown / other 兜底桶的异常占比，越低说明故障分类越清晰"
              lowerIsBetter
              goodThreshold={2}
              warnThreshold={10}
            />
            <DataHealthCard
              label="主脑显式模型一致率"
              value={dataHealth.explicitModelVerifiedPct}
              targetText="目标 100%"
              hint="实际执行模型与主脑显式声明一致的比例，严防黑盒静默降级"
              goodThreshold={99.5}
              warnThreshold={95}
            />
          </div>

          {dataHealth.notes.length > 0 && (
            <div className="oc-surface-card rounded-xl px-4 py-3">
              <div className="text-caption font-semibold text-muted">采样说明与数据备注</div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-meta text-muted">
                {dataHealth.notes.map((note, idx) => (
                  <li key={`${idx}-${note}`}>{note}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </SectionCard>
    </section>
  );
}

/**
 * 纯展示只读视图：固定 4 块量化评估面板，零配置臃肿，100% 消费语义 Token 与 `.oc-surface-*` 原语。
 */
export function SystemEvalView({
  data,
  windowDays,
  loading,
  refreshing,
  error,
  onWindowDaysChange,
  onRefresh,
  onExportJson,
  pageTitle = "系统量化评估",
  pageDesc = "只读追踪重构前后 12 项黄金指标对照、门禁分级健康、上限撞墙热力榜与埋点数据质量。",
}: SystemEvalViewProps) {
  const windowValue = String(windowDays) as "7" | "30";

  return (
    <div className="space-y-5">
      <PageHeader
        title={pageTitle}
        desc={pageDesc}
        icon={Gauge}
        badge={
          <Badge tone="info" size="sm">
            只读快照 · Schema v{data?.schemaVersion ?? 1}
          </Badge>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="sm"
              value={windowValue}
              onValueChange={(next) =>
                onWindowDaysChange((next === "30" ? 30 : 7) as SystemEvalWindowDays)
              }
              options={WINDOW_OPTIONS}
              disabled={loading && !data}
              aria-label="评估统计时间窗"
            />
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={onRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!data || loading}
              onClick={onExportJson}
            >
              <Download size={14} aria-hidden="true" />
              导出 JSON
            </Button>
          </div>
        }
      />

      {error && (
        <Alert
          tone="danger"
          title="系统量化评估数据加载失败"
          action={
            <Button variant="secondary" size="sm" onClick={onRefresh}>
              重试加载
            </Button>
          }
        >
          {error}
        </Alert>
      )}

      {loading && !data && <LoadingView />}

      {data && (
        <div className="space-y-5">
          <BaselineStrip data={data} />

          <StatCardRow cols={4}>
            <StatCard
              label="已采集指标"
              value={`${formatInteger(data.summary.measuredCount)} / ${formatInteger(
                data.summary.measuredCount + data.summary.b0PendingCount,
              )}`}
              hint={`B0 待采 ${formatInteger(data.summary.b0PendingCount)} 项`}
              icon={CheckCircle2}
              tone="accent"
            />
            <StatCard
              label="越线 / 预警"
              value={`${formatInteger(data.summary.breachCount)} / ${formatInteger(
                data.summary.warnCount,
              )}`}
              hint={
                data.summary.breachCount > 0
                  ? "存在硬越线指标，请核查处置动作"
                  : data.summary.warnCount > 0
                    ? "存在趋势预警指标"
                    : "已测指标全部在阈值内"
              }
              icon={AlertTriangle}
              tone={
                data.summary.breachCount > 0
                  ? "danger"
                  : data.summary.warnCount > 0
                    ? "warning"
                    : "success"
              }
            />
            <StatCard
              label={`近 ${data.windowDays} 天回合样本`}
              value={formatInteger(data.summary.turnCountWindow)}
              hint={`未归类原因 ${formatInteger(data.summary.otherReasonCount)} 次`}
              icon={Activity}
              tone="info"
            />
            <StatCard
              label="自动恢复率"
              value={formatPctValue(data.summary.autoRecoveryRatePct)}
              hint={`空白视口 ${formatInteger(data.summary.blankViewportCount)} · WS 放弃 ${formatInteger(data.summary.wsDetachedAbandonedCount)}`}
              icon={ShieldCheck}
              tone={
                data.summary.autoRecoveryRatePct === null
                  ? "neutral"
                  : data.summary.autoRecoveryRatePct >= 95
                    ? "success"
                    : data.summary.autoRecoveryRatePct >= 85
                      ? "warning"
                      : "danger"
              }
            />
          </StatCardRow>

          <ScorecardSection metrics={data.metrics} summary={data.summary} />

          <GateHealthSection gateHealth={data.gateHealth} />

          <LimitHitsSection
            summary={data.summary}
            limitHitsTop={data.limitHitsTop}
            windowDays={data.windowDays}
          />

          <DataHealthSection dataHealth={data.dataHealth} />
        </div>
      )}
    </div>
  );
}
