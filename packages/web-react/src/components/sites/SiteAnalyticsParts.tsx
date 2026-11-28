import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  Compass,
  Eye,
  FileText,
  MousePointerClick,
  TrendingUp,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";
import type {
  SiteAnalyticsData,
  SiteAttributionData,
} from "../../lib/sitesApi";
import { Badge } from "../ui";

type SiteEventStat = NonNullable<SiteAnalyticsData["events"]>[number];

export function formatShortDate(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  return `${Number(parts[1])}月${Number(parts[2])}日`;
}

export function formatRate(num: number, den: number): string {
  if (den <= 0 || num <= 0) return "0%";
  const pct = (num / den) * 100;
  return pct >= 10 ? `${pct.toFixed(0)}%` : `${pct.toFixed(1)}%`;
}

type StatMetricCardProps = {
  title: string;
  value: string | number;
  subtitle: string;
  badgeClassName: string;
  icon: ReactNode;
};

function StatMetricCard({
  title,
  value,
  subtitle,
  badgeClassName,
  icon,
}: StatMetricCardProps) {
  return (
    <div className="oc-surface-card flex items-start justify-between gap-3 rounded-xl p-4">
      <div className="min-w-0">
        <p className="text-meta font-medium text-muted">{title}</p>
        <p className="mt-2 text-2xl font-semibold leading-none tracking-tight tabular-nums text-fg">
          {value}
        </p>
        <p className="mt-1.5 text-caption text-faint">{subtitle}</p>
      </div>
      <span className={badgeClassName} aria-hidden="true">
        {icon}
      </span>
    </div>
  );
}

type SiteAnalyticsMetricsGridProps = {
  totals: SiteAnalyticsData["totals"] | undefined;
  initialSkeleton: boolean;
};

export function SiteAnalyticsMetricsGrid({
  totals,
  initialSkeleton,
}: SiteAnalyticsMetricsGridProps) {
  const metricValue = (val: number | undefined) =>
    initialSkeleton ? "—" : (val ?? 0);

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <StatMetricCard
        title="真人独立访客 (UV)"
        value={metricValue(totals?.uniqueVisitors)}
        subtitle="已剔除已知爬虫 UA"
        badgeClassName="oc-icon-badge oc-icon-badge-info size-9 rounded-lg"
        icon={<Users size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="请求数"
        value={metricValue(totals?.requests)}
        subtitle="静态与 API 响应总计"
        badgeClassName="oc-icon-badge oc-icon-badge-accent size-9 rounded-lg"
        icon={<Activity size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="页面浏览量 (PV)"
        value={metricValue(totals?.pageViews)}
        subtitle="真人页面加载次数"
        badgeClassName="oc-icon-badge oc-icon-badge-warning size-9 rounded-lg"
        icon={<Eye size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="爬虫请求数"
        value={metricValue(totals?.botRequests)}
        subtitle="搜索引擎与自动探测"
        badgeClassName="oc-surface-recessed flex size-9 shrink-0 items-center justify-center rounded-lg text-muted"
        icon={<Bot size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="API 错误数"
        value={metricValue(totals?.apiErrors)}
        subtitle="服务端接口 5xx 异常"
        badgeClassName="oc-surface-recessed flex size-9 shrink-0 items-center justify-center rounded-lg text-danger"
        icon={<AlertTriangle size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="自定义埋点事件"
        value={metricValue(totals?.eventCount)}
        subtitle="/__oc_event 触发累计"
        badgeClassName="oc-icon-badge oc-icon-badge-info size-9 rounded-lg"
        icon={<MousePointerClick size={17} strokeWidth={1.75} />}
      />
    </div>
  );
}

type AttributionSlotRowsProps = {
  slug: string;
  slots: NonNullable<SiteAttributionData["bySlot"]>;
};

function AttributionSlotRows({ slug, slots }: AttributionSlotRowsProps) {
  if (slots.length === 0) {
    return (
      <p className="oc-surface-recessed rounded-xl px-3.5 py-3 text-caption text-muted">
        暂未产生分槽位引流记录。在站点页面外跳主站链接上附带{" "}
        <code className="font-mono text-fg">?ref={slug}&amp;from=hero_cta</code>{" "}
        即可自动统计各入口转化率。
      </p>
    );
  }
  const maxSlotClicks = Math.max(1, ...slots.map((item) => item.clicks));
  return (
    <div className="space-y-2 border-t border-border/60 pt-3">
      <p className="text-caption font-medium text-muted">按入口槽位（slot）归因排行</p>
      <div className="space-y-2">
        {slots.map((item) => {
          const widthPct = Math.max(4, Math.round((item.clicks / maxSlotClicks) * 100));
          return (
            <div
              key={item.slot}
              className="oc-surface-recessed space-y-1.5 rounded-xl px-3.5 py-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-body">
                <span className="font-mono text-meta font-medium text-fg">
                  {item.slot || "default"}
                </span>
                <div className="flex items-center gap-3 text-caption tabular-nums text-muted">
                  <span>点击 {item.clicks}</span>
                  <span>注册 {item.signups}</span>
                  <Badge tone="accent" size="sm">
                    {formatRate(item.signups, item.clicks)}
                  </Badge>
                </div>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

type SiteAnalyticsFunnelSectionProps = {
  slug: string;
  attribution: SiteAttributionData | null | undefined;
  initialSkeleton: boolean;
};

export function SiteAnalyticsFunnelSection({
  slug,
  attribution,
  initialSkeleton,
}: SiteAnalyticsFunnelSectionProps) {
  const clicks = attribution?.clicks ?? 0;
  const signups = attribution?.signups ?? 0;
  const activeUsers = attribution?.activeUsers ?? 0;

  return (
    <section
      className="oc-surface-card space-y-4 rounded-2xl p-5"
      aria-label="主站引流转化漏斗"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg"
            aria-hidden="true"
          >
            <TrendingUp size={15} strokeWidth={1.75} />
          </span>
          <div>
            <h3 className="text-section font-semibold text-fg">主站引流转化漏斗</h3>
            <p className="text-caption text-muted">
              追踪访客从当前站点外跳主站后的注册与活跃转化（按 slot 槽位归因）
            </p>
          </div>
        </div>
        <Badge tone="neutral" size="sm" className="font-mono">
          ?ref={slug}&amp;from=&lt;slot&gt;
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <p className="text-caption text-muted">1. 外跳点击</p>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-fg">
            {initialSkeleton ? "—" : clicks}
          </p>
          <p className="mt-1 text-caption text-faint">带站点归因参数点击</p>
        </div>
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-caption text-muted">2. 注册转化</p>
            <Badge tone="info" size="sm">
              点击转化 {formatRate(signups, clicks)}
            </Badge>
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-fg">
            {initialSkeleton ? "—" : signups}
          </p>
          <p className="mt-1 flex items-center gap-1 text-caption text-faint">
            <ArrowRight size={11} aria-hidden="true" />
            新完成主站账号注册
          </p>
        </div>
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-caption text-muted">3. 活跃用户</p>
            <Badge tone="success" size="sm">
              留存激活 {formatRate(activeUsers, signups)}
            </Badge>
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-fg">
            {initialSkeleton ? "—" : activeUsers}
          </p>
          <p className="mt-1 flex items-center gap-1 text-caption text-faint">
            <ArrowRight size={11} aria-hidden="true" />
            注册后产生真实对话/创作
          </p>
        </div>
      </div>

      <AttributionSlotRows slug={slug} slots={attribution?.bySlot ?? []} />
    </section>
  );
}

type RankingEntry = { label: string; count: number };

type RankingCardProps = {
  ariaLabel: string;
  title: string;
  emptyText: string;
  barClassName: string;
  icon: ReactNode;
  items: RankingEntry[];
};

function RankingCard({
  ariaLabel,
  title,
  emptyText,
  barClassName,
  icon,
  items,
}: RankingCardProps) {
  const maxCount = Math.max(1, ...items.map((item) => item.count));
  return (
    <section className="oc-surface-card space-y-3 rounded-2xl p-5" aria-label={ariaLabel}>
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="text-section font-semibold text-fg">{title}</h3>
      </div>
      {items.length === 0 ? (
        <p className="oc-surface-recessed rounded-xl px-3.5 py-5 text-center text-caption text-muted">
          {emptyText}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const widthPct = Math.max(4, Math.round((item.count / maxCount) * 100));
            return (
              <div
                key={item.label}
                className="oc-surface-recessed space-y-1.5 rounded-xl px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-caption text-fg">{item.label}</span>
                  <span className="shrink-0 font-mono text-caption font-medium tabular-nums text-muted">
                    {item.count}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                  <div
                    className={`h-full rounded-full ${barClassName}`}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

type SiteAnalyticsTopRankingsProps = {
  topPaths: Array<{ path: string; count: number }>;
  topReferers: Array<{ referer: string; count: number }>;
};

export function SiteAnalyticsTopRankings({
  topPaths,
  topReferers,
}: SiteAnalyticsTopRankingsProps) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      <RankingCard
        ariaLabel="热门受访路径"
        title="热门受访路径（Top Paths）"
        emptyText="暂无受访路径排行数据"
        barClassName="bg-info"
        icon={<FileText size={15} className="text-muted" aria-hidden="true" />}
        items={topPaths.map((item) => ({ label: item.path, count: item.count }))}
      />
      <RankingCard
        ariaLabel="访问来源"
        title="访问来源（Top Referers）"
        emptyText="暂无外部来源记录（直接打开站点不携带 Referer）"
        barClassName="bg-warning"
        icon={<Compass size={15} className="text-muted" aria-hidden="true" />}
        items={topReferers.map((item) => ({ label: item.referer, count: item.count }))}
      />
    </div>
  );
}

function attachEventKeys(events: SiteEventStat[]) {
  return events.map((ev, i) => ({
    rowKey: `${ev.name}:${ev.slot ?? ""}:${i}`,
    ev,
  }));
}

export function SiteAnalyticsEventsSection({ events }: { events: SiteEventStat[] }) {
  const maxEventCount = Math.max(1, ...events.map((item) => item.count));
  const keyedEvents = attachEventKeys(events);

  return (
    <section
      className="oc-surface-card space-y-3 rounded-2xl p-5"
      aria-label="站内事件埋点排行"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MousePointerClick size={15} className="text-muted" aria-hidden="true" />
          <h3 className="text-section font-semibold text-fg">
            站内事件埋点排行（/__oc_event）
          </h3>
        </div>
        <span className="text-caption text-faint">按事件名与 slot 聚合</span>
      </div>
      {keyedEvents.length === 0 ? (
        <p className="oc-surface-recessed rounded-xl px-3.5 py-5 text-center text-caption text-muted">
          暂无自定义埋点事件。可在「设置 → 平台能力接入代码」一键复制 /__oc_event 埋点调用片段。
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {keyedEvents.map(({ rowKey, ev }) => {
            const widthPct = Math.max(4, Math.round((ev.count / maxEventCount) * 100));
            return (
              <div
                key={rowKey}
                className="oc-surface-recessed space-y-1.5 rounded-xl px-3.5 py-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-mono text-meta font-medium text-fg">
                      {ev.name}
                    </span>
                    {ev.slot && (
                      <Badge tone="accent" size="sm" className="font-mono">
                        {ev.slot}
                      </Badge>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-meta font-semibold tabular-nums text-fg">
                    {ev.count}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                  <div
                    className="h-full rounded-full bg-accent"
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
