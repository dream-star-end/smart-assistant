import { AlertTriangle, CheckCircle2, Coins, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AuthEpochStaleError } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  COST_GROUP_BY,
  COST_GROUP_BY_LABEL,
  type CostGroupBy,
  type CostStatsResult,
  type Project,
  formatCostMoneyLine,
  formatCount,
  formatTokenUsage,
  taskboardApi,
  taskboardErrorMessage,
} from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { Badge, Button, Card, EmptyState, Field, Input, ListSkeleton, Select, StatCard } from "../ui";
import { CostCoverageBlock } from "./CostCoverageBlock";

export function getLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim()) return tz.trim();
  } catch {
    // 浏览器环境不支持 Intl resolvedOptions 时兜底
  }
  return "UTC";
}

function localYmdFallback(at: Date): string {
  const yy = at.getFullYear();
  const mm = String(at.getMonth() + 1).padStart(2, "0");
  const dd = String(at.getDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function ymdInZone(at = new Date(), timeZone?: string): string {
  const tz = timeZone ?? getLocalTimeZone();
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  } catch {
    return localYmdFallback(at);
  }
}

export function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const utc = Date.UTC(y, m - 1, d) + delta * 86_400_000;
  const dt = new Date(utc);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function monthStartYmd(ymd: string): string {
  return `${ymd.slice(0, 7)}-01`;
}

export function buildReportProjectOptions(projects: readonly Project[]): Array<{ value: string; label: string }> {
  return projects.map((p) => {
    const baseLabel = p.name || p.key;
    const duplicated =
      Boolean(p.name) && projects.some((other) => other.id !== p.id && other.name === p.name);
    return {
      value: p.id,
      label: duplicated ? `${baseLabel} (${p.key})` : baseLabel,
    };
  });
}

export type QuickRangePresetId = "7d" | "30d" | "month";

export function buildQuickRangePresets(today: string): ReadonlyArray<{
  id: QuickRangePresetId;
  label: string;
  from: string;
  to: string;
}> {
  return [
    { id: "7d", label: "近 7 天", from: addDaysYmd(today, -6), to: today },
    { id: "30d", label: "近 30 天", from: addDaysYmd(today, -29), to: today },
    { id: "month", label: "本月", from: monthStartYmd(today), to: today },
  ];
}

function CostBucketCard({
  bucket,
  developerMode,
}: {
  bucket: CostStatsResult["buckets"][number];
  developerMode: boolean;
}) {
  const isWarning = bucket.coverage === "partial" || bucket.coverage === "unpriced_only";
  const unpricedSuffix =
    bucket.coverage !== "partial" && bucket.unpriced.runCount > 0
      ? ` · ${formatCount(bucket.unpriced.runCount)} 次缺单价`
      : "";
  return (
    <Card
      padding="sm"
      className="oc-surface-card-hover flex flex-col gap-1.5"
      data-testid="cost-bucket"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="min-w-0 truncate text-body font-medium text-fg">{bucket.label}</h4>
        <Badge tone="neutral" size="sm" className="shrink-0 tabular-nums">
          {bucket.runCount} 次执行
        </Badge>
      </div>
      <p className={`text-meta font-medium ${isWarning ? "text-warning" : "text-fg"}`}>
        {formatCostMoneyLine(bucket) ?? "无金额"}
        {unpricedSuffix}
      </p>
      {developerMode && (
        <p className="text-caption tabular-nums text-muted">
          {formatTokenUsage(bucket.tokensIn, bucket.tokensOut)}
        </p>
      )}
    </Card>
  );
}

function CostStatsResults({
  stats,
  developerMode,
}: {
  stats: CostStatsResult;
  developerMode: boolean;
}) {
  return (
    <>
      <Card padding="md" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Coins size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
            <h3 className="text-section font-semibold tracking-tight text-fg">合计</h3>
          </div>
          <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-mono text-caption tabular-nums text-muted">
            {stats.from} → {stats.to} · {stats.totals.runCount} 次执行
          </span>
        </div>
        <CostCoverageBlock totals={stats.totals} />
      </Card>
      {/* 合计之后、分桶之前:先看整体构成再看明细(审计 T-21 ⑤)。 */}
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
        <StatCard
          label="有记录金额的执行"
          value={formatCount(stats.totals.priced.runCount)}
          hint={
            developerMode
              ? formatTokenUsage(stats.totals.priced.tokensIn, stats.totals.priced.tokensOut)
              : "已记入参考费用"
          }
          icon={CheckCircle2}
          tone="success"
        />
        <StatCard
          label="没有单价的执行"
          value={formatCount(stats.totals.unpriced.runCount)}
          hint={
            developerMode
              ? formatTokenUsage(stats.totals.unpriced.tokensIn, stats.totals.unpriced.tokensOut)
              : "未回传单价，仅统计次数"
          }
          icon={AlertTriangle}
          tone={stats.totals.unpriced.runCount > 0 ? "warning" : "neutral"}
        />
      </div>
      {stats.buckets.length === 0 ? (
        <EmptyState
          icon={Coins}
          title="这一组没有明细"
          hint="合计已显示在上方。换分组或放宽筛选可以看到分桶。"
        />
      ) : (
        <div className="flex flex-col gap-2">
          {stats.buckets.map((bucket) => (
            <CostBucketCard key={bucket.key} bucket={bucket} developerMode={developerMode} />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * 成本统计：由 TaskboardView 传入局部活跃看板项目 `projectId` 与项目列表，不再读写全局 `useProjectScope`。
 */
export function CostStatsView({
  auth,
  projectId,
  projects,
  onProjectChange,
}: {
  auth: AuthSession;
  projectId?: string | null;
  projects?: readonly Project[];
  onProjectChange?: (projectId: string) => void;
}) {
  const [developerMode] = useDeveloperMode();
  const scopedProjectId = projectId ?? null;
  const timeZone = useMemo(() => getLocalTimeZone(), []);
  const today = ymdInZone(new Date(), timeZone);
  const rangePresets = useMemo(() => buildQuickRangePresets(today), [today]);
  const projectOptions = useMemo(
    () => (projects ? buildReportProjectOptions(projects) : []),
    [projects],
  );
  const [from, setFrom] = useState(() => addDaysYmd(today, -6));
  const [to, setTo] = useState(today);
  const [groupBy, setGroupBy] = useState<CostGroupBy>("day");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<CostStatsResult | null>(null);
  const rangeInvalid = Boolean(from && to && from > to);

  const load = useCallback(async () => {
    if (!scopedProjectId || rangeInvalid) {
      setLoading(false);
      setError(null);
      if (!scopedProjectId) setStats(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const fresh = await taskboardApi.getCostStats(auth, {
        from,
        to,
        groupBy,
        projectId: scopedProjectId,
        timeZone,
      });
      setStats(fresh);
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return;
      setStats(null);
      setError(taskboardErrorMessage(e, "加载成本统计失败"));
    } finally {
      setLoading(false);
    }
  }, [auth, from, groupBy, rangeInvalid, scopedProjectId, timeZone, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeTimeZone = stats?.timeZone || timeZone;

  return (
    <div
      data-testid="cost-stats"
      className="min-h-0 flex-1 overflow-y-auto"
      aria-busy={loading || undefined}
    >
      <div className="mx-auto flex w-full max-w-[960px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
        <p className="text-caption leading-relaxed text-muted">
          按本地时区（{activeTimeZone}）统计。仅统计任务看板内专家的执行次数与参考费用，不含你在对话里的用量；部分模型不回传单价，参考金额不代表免费。
        </p>
        <div className="flex flex-col gap-3 border-b border-border/60 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <fieldset
              data-testid="cost-range-presets"
              className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
              aria-label="快捷时间范围"
            >
              {rangePresets.map((preset) => {
                const active = from === preset.from && to === preset.to;
                return (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    shape="pill"
                    variant={active ? "accent" : "secondary"}
                    aria-pressed={active}
                    data-testid={`cost-range-preset-${preset.id}`}
                    className="px-3 text-caption [@media(hover:none)]:min-h-11"
                    onClick={() => {
                      setFrom(preset.from);
                      setTo(preset.to);
                    }}
                  >
                    {preset.label}
                  </Button>
                );
              })}
            </fieldset>
            {projectOptions.length > 0 && onProjectChange && (
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-caption text-muted">项目</span>
                <Select
                  data-testid="cost-project-select"
                  aria-label="切换统计项目"
                  inputSize="sm"
                  value={scopedProjectId ?? ""}
                  onValueChange={(nextId) => {
                    if (nextId) onProjectChange(nextId);
                  }}
                  options={projectOptions}
                  className="min-w-[10rem] max-w-[16rem]"
                />
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-end gap-2.5">
            <Field label="从" className="w-auto" error={rangeInvalid ? "起始日不能晚于结束日" : undefined}>
              <Input
                aria-label="成本起始日"
                type="date"
                inputSize="sm"
                value={from}
                max={to || undefined}
                onChange={(e) => setFrom(e.target.value)}
              />
            </Field>
            <Field label="到" className="w-auto">
              <Input
                aria-label="成本结束日"
                type="date"
                inputSize="sm"
                value={to}
                min={from || undefined}
                onChange={(e) => setTo(e.target.value)}
              />
            </Field>
            <Field label="分组" className="min-w-[8rem]">
              <Select
                aria-label="成本分组"
                inputSize="sm"
                value={groupBy}
                onValueChange={(v) => setGroupBy(v as CostGroupBy)}
                options={COST_GROUP_BY.map((k) => ({
                  value: k,
                  label: k === "ticket" ? "按任务" : COST_GROUP_BY_LABEL[k],
                }))}
              />
            </Field>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={loading && !!stats}
              disabled={rangeInvalid || !scopedProjectId}
              onClick={() => void load()}
            >
              <RefreshCw size={14} />
              刷新
            </Button>
          </div>
        </div>
        {!scopedProjectId ? (
          <EmptyState
            icon={Coins}
            title="还没有可用的工作项目"
            hint="请先在任务面板创建或选择一个工作项目后再查看成本。"
          />
        ) : loading && !stats ? (
          <ListSkeleton rows={5} variant="card" />
        ) : error ? (
          <EmptyState
            icon={Coins}
            title="成本统计加载失败"
            hint={error}
            action={
              <Button type="button" variant="secondary" onClick={() => void load()}>
                重试
              </Button>
            }
          />
        ) : !stats ? (
          <EmptyState icon={Coins} title="没有成本数据" hint="换个日期范围或项目再试。" />
        ) : (
          <CostStatsResults stats={stats} developerMode={developerMode} />
        )}
      </div>
    </div>
  );
}
