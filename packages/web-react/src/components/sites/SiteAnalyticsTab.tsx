import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type SiteAnalyticsData,
  type SiteAttributionData,
  sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { Alert, Badge, Button, SegmentedControl, Skeleton } from "../ui";
import {
  SiteAnalyticsEventsSection,
  SiteAnalyticsFunnelSection,
  SiteAnalyticsMetricsGrid,
  SiteAnalyticsTopRankings,
  formatShortDate,
} from "./SiteAnalyticsParts";

type SeriesPoint = SiteAnalyticsData["series"][number];

function buildAnalyticsChart(series: SeriesPoint[]) {
  const maxRaw = series.reduce(
    (m, p) => Math.max(m, p.requests, p.pageViews, p.uniqueVisitors),
    0,
  );
  const niceMax = Math.max(4, Math.ceil(maxRaw * 1.15));
  const width = 680;
  const height = 220;
  const padL = 36;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;
  const xAt = (i: number) =>
    series.length <= 1 ? padL + innerW / 2 : padL + (i / (series.length - 1)) * innerW;
  const yAt = (val: number) => padT + innerH - (val / niceMax) * innerH;
  const buildPath = (pick: (p: SeriesPoint) => number) =>
    series
      .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(pick(p)).toFixed(1)}`)
      .join(" ");

  const ticks = [
    0,
    Math.round(niceMax * 0.25),
    Math.round(niceMax * 0.5),
    Math.round(niceMax * 0.75),
    niceMax,
  ].map((tick, slot) => ({ key: `tick-${slot}-${tick}`, tick }));
  const xLabelStep = series.length > 10 ? Math.max(1, Math.floor(series.length / 6)) : 1;
  const points = series.map((pt, index) => ({
    pt,
    index,
    x: xAt(index),
    showLabel: index % xLabelStep === 0 || index === series.length - 1,
  }));

  return {
    series,
    points,
    width,
    height,
    padL,
    padR,
    padT,
    innerW,
    innerH,
    ticks,
    yAt,
    requestsPath: buildPath((p) => p.requests),
    pageViewsPath: buildPath((p) => p.pageViews),
    visitorsPath: buildPath((p) => p.uniqueVisitors),
  };
}

type AnalyticsChartModel = ReturnType<typeof buildAnalyticsChart>;

function SiteAnalyticsTrendLegend({ activePoint }: { activePoint: SeriesPoint | null }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted">
      <span className="oc-surface-recessed inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 tabular-nums">
        <svg width="8" height="8" aria-hidden="true" className="shrink-0">
          <circle cx="4" cy="4" r="4" fill="var(--info)" />
        </svg>
        独立访客{activePoint ? ` ${activePoint.uniqueVisitors}` : ""}
      </span>
      <span className="oc-surface-recessed inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 tabular-nums">
        <svg width="8" height="8" aria-hidden="true" className="shrink-0">
          <circle cx="4" cy="4" r="4" fill="var(--accent)" />
        </svg>
        请求数{activePoint ? ` ${activePoint.requests}` : ""}
      </span>
      <span className="oc-surface-recessed inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 tabular-nums">
        <svg width="8" height="8" aria-hidden="true" className="shrink-0">
          <circle cx="4" cy="4" r="4" fill="var(--warning)" />
        </svg>
        页面浏览量{activePoint ? ` ${activePoint.pageViews}` : ""}
      </span>
      {activePoint && activePoint.botRequests !== undefined && (
        <span className="oc-surface-recessed inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 tabular-nums">
          爬虫 {activePoint.botRequests}
        </span>
      )}
      {activePoint && activePoint.apiErrors !== undefined && activePoint.apiErrors > 0 && (
        <Badge tone="danger" size="sm">
          错误 {activePoint.apiErrors}
        </Badge>
      )}
      {activePoint && (
        <span className="oc-badge-craft rounded-full bg-accent-soft px-2.5 py-1 font-medium text-accent">
          {formatShortDate(activePoint.date)}
        </span>
      )}
    </div>
  );
}

function SiteAnalyticsTrendAxes({ chart }: { chart: AnalyticsChartModel }) {
  return (
    <>
      {chart.ticks.map(({ key, tick }) => {
        const y = chart.yAt(tick);
        return (
          <g key={key}>
            <line
              x1={chart.padL}
              x2={chart.width - chart.padR}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeOpacity={0.1}
              strokeDasharray={tick === 0 ? undefined : "3 3"}
            />
            <text
              x={chart.padL - 8}
              y={y + 3}
              textAnchor="end"
              fontSize="11"
              className="fill-muted tabular-nums"
            >
              {tick}
            </text>
          </g>
        );
      })}
    </>
  );
}

function SiteAnalyticsTrendSvg({
  chart,
  onHoverIdx,
}: {
  chart: AnalyticsChartModel;
  onHoverIdx: (idx: number | null) => void;
}) {
  const sliceWidth = chart.innerW / Math.max(chart.series.length, 1);
  return (
    <svg
      viewBox={`0 0 ${chart.width} ${chart.height}`}
      className="h-56 w-full select-none"
      role="img"
      aria-label="站点每日流量趋势图"
      onMouseLeave={() => onHoverIdx(null)}
    >
      <title>站点每日流量趋势图</title>
      <SiteAnalyticsTrendAxes chart={chart} />
      {chart.series.length > 0 && (
        <>
          <path
            d={chart.requestsPath}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={chart.pageViewsPath}
            fill="none"
            stroke="var(--warning)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={chart.visitorsPath}
            fill="none"
            stroke="var(--info)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </>
      )}
      {chart.points.map(({ pt, index, x, showLabel }) => (
        <g key={pt.date}>
          {showLabel && (
            <text
              x={x}
              y={chart.height - 6}
              textAnchor="middle"
              fontSize="10.5"
              className="fill-muted"
            >
              {formatShortDate(pt.date)}
            </text>
          )}
          <rect
            x={x - sliceWidth / 2}
            y={chart.padT}
            width={sliceWidth}
            height={chart.innerH}
            fill="transparent"
            onMouseEnter={() => onHoverIdx(index)}
          />
        </g>
      ))}
    </svg>
  );
}

type SiteAnalyticsTrendCardProps = {
  chart: AnalyticsChartModel;
  activePoint: SeriesPoint | null;
  initialSkeleton: boolean;
  onHoverIdx: (idx: number | null) => void;
};

function SiteAnalyticsTrendCard({
  chart,
  activePoint,
  initialSkeleton,
  onHoverIdx,
}: SiteAnalyticsTrendCardProps) {
  return (
    <div className="oc-surface-card rounded-2xl p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">流量趋势</h3>
          <p className="text-caption text-muted">每日趋势对比</p>
        </div>
        <SiteAnalyticsTrendLegend activePoint={activePoint} />
      </div>
      {initialSkeleton ? (
        <Skeleton className="h-56 w-full rounded-lg" />
      ) : (
        <SiteAnalyticsTrendSvg chart={chart} onHoverIdx={onHoverIdx} />
      )}
    </div>
  );
}

export function SiteAnalyticsTab({
  auth,
  slug,
}: {
  auth: AuthSession;
  slug: string;
}) {
  const [days, setDays] = useState<7 | 30>(30);
  const [data, setData] = useState<SiteAnalyticsData | null>(null);
  const [topAttribution, setTopAttribution] = useState<SiteAttributionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const reqIdRef = useRef(0);

  useEffect(() => {
    slugRef.current = slug;
    setData(null);
    setTopAttribution(null);
    setErr(null);
    setHoverIdx(null);
  }, [slug]);

  const load = useCallback(
    async (winDays: 7 | 30) => {
      const reqSlug = slug;
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setErr(null);
      try {
        const res = await sitesApi.getSiteAnalytics(auth, reqSlug, winDays);
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
        setData(res.analytics);
        setTopAttribution(res.analytics.attribution ?? res.attribution ?? null);
      } catch (e) {
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
        setErr(apiErrorMessage(e, "加载流量分析失败"));
      } finally {
        if (slugRef.current === reqSlug && reqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [auth, slug],
  );

  useEffect(() => {
    void load(days);
  }, [load, days]);

  const chart = useMemo(() => buildAnalyticsChart(data?.series ?? []), [data]);
  const activePoint = hoverIdx !== null ? (chart.series[hoverIdx] ?? null) : null;
  const attribution = data?.attribution ?? topAttribution;
  const initialSkeleton = loading && !data;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">流量与转化概览</h3>
          <p className="text-caption text-muted">
            区分真人独立访客与爬虫流量，追踪接口健康度、站内事件与主站引流漏斗
          </p>
        </div>
        <SegmentedControl<string>
          aria-label="统计周期"
          size="sm"
          value={String(days)}
          onValueChange={(v) => setDays(v === "7" ? 7 : 30)}
          options={[
            { value: "7", label: "7 天" },
            { value: "30", label: "30 天" },
          ]}
        />
      </div>

      <SiteAnalyticsMetricsGrid totals={data?.totals} initialSkeleton={initialSkeleton} />

      {err && (
        <Alert tone="danger">
          <div className="flex items-center justify-between gap-3">
            <span>{err}</span>
            <Button size="sm" variant="secondary" onClick={() => void load(days)}>
              重试
            </Button>
          </div>
        </Alert>
      )}

      <SiteAnalyticsTrendCard
        chart={chart}
        activePoint={activePoint}
        initialSkeleton={initialSkeleton}
        onHoverIdx={setHoverIdx}
      />

      <SiteAnalyticsFunnelSection
        slug={slug}
        attribution={attribution}
        initialSkeleton={initialSkeleton}
      />

      <SiteAnalyticsTopRankings
        topPaths={data?.topPaths ?? []}
        topReferers={data?.topReferers ?? []}
      />

      <SiteAnalyticsEventsSection events={data?.events ?? []} />
    </div>
  );
}
