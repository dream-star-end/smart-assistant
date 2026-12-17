import { useRef } from "react";
import { barConfig, chartNum, donutConfig, lineConfig, useChart } from "../charts";
import type { UsageReport, UsageReportModel, UsageReportWindow, UsageSessionRow } from "../../lib/types";
import { formatReportBucket } from "./labels";

export function appendSessionRows(
  prev: readonly UsageSessionRow[],
  next: readonly UsageSessionRow[],
): UsageSessionRow[] {
  const seen = new Set(prev.map((row) => row.session_id));
  const out = [...prev];
  for (const row of next) {
    if (seen.has(row.session_id)) continue;
    seen.add(row.session_id);
    out.push(row);
  }
  return out;
}

export type DailyReportBucket = {
  bucket: string;
  label: string;
  requests: string;
  credits: string;
};

type RawDailyBucket = {
  bucket?: unknown;
  date?: unknown;
  day?: unknown;
  requests?: unknown;
  credits?: unknown;
};

function toBigIntStr(v: unknown): string {
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(Math.trunc(v));
  return "0";
}

/**
 * 优先消费 `report.series` / `report.buckets`（真实按自然日聚合的每日积分与请求数），
 * 若后端仅返回 `report.trend` 则回落到 `report.trend`（7d/30d 为自然日桶，24h 为小时桶）。
 */
export function extractDailyReportBuckets(
  report: UsageReport | null,
  window: UsageReportWindow,
  now: Date = new Date(),
): { rows: DailyReportBucket[]; isCalendarDaily: boolean; totalBuckets: number } {
  if (!report) return { rows: [], isCalendarDaily: window !== "24h", totalBuckets: 0 };
  const ext = report as UsageReport & {
    series?: readonly RawDailyBucket[];
    buckets?: readonly RawDailyBucket[];
  };
  const explicit =
    Array.isArray(ext.series) && ext.series.length > 0
      ? ext.series
      : Array.isArray(ext.buckets) && ext.buckets.length > 0
        ? ext.buckets
        : null;
  const source: readonly RawDailyBucket[] = explicit ?? report.trend;
  const isCalendarDaily = explicit !== null || window !== "24h";
  const rows: DailyReportBucket[] = [];
  for (const item of source) {
    const rawBucket =
      typeof item.bucket === "string"
        ? item.bucket
        : typeof item.date === "string"
          ? item.date
          : typeof item.day === "string"
            ? item.day
            : "";
    if (!rawBucket) continue;
    const requests = toBigIntStr(item.requests);
    const credits = toBigIntStr(item.credits);
    if (requests === "0" && credits === "0") continue;
    const label = /^\d{4}-\d{2}-\d{2}$/.test(rawBucket)
      ? formatDayGroupLabel(rawBucket, now)
      : formatReportBucket(rawBucket, window);
    rows.push({ bucket: rawBucket, label, requests, credits });
  }
  rows.reverse();
  return { rows, isCalendarDaily, totalBuckets: source.length };
}

/** 安全求和字符串大数（BigInt 精确，非法项跳过）。 */
export function sumBig(...vals: string[]): string {
  let acc = 0n;
  for (const v of vals) {
    if (/^-?\d+$/.test(v)) {
      try {
        acc += BigInt(v);
      } catch {
        /* best-effort: ignore invalid legacy amount strings */
      }
    }
  }
  return acc.toString();
}

function toLocalDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDayGroupLabel(dateKey: string, now: Date): string {
  const todayKey = toLocalDateKey(now);
  if (dateKey === todayKey) return "今天";
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (dateKey === toLocalDateKey(yesterday)) return "昨天";
  return dateKey;
}

export type DailySessionGroup = {
  dateKey: string;
  label: string;
  totalCredits: string;
  rows: UsageSessionRow[];
};

/**
 * 将会话明细按日期（今天 / 昨天 / YYYY-MM-DD）分组，用于 Manus 2.0 风格的「按日明细」积分历史视图。
 */
export function groupSessionsByDay(
  rows: readonly UsageSessionRow[],
  now: Date = new Date(),
): DailySessionGroup[] {
  const map = new Map<string, UsageSessionRow[]>();
  for (const row of rows) {
    const parsed = new Date(row.last_used_at);
    const key = Number.isNaN(parsed.getTime()) ? "未知日期" : toLocalDateKey(parsed);
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }
  const groups: DailySessionGroup[] = [];
  for (const [dateKey, groupRows] of map.entries()) {
    const totalCredits = sumBig(...groupRows.map((r) => r.billed_credits));
    groups.push({
      dateKey,
      label: dateKey === "未知日期" ? "未知日期" : formatDayGroupLabel(dateKey, now),
      totalCredits,
      rows: groupRows,
    });
  }
  return groups;
}

export function topModelsWithOther(
  models: readonly UsageReportModel[],
  topN = 5,
): { label: string; credits: number }[] {
  const sorted = [...models]
    .map((m) => ({ label: m.model, credits: chartNum(m.credits) }))
    .sort((a, b) => b.credits - a.credits);
  if (sorted.length <= topN) return sorted.filter((s) => s.credits > 0);
  const head = sorted.slice(0, topN);
  const otherSum = sorted.slice(topN).reduce((acc, m) => acc + m.credits, 0);
  const out = head.filter((s) => s.credits > 0);
  if (otherSum > 0) out.push({ label: "其他", credits: otherSum });
  return out;
}

export function useUsageCharts(report: UsageReport | null, window: UsageReportWindow, ready: boolean) {
  const rs = report?.summary ?? null;
  const trendLabels = report ? report.trend.map((p) => formatReportBucket(p.bucket, window)) : [];
  const creditTrend = report ? report.trend.map((p) => chartNum(p.credits)) : [];
  const requestTrend = report ? report.trend.map((p) => chartNum(p.requests)) : [];
  const modelSlices = report ? topModelsWithOther(report.models) : [];
  const windowTokenTotal = rs
    ? sumBig(rs.input_tokens, rs.output_tokens, rs.cache_read_tokens, rs.cache_write_tokens)
    : "0";
  const chartReady = ready && report !== null;
  const creditTrendHasData = creditTrend.some((v) => v > 0);
  const requestTrendHasData = requestTrend.some((v) => v > 0);

  const creditRef = useRef<HTMLCanvasElement>(null);
  const requestRef = useRef<HTMLCanvasElement>(null);
  const modelRef = useRef<HTMLCanvasElement>(null);
  const tokenRef = useRef<HTMLCanvasElement>(null);

  useChart(
    creditRef,
    (theme) =>
      lineConfig(theme, {
        labels: trendLabels,
        series: [{ label: "积分消耗", data: creditTrend, colorToken: "accent", fill: true }],
      }),
    [report, window, chartReady],
  );
  useChart(
    requestRef,
    (theme) =>
      barConfig(theme, {
        labels: trendLabels,
        series: [{ label: "请求次数", data: requestTrend, colorToken: "info" }],
      }),
    [report, window, chartReady],
  );
  useChart(
    modelRef,
    (theme) =>
      donutConfig(theme, {
        labels: modelSlices.map((m) => m.label),
        data: modelSlices.map((m) => m.credits),
        legend: "bottom",
      }),
    [report, window, chartReady],
  );
  useChart(
    tokenRef,
    (theme) =>
      donutConfig(theme, {
        labels: ["输入", "输出", "缓存命中", "缓存写入"],
        data: rs
          ? [
              chartNum(rs.input_tokens),
              chartNum(rs.output_tokens),
              chartNum(rs.cache_read_tokens),
              chartNum(rs.cache_write_tokens),
            ]
          : [],
        colorTokens: ["accent", "info", "success", "warning"],
        legend: "bottom",
      }),
    [report, window, chartReady],
  );

  return {
    rs, trendLabels, creditTrendHasData, requestTrendHasData, creditRef, requestRef, modelRef, tokenRef,
    modelHasData: modelSlices.length > 0, tokenHasData: windowTokenTotal !== "0",
  };
}
