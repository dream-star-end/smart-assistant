import { Sparkles, TrendingUp } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type SiteAnalyticsData,
  type SiteAttributionData,
  type SiteItem,
  sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { Alert, Badge, Button, SegmentedControl, Skeleton } from "../ui";
import {
  SiteAnalyticsAdvancedSection,
  SiteAnalyticsMetricsGrid,
  SiteAnalyticsTopRankings,
  formatShortDate,
} from "./SiteAnalyticsParts";
import { type SitePromptTarget, buildSiteAgentPrompt } from "./siteAgentPrompts";

type SeriesPoint = SiteAnalyticsData["series"][number];

function fallbackPromptTarget(slug: string, site?: SiteItem): SitePromptTarget {
  return (
    site ?? {
      title: slug,
      slug,
      url: "",
      customDomain: null,
      customDomainStatus: "none",
      sourceDir: null,
    }
  );
}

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
  const baseY = padT + innerH;
  const xAt = (i: number) =>
    series.length <= 1 ? padL + innerW / 2 : padL + (i / (series.length - 1)) * innerW;
  const yAt = (val: number) => padT + innerH - (val / niceMax) * innerH;
  const buildPath = (pick: (p: SeriesPoint) => number) =>
    series
      .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(pick(p)).toFixed(1)}`)
      .join(" ");
  const buildAreaPath = (pick: (p: SeriesPoint) => number) => {
    if (series.length < 2) return "";
    const line = buildPath(pick);
    const lastX = xAt(series.length - 1).toFixed(1);
    const firstX = xAt(0).toFixed(1);
    return `${line} L${lastX},${baseY.toFixed(1)} L${firstX},${baseY.toFixed(1)} Z`;
  };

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
    baseY,
    ticks,
    yAt,
    requestsPath: buildPath((p) => p.requests),
    requestsAreaPath: buildAreaPath((p) => p.requests),
    pageViewsPath: buildPath((p) => p.pageViews),
    visitorsPath: buildPath((p) => p.uniqueVisitors),
    visitorsAreaPath: buildAreaPath((p) => p.uniqueVisitors),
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
          <circle cx="4" cy="4" r="4" fill="var(--warning)" />
        </svg>
        页面浏览{activePoint ? ` ${activePoint.pageViews}` : ""}
      </span>
      <span className="oc-surface-recessed inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 tabular-nums">
        <svg width="14" height="8" aria-hidden="true" className="shrink-0">
          <line
            x1="0"
            y1="4"
            x2="14"
            y2="4"
            stroke="var(--accent)"
            strokeWidth="2"
            strokeDasharray="3 2"
          />
        </svg>
        总访问{activePoint ? ` ${activePoint.requests}` : ""}
      </span>
      {activePoint && activePoint.apiErrors !== undefined && activePoint.apiErrors > 0 && (
        <Badge tone="danger" size="sm">
          异常 {activePoint.apiErrors}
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
  hoverIdx,
  onHoverIdx,
}: {
  chart: AnalyticsChartModel;
  hoverIdx: number | null;
  onHoverIdx: (idx: number | null) => void;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/:/g, "");
  const visitorsGradId = `site-uv-area-${uid}`;
  const requestsGradId = `site-req-area-${uid}`;
  const sliceWidth = chart.innerW / Math.max(chart.series.length, 1);
  const hoveredPoint = hoverIdx !== null ? (chart.points[hoverIdx] ?? null) : null;

  return (
    <svg
      viewBox={`0 0 ${chart.width} ${chart.height}`}
      className="h-48 w-full select-none sm:h-56"
      role="img"
      aria-label="网站每日访问趋势图"
      onMouseLeave={() => onHoverIdx(null)}
    >
      <title>网站每日访问趋势图</title>
      <defs>
        <linearGradient id={visitorsGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--info)" stopOpacity="0.18" />
          <stop offset="100%" stopColor="var(--info)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={requestsGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.14" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <SiteAnalyticsTrendAxes chart={chart} />
      {chart.series.length > 0 && (
        <>
          {chart.requestsAreaPath && (
            <path d={chart.requestsAreaPath} fill={`url(#${requestsGradId})`} />
          )}
          {chart.visitorsAreaPath && (
            <path d={chart.visitorsAreaPath} fill={`url(#${visitorsGradId})`} />
          )}
          <path
            d={chart.requestsPath}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={1.5}
            strokeOpacity={0.75}
            strokeDasharray="4 3"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={chart.pageViewsPath}
            fill="none"
            stroke="var(--warning)"
            strokeWidth={2.2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={chart.visitorsPath}
            fill="none"
            stroke="var(--info)"
            strokeWidth={2.2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </>
      )}
      {hoveredPoint && (
        <g pointerEvents="none">
          <line
            x1={hoveredPoint.x}
            x2={hoveredPoint.x}
            y1={chart.padT}
            y2={chart.baseY}
            stroke="var(--border-strong)"
            strokeWidth={1.25}
            strokeDasharray="3 3"
          />
          <circle
            cx={hoveredPoint.x}
            cy={chart.yAt(hoveredPoint.pt.requests)}
            r={3.5}
            fill="var(--accent)"
            stroke="var(--surface)"
            strokeWidth={1.5}
          />
          <circle
            cx={hoveredPoint.x}
            cy={chart.yAt(hoveredPoint.pt.pageViews)}
            r={4}
            fill="var(--warning)"
            stroke="var(--surface)"
            strokeWidth={1.5}
          />
          <circle
            cx={hoveredPoint.x}
            cy={chart.yAt(hoveredPoint.pt.uniqueVisitors)}
            r={4.5}
            fill="var(--info)"
            stroke="var(--surface)"
            strokeWidth={1.5}
          />
        </g>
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
            className="cursor-pointer"
            onMouseEnter={() => onHoverIdx(index)}
            onPointerDown={() => onHoverIdx(hoverIdx === index ? null : index)}
          />
        </g>
      ))}
    </svg>
  );
}

type SiteAnalyticsTrendCardProps = {
  days: 7 | 30;
  chart: AnalyticsChartModel;
  hoverIdx: number | null;
  activePoint: SeriesPoint | null;
  initialSkeleton: boolean;
  isEmptyTraffic: boolean;
  onHoverIdx: (idx: number | null) => void;
  onAddAnalyticsWithAi?: () => void;
};

function SiteAnalyticsTrendCard({
  days,
  chart,
  hoverIdx,
  activePoint,
  initialSkeleton,
  isEmptyTraffic,
  onHoverIdx,
  onAddAnalyticsWithAi,
}: SiteAnalyticsTrendCardProps) {
  return (
    <div className="oc-surface-card rounded-2xl p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">每日趋势</h3>
          {!isEmptyTraffic && (
            <p className="text-caption text-muted">悬停或轻点日期查看当日访客与浏览明细</p>
          )}
        </div>
        {!isEmptyTraffic && <SiteAnalyticsTrendLegend activePoint={activePoint} />}
      </div>
      {initialSkeleton ? (
        <Skeleton className="h-48 w-full rounded-lg sm:h-56" />
      ) : isEmptyTraffic ? (
        <div className="oc-surface-recessed flex flex-col items-center justify-center gap-2.5 rounded-xl px-5 py-10 text-center">
          <span className="oc-icon-badge oc-icon-badge-info size-10 rounded-xl" aria-hidden="true">
            <TrendingUp size={18} strokeWidth={1.75} />
          </span>
          <p className="text-body font-medium text-fg">近 {days} 天还没有访客记录</p>
          <p className="max-w-md text-caption text-muted">
            将网站链接分享给朋友或开启搜索引擎收录后，每日访问趋势与热门页面会自动展示在这里。
          </p>
          {onAddAnalyticsWithAi && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-1 rounded-full"
              onClick={onAddAnalyticsWithAi}
            >
              <Sparkles size={14} aria-hidden="true" />
              让 AI 帮我加上数据统计
            </Button>
          )}
        </div>
      ) : (
        <SiteAnalyticsTrendSvg
          chart={chart}
          hoverIdx={hoverIdx}
          onHoverIdx={onHoverIdx}
        />
      )}
    </div>
  );
}

export type SiteAnalyticsTabProps = {
  auth: AuthSession;
  slug: string;
  site?: SiteItem;
  onAskAgent?: (prompt: string) => void;
};

export function SiteAnalyticsTab({
  auth,
  slug,
  site,
  onAskAgent,
}: SiteAnalyticsTabProps) {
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
        setErr(apiErrorMessage(e, "加载访问数据失败"));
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

  const totalTraffic =
    (data?.totals?.requests ?? 0) +
    (data?.totals?.pageViews ?? 0) +
    (data?.totals?.uniqueVisitors ?? 0);
  const seriesHasTraffic =
    data?.series.some((p) => p.requests > 0 || p.pageViews > 0 || p.uniqueVisitors > 0) ?? false;
  const isEmptyTraffic = Boolean(!initialSkeleton && !err && data && totalTraffic === 0 && !seriesHasTraffic);

  const handleAddAnalyticsWithAi = onAskAgent
    ? () => {
        onAskAgent(buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "add_analytics"));
      }
    : undefined;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">访问数据</h3>
          <p className="text-caption text-muted">
            了解访客规模、每日趋势与大家最常浏览的页面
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
        days={days}
        chart={chart}
        hoverIdx={hoverIdx}
        activePoint={activePoint}
        initialSkeleton={initialSkeleton}
        isEmptyTraffic={isEmptyTraffic}
        onHoverIdx={setHoverIdx}
        onAddAnalyticsWithAi={handleAddAnalyticsWithAi}
      />

      <SiteAnalyticsTopRankings
        topPaths={data?.topPaths ?? []}
        topReferers={data?.topReferers ?? []}
      />

      <SiteAnalyticsAdvancedSection
        key={slug}
        slug={slug}
        site={site}
        totals={data?.totals}
        attribution={attribution}
        events={data?.events ?? []}
        initialSkeleton={initialSkeleton}
        onAskAgent={onAskAgent}
      />
    </div>
  );
}
