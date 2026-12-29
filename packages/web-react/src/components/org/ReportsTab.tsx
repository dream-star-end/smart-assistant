import { Download, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { barConfig, ChartCard, chartNum, useChart } from "../charts";
import { api } from "../../lib/api";
import { budgetView } from "../../lib/orgBilling";
import type {
  AuthSession,
  OrgUsageByTeamRow,
  OrgUsageReport,
  OrgUsageTotals,
  OrgUsageTrendPoint,
  OrgUsageWindow,
} from "../../lib/types";
import { cn, formatCompactCount, formatCredits, groupDigits, ratioPct } from "../../lib/utils";
import { StatTile } from "../ui/StatTile";
import { Alert, Button, Progress, SegmentedControl, Spinner, useToast } from "../ui";
import { orgColorVars } from "./module-orgUi";
import { orgErrText } from "./orgShared";

type BreakdownDimension = "members" | "teams" | "models";

const WINDOWS: { value: OrgUsageWindow; label: string }[] = [
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
];

const DIMENSIONS: { value: BreakdownDimension; label: string }[] = [
  { value: "members", label: "按成员" },
  { value: "teams", label: "按部门团队" },
  { value: "models", label: "按模型" },
];

function safeBig(s: string | null | undefined): bigint {
  if (typeof s !== "string" || !/^-?\d+$/.test(s.trim())) return 0n;
  try {
    return BigInt(s.trim());
  } catch {
    return 0n;
  }
}

/** 安全求和字符串大数（BigInt 精确，非法项跳过）。 */
function sumBig(...vals: string[]): string {
  let acc = 0n;
  for (const v of vals) {
    acc += safeBig(v);
  }
  return acc.toString();
}

/** 输入+输出 token（表格紧凑列，与个人版会话口径一致）。 */
function tokIO(t: OrgUsageTotals): string {
  return sumBig(t.input_tokens, t.output_tokens);
}

/**
 * 按扣费降序排序（BigInt 精确，非法项按 0）。导出供单测覆盖大数排序稳定性。
 */
export function sortByCreditsDesc<T extends { credits: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const av = safeBig(a.credits);
    const bv = safeBig(b.credits);
    return av > bv ? -1 : av < bv ? 1 : 0;
  });
}

/** 按团队消耗降序排序（BigInt 精确）。 */
function sortTeamsBySpentDesc(rows: readonly OrgUsageByTeamRow[]): OrgUsageByTeamRow[] {
  return [...rows].sort((a, b) => {
    const av = safeBig(a.spent_credits);
    const bv = safeBig(b.spent_credits);
    return av > bv ? -1 : av < bv ? 1 : 0;
  });
}

/** 趋势序列某字段的最大值（BigInt，字符串大数）。导出供单测。 */
export function trendMax(
  trend: readonly OrgUsageTrendPoint[],
  key: "credits" | "requests",
): string {
  let max = 0n;
  for (const p of trend) {
    const b = safeBig(p[key]);
    if (b > max) max = b;
  }
  return max.toString();
}

/** bucket 时间戳 → 紧凑轴标签。24h 用「HH:00」，其余用「M/D」。非法原样。 */
function fmtBucket(bucket: string, window: OrgUsageWindow): string {
  const d = new Date(bucket);
  if (Number.isNaN(d.getTime())) return bucket;
  if (window === "24h") return `${String(d.getHours()).padStart(2, "0")}:00`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 防 CSV 公式注入并正确转义引号。 */
function csvCell(val: string | number | null | undefined): string {
  const raw = val == null ? "" : String(val);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * 将组织三维用量报告导出为 UTF-8 CSV 文本（纯函数，导出供单测验证）。
 */
export function buildUsageCsv(report: OrgUsageReport, orgName?: string): string {
  const lines: string[] = [];
  const pushRow = (cells: Array<string | number | null | undefined>) => {
    lines.push(cells.map(csvCell).join(","));
  };

  pushRow(["组织名称", orgName || "当前组织", "统计窗口", report.window]);
  pushRow(["总消耗积分", report.summary.credits, "总请求数", report.summary.requests]);
  pushRow([
    "输入 Token",
    report.summary.input_tokens,
    "输出 Token",
    report.summary.output_tokens,
  ]);
  lines.push("");

  pushRow(["维度", "名称", "附属标识", "请求数", "Token（输入+输出）", "消耗积分", "月度预算"]);
  for (const m of sortByCreditsDesc(report.members)) {
    pushRow(["成员", m.display_name || m.email, m.email, m.requests, tokIO(m), m.credits, ""]);
  }
  for (const t of sortTeamsBySpentDesc(report.by_team ?? [])) {
    pushRow([
      "部门团队",
      t.name,
      `${t.member_count}人`,
      String(t.request_count),
      "",
      t.spent_credits,
      t.monthly_budget ?? "不限",
    ]);
  }
  for (const m of sortByCreditsDesc(report.models)) {
    pushRow(["模型", m.model, "", m.requests, tokIO(m), m.credits, ""]);
  }
  lines.push("");

  pushRow(["趋势时间", "请求数", "消耗积分"]);
  for (const p of report.trend) {
    pushRow([p.bucket, p.requests, p.credits]);
  }

  return lines.join("\r\n");
}

function windowDays(w: OrgUsageWindow): bigint {
  return w === "30d" ? 30n : w === "7d" ? 7n : 1n;
}

const TOKEN_PARTS: { key: keyof OrgUsageTotals; label: string; color: string }[] = [
  { key: "input_tokens", label: "输入", color: "bg-accent" },
  { key: "output_tokens", label: "输出", color: "bg-info" },
  { key: "cache_read_tokens", label: "缓存命中", color: "bg-success" },
  { key: "cache_write_tokens", label: "缓存写入", color: "bg-warning" },
];

/**
 * 三维用量与成本洞察：
 * - 24h / 7d / 30d 时间窗切换 + 4 项核心 KPI + 每日趋势条形图 + Token 构成
 * - 「按成员 | 按部门团队 | 按模型」三维明细排行（含占比条与团队预算进度对比）
 * - 纯前端 UTF-8 BOM CSV 导出 + 「让 AI 深度解读本周期用量」联动
 */
export function ReportsTab({
  auth,
  orgName,
  onAskInChat,
}: {
  auth: AuthSession;
  orgName?: string;
  onAskInChat?: (prompt: string) => void;
}) {
  const [window, setWindow] = useState<OrgUsageWindow>("24h");
  const [dimension, setDimension] = useState<BreakdownDimension>("members");
  const [data, setData] = useState<OrgUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const toast = useToast();

  useEffect(() => {
    void reloadTick;
    let alive = true;
    setLoading(true);
    setErr(null);
    setData(null);
    api
      .getOrgUsage(auth, window)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载组织报表失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, window, reloadTick]);

  const s = data?.summary;
  const tokenTotal = s
    ? sumBig(s.input_tokens, s.output_tokens, s.cache_read_tokens, s.cache_write_tokens)
    : "0";
  const members = useMemo(() => (data ? sortByCreditsDesc(data.members) : []), [data]);
  const teams = useMemo(() => (data?.by_team ? sortTeamsBySpentDesc(data.by_team) : []), [data]);
  const models = useMemo(() => (data ? sortByCreditsDesc(data.models) : []), [data]);
  const trend = data?.trend ?? [];
  const trendMetric: "credits" | "requests" =
    trendMax(trend, "credits") !== "0" ? "credits" : "requests";
  const trendPeak = trendMax(trend, trendMetric);
  const trendHasData = trend.length > 0 && trendPeak !== "0";
  const windowLabel = WINDOWS.find((w) => w.value === window)?.label ?? window;

  const activeMemberCount = useMemo(
    () => members.filter((m) => safeBig(m.requests) > 0n || safeBig(m.credits) > 0n).length,
    [members],
  );
  const avgDailyCredits = s ? (safeBig(s.credits) / windowDays(window)).toString() : "0";

  const trendRef = useRef<HTMLCanvasElement>(null);
  useChart(
    trendRef,
    (theme) =>
      barConfig(theme, {
        labels: trend.map((p) => fmtBucket(p.bucket, window)),
        series: [
          {
            label: trendMetric === "credits" ? "扣费" : "请求",
            data: trend.map((p) => chartNum(p[trendMetric])),
            colorToken: "accent",
          },
        ],
      }),
    [data, window],
  );

  function handleExportCsv() {
    if (!data) return;
    try {
      const csv = `\uFEFF${buildUsageCsv(data, orgName)}`;
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().slice(0, 10);
      const a = document.createElement("a");
      a.href = url;
      a.download = `org-usage-${window}-${stamp}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast("已导出 CSV 报表", "success");
    } catch {
      toast("导出报表失败，请重试", "error");
    }
  }

  function handleAskAi() {
    if (!data || !onAskInChat) return;
    const topMember = members[0];
    const topTeam = teams[0];
    const topModel = models[0];
    const summaryLines = [
      `请帮我深度解读组织「${orgName || "当前组织"}」近 ${windowLabel} 的用量与成本结构，并给出预算优化建议：`,
      `- 总消耗积分：${formatCredits(data.summary.credits)} 积分，总请求数：${groupDigits(data.summary.requests)}，活跃成员：${activeMemberCount} 人，日均消耗：${formatCredits(avgDailyCredits)} 积分`,
      `- Token 构成：输入 ${formatCompactCount(data.summary.input_tokens)} / 输出 ${formatCompactCount(data.summary.output_tokens)} / 缓存命中 ${formatCompactCount(data.summary.cache_read_tokens)}`,
      topMember
        ? `- 消耗最高成员：${topMember.display_name || topMember.email}（${formatCredits(topMember.credits)} 积分，${groupDigits(topMember.requests)} 次请求）`
        : null,
      topTeam
        ? `- 消耗最高部门：${topTeam.name}（${formatCredits(topTeam.spent_credits)} 积分${topTeam.monthly_budget ? ` / 月度预算 ${formatCredits(topTeam.monthly_budget)}` : ""}）`
        : null,
      topModel
        ? `- 消耗最高模型：${topModel.model}（${formatCredits(topModel.credits)} 积分）`
        : null,
    ]
      .filter(Boolean)
      .join("\n");
    onAskInChat(summaryLines);
  }

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      {/* 顶栏：时间窗切换 + 导出 CSV + AI 深度解读 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl<OrgUsageWindow>
          aria-label="统计窗口"
          size="sm"
          value={window}
          onValueChange={setWindow}
          options={WINDOWS}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExportCsv}
            disabled={!data || loading}
          >
            <Download size={14} /> 导出 CSV
          </Button>
          {onAskInChat && (
            <Button
              variant="primary"
              size="sm"
              onClick={handleAskAi}
              disabled={!data || loading}
            >
              <Sparkles size={14} /> 让 AI 深度解读本周期用量
            </Button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
          <Spinner /> 加载报表…
        </div>
      ) : err ? (
        <div>
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            重试
          </Button>
        </div>
      ) : !s ? null : (
        <>
          {/* 核心指标统计卡 */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile label="扣费" value={formatCredits(s.credits)} unit="积分" accent />
            <StatTile label="总请求数" value={groupDigits(s.requests)} />
            <StatTile label="活跃成员" value={groupDigits(String(activeMemberCount))} unit="人" />
            <StatTile label="日均消耗" value={formatCredits(avgDailyCredits)} unit="积分/天" />
          </div>

          {/* 每日趋势可视化条形图 */}
          <ChartCard
            title={`趋势 · 按${trendMetric === "credits" ? "扣费" : "请求"}`}
            hint={`近 ${windowLabel}`}
            height={210}
            ariaLabel={`组织${trendMetric === "credits" ? "扣费" : "请求"}趋势，近 ${windowLabel}`}
            dataTable={{
              columns: ["时间", trendMetric === "credits" ? "扣费积分" : "请求次数"],
              rows: trend.map((point) => [
                fmtBucket(point.bucket, window),
                trendMetric === "credits"
                  ? `${formatCredits(point.credits)} 积分`
                  : groupDigits(point.requests),
              ]),
              emptyText: "该时段暂无趋势数据。",
            }}
          >
            {trendHasData ? (
              <canvas ref={trendRef} />
            ) : (
              <div className="flex h-full items-center justify-center text-meta text-faint">
                该时段暂无趋势数据。
              </div>
            )}
          </ChartCard>

          {/* Token 构成 */}
          <TokenBreakdownCard summary={s} tokenTotal={tokenTotal} />

          {/* 三维明细排行视图：按成员 | 按部门团队 | 按模型 */}
          <div className="oc-surface-card overflow-hidden rounded-xl">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
              <SegmentedControl<BreakdownDimension>
                aria-label="明细维度"
                size="sm"
                value={dimension}
                onValueChange={setDimension}
                options={DIMENSIONS}
              />
              <span className="text-caption tabular-nums text-faint">
                {dimension === "members"
                  ? `共 ${members.length} 位成员`
                  : dimension === "teams"
                    ? `共 ${teams.length} 个团队`
                    : `共 ${models.length} 个模型`}
              </span>
            </div>

            {dimension === "members" && (
              <UsageTableBody
                title="按成员"
                emptyText="该时段暂无成员用量。"
                totalCredits={s.credits}
                rows={members.map((m) => ({
                  key: m.user_id,
                  name: m.display_name || m.email,
                  sub: m.display_name ? m.email : undefined,
                  requests: m.requests,
                  tokens: tokIO(m),
                  credits: m.credits,
                }))}
              />
            )}

            {dimension === "teams" && (
              <TeamUsageTableBody teams={teams} totalCredits={s.credits} />
            )}

            {dimension === "models" && (
              <UsageTableBody
                title="按模型"
                emptyText="该时段暂无模型用量。"
                totalCredits={s.credits}
                rows={models.map((m) => ({
                  key: m.model,
                  name: m.model,
                  requests: m.requests,
                  tokens: tokIO(m),
                  credits: m.credits,
                }))}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function TokenBreakdownCard({
  summary: s,
  tokenTotal,
}: {
  summary: OrgUsageTotals;
  tokenTotal: string;
}) {
  return (
    <div className="oc-surface-card rounded-xl p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-2.5">
        <div>
          <span className="text-section font-semibold normal-case text-fg">Token 构成</span>
          <p className="mt-0.5 text-caption text-faint">
            统计对话输入、AI 回复与上下文缓存复用量（缓存命中可显著节省积分）
          </p>
        </div>
        {tokenTotal !== "0" && (
          <span className="text-caption tabular-nums text-faint">
            共 {formatCompactCount(tokenTotal)}
          </span>
        )}
      </div>
      {tokenTotal === "0" ? (
        <p className="py-2 text-meta text-faint">该时段暂无用量数据。</p>
      ) : (
        <>
          <div
            role="img"
            aria-label={`Token 构成：共 ${formatCompactCount(tokenTotal)}，${TOKEN_PARTS.map((p) => `${p.label} ${formatCompactCount(s[p.key])}`).join("，")}`}
            className="oc-surface-recessed flex h-3 w-full overflow-hidden rounded-full p-0.5"
          >
            {TOKEN_PARTS.map((p) => {
              const pct = ratioPct(s[p.key], tokenTotal);
              if (pct <= 0) return null;
              return (
                <div
                  key={p.key}
                  className={cn("h-full first:rounded-l-full last:rounded-r-full", p.color)}
                  style={{ width: `${pct}%` }}
                  title={`${p.label} ${formatCompactCount(s[p.key])}`}
                />
              );
            })}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {TOKEN_PARTS.map((p) => (
              <div
                key={p.key}
                className="oc-surface-recessed flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-meta"
              >
                <span className={cn("size-2 shrink-0 rounded-xs", p.color)} />
                <span className="truncate text-muted">{p.label}</span>
                <span className="ml-auto font-medium tabular-nums text-fg">
                  {formatCompactCount(s[p.key])}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

type UsageRow = {
  key: string;
  name: string;
  sub?: string;
  requests: string;
  tokens: string;
  credits: string;
};

function UsageTableBody({
  title,
  emptyText,
  totalCredits,
  rows,
}: {
  title: string;
  emptyText: string;
  totalCredits: string;
  rows: UsageRow[];
}) {
  if (rows.length === 0) {
    return <p className="px-4 py-8 text-center text-meta text-faint">{emptyText}</p>;
  }
  return (
    <>
      <p className="px-4 pt-2 text-caption text-faint sm:hidden">表格可左右滑动查看更多</p>
      <section
        aria-label={`${title}用量表，可横向滚动`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 横向滚动区必须可由键盘聚焦和滚动。
        tabIndex={0}
        className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <table className="w-full min-w-[30rem] text-meta">
          <thead>
            <tr className="border-b border-border/60 bg-bg/60 text-left text-caption text-faint">
              <th className="px-4 py-2 font-medium">名称</th>
              <th className="w-36 px-3 py-2 font-medium">消耗占比</th>
              <th className="px-3 py-2 text-right font-medium">请求</th>
              <th className="px-3 py-2 text-right font-medium">Token</th>
              <th className="px-4 py-2 text-right font-medium">扣费</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const pct = Math.min(100, Math.max(0, ratioPct(r.credits, totalCredits)));
              return (
                <tr
                  key={r.key}
                  className="border-t border-border/50 transition-colors hover:bg-hover/60"
                >
                  <td className="max-w-[13rem] px-4 py-2.5 pr-2">
                    <span className="block truncate font-medium text-fg">{r.name}</span>
                    {r.sub && <span className="block truncate text-caption text-faint">{r.sub}</span>}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <Progress
                        value={pct}
                        className="h-1.5 flex-1"
                        aria-label={`${r.name} 占比`}
                      />
                      <span className="w-10 shrink-0 text-right text-caption tabular-nums text-muted">
                        {pct.toFixed(1)}%
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                    {groupDigits(r.requests)}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                    {formatCompactCount(r.tokens)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-fg">
                    {formatCredits(r.credits)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}

function TeamUsageTableBody({
  teams,
  totalCredits,
}: {
  teams: OrgUsageByTeamRow[];
  totalCredits: string;
}) {
  if (teams.length === 0) {
    return (
      <p className="px-4 py-8 text-center text-meta text-faint">
        该时段暂无部门团队用量数据。创建团队并分配成员后，即可在此按部门维度对比消耗与预算。
      </p>
    );
  }
  return (
    <>
      <p className="px-4 pt-2 text-caption text-faint sm:hidden">表格可左右滑动查看更多</p>
      <section
        aria-label="按部门团队用量表，可横向滚动"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 横向滚动区必须可由键盘聚焦和滚动。
        tabIndex={0}
        className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <table className="w-full min-w-[32rem] text-meta">
          <thead>
            <tr className="border-b border-border/60 bg-bg/60 text-left text-caption text-faint">
              <th className="px-4 py-2 font-medium">部门 / 团队</th>
              <th className="w-36 px-3 py-2 font-medium">占比 / 预算进度</th>
              <th className="px-3 py-2 text-right font-medium">成员</th>
              <th className="px-3 py-2 text-right font-medium">请求</th>
              <th className="px-4 py-2 text-right font-medium">消耗积分</th>
            </tr>
          </thead>
          <tbody>
            {teams.map((t) => {
              const sharePct = Math.min(100, Math.max(0, ratioPct(t.spent_credits, totalCredits)));
              const bv = budgetView(t.monthly_budget, t.spent_credits);
              const vars = orgColorVars(t.color);
              return (
                <tr
                  key={t.team_id}
                  className="border-t border-border/50 transition-colors hover:bg-hover/60"
                >
                  <td className="max-w-[13rem] px-4 py-2.5 pr-2">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-xs"
                        style={{ backgroundColor: vars.solid }}
                      />
                      <span className="truncate font-medium text-fg">{t.name}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    {bv.hasBudget ? (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center justify-between text-caption tabular-nums">
                          <span className={bv.over ? "text-warning" : "text-muted"}>
                            预算 {Math.round(bv.pct)}%
                          </span>
                          <span className="text-faint">
                            限 {formatCredits(t.monthly_budget ?? "0")}
                          </span>
                        </div>
                        <Progress
                          value={bv.pct}
                          className="h-1.5"
                          aria-label={`${t.name} 预算使用率`}
                        />
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Progress
                          value={sharePct}
                          className="h-1.5 flex-1"
                          aria-label={`${t.name} 消耗占比`}
                        />
                        <span className="w-10 shrink-0 text-right text-caption tabular-nums text-muted">
                          {sharePct.toFixed(1)}%
                        </span>
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                    {t.member_count} 人
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-muted">
                    {groupDigits(String(t.request_count))}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-fg">
                    {formatCredits(t.spent_credits)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}
