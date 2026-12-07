import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  ChevronDown,
  Compass,
  Eye,
  FileText,
  Layers,
  MousePointerClick,
  Sparkles,
  TrendingUp,
  Users,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type {
  SiteAnalyticsData,
  SiteAttributionData,
  SiteItem,
} from "../../lib/sitesApi";
import { cn } from "../../lib/utils";
import { Badge, Button } from "../ui";
import { type SitePromptTarget, buildSiteAgentPrompt } from "./siteAgentPrompts";

type SiteEventStat = NonNullable<SiteAnalyticsData["events"]>[number];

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
  subtitle?: string;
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
    <div className="oc-surface-card flex items-start justify-between gap-3 rounded-2xl p-4">
      <div className="min-w-0">
        <p className="text-meta font-medium text-muted">{title}</p>
        <p className="mt-2.5 text-2xl font-semibold leading-none tracking-tight tabular-nums text-fg">
          {value}
        </p>
        {subtitle && <p className="mt-1.5 text-caption text-faint">{subtitle}</p>}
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
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <StatMetricCard
        title="独立访客"
        value={metricValue(totals?.uniqueVisitors)}
        badgeClassName="oc-icon-badge oc-icon-badge-info size-9 rounded-lg"
        icon={<Users size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="页面浏览"
        value={metricValue(totals?.pageViews)}
        badgeClassName="oc-icon-badge oc-icon-badge-warning size-9 rounded-lg"
        icon={<Eye size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="总访问次数"
        value={metricValue(totals?.requests)}
        badgeClassName="oc-icon-badge oc-icon-badge-accent size-9 rounded-lg"
        icon={<Activity size={17} strokeWidth={1.75} />}
      />
    </div>
  );
}

function SiteAnalyticsAdvancedMetricsGrid({
  totals,
  initialSkeleton,
}: SiteAnalyticsMetricsGridProps) {
  const metricValue = (val: number | undefined) =>
    initialSkeleton ? "—" : (val ?? 0);

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <StatMetricCard
        title="搜索引擎与爬虫"
        value={metricValue(totals?.botRequests)}
        subtitle="搜索引擎收录与自动抓取"
        badgeClassName="oc-surface-recessed flex size-9 shrink-0 items-center justify-center rounded-lg text-muted"
        icon={<Bot size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="服务异常"
        value={metricValue(totals?.apiErrors)}
        subtitle="服务端接口响应异常次数"
        badgeClassName="oc-surface-recessed flex size-9 shrink-0 items-center justify-center rounded-lg text-danger"
        icon={<AlertTriangle size={17} strokeWidth={1.75} />}
      />
      <StatMetricCard
        title="自定义事件"
        value={metricValue(totals?.eventCount)}
        subtitle="站内触发的统计事件累计"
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
        暂未产生按入口归因的引流记录。在跳转链接上附带{" "}
        <code className="font-mono text-fg">?ref={slug}&amp;from=hero_cta</code>{" "}
        即可自动统计各入口的转化效果。
      </p>
    );
  }
  const maxSlotClicks = Math.max(1, ...slots.map((item) => item.clicks));
  return (
    <div className="space-y-2 border-t border-border/60 pt-3">
      <p className="text-caption font-medium text-muted">按入口归因排行</p>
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
      aria-label="引流转化漏斗"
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
            <h4 className="text-section font-semibold text-fg">引流转化漏斗</h4>
            <p className="text-caption text-muted">
              追踪访客从当前网站跳转后的注册与活跃转化情况
            </p>
          </div>
        </div>
        <Badge tone="neutral" size="sm" className="font-mono">
          ?ref={slug}&amp;from=&lt;入口名&gt;
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <p className="text-caption text-muted">1. 跳转点击</p>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums text-fg">
            {initialSkeleton ? "—" : clicks}
          </p>
          <p className="mt-1 text-caption text-faint">带归因参数的链接点击</p>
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
            完成账号注册的新用户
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
            注册后产生真实对话或创作
          </p>
        </div>
      </div>

      <AttributionSlotRows slug={slug} slots={attribution?.bySlot ?? []} />
    </section>
  );
}

type RankingEntry = { key: string; label: string; badge?: string; count: number };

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
                key={item.key}
                className="oc-surface-recessed space-y-1.5 rounded-xl px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {item.badge ? (
                      <>
                        <span className="text-caption font-medium text-fg">{item.badge}</span>
                        <span className="truncate font-mono text-caption text-faint">
                          {item.label}
                        </span>
                      </>
                    ) : (
                      <span className="truncate font-mono text-caption text-fg">{item.label}</span>
                    )}
                  </div>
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
        ariaLabel="热门页面"
        title="热门页面"
        emptyText="暂无页面访问记录"
        barClassName="bg-info"
        icon={<FileText size={15} className="text-muted" aria-hidden="true" />}
        items={topPaths.map((item) => ({
          key: item.path,
          badge: item.path === "/" ? "首页" : undefined,
          label: item.path,
          count: item.count,
        }))}
      />
      <RankingCard
        ariaLabel="访问来源"
        title="访问来源"
        emptyText="暂无外部来源记录（直接打开网址访问不计入外部来源）"
        barClassName="bg-warning"
        icon={<Compass size={15} className="text-muted" aria-hidden="true" />}
        items={topReferers.map((item) => ({
          key: item.referer,
          label: item.referer,
          count: item.count,
        }))}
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

export function SiteAnalyticsEventsSection({
  events,
  slug,
  site,
  onAskAgent,
}: {
  events: SiteEventStat[];
  slug?: string;
  site?: SiteItem;
  onAskAgent?: (prompt: string) => void;
}) {
  const maxEventCount = Math.max(1, ...events.map((item) => item.count));
  const keyedEvents = attachEventKeys(events);

  return (
    <section
      className="oc-surface-card space-y-3 rounded-2xl p-5"
      aria-label="站内事件排行"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MousePointerClick size={15} className="text-muted" aria-hidden="true" />
          <h4 className="text-section font-semibold text-fg">站内事件排行</h4>
        </div>
        <span className="text-caption text-faint">按事件名称与入口聚合</span>
      </div>
      {keyedEvents.length === 0 ? (
        <div className="oc-surface-recessed flex flex-col items-center gap-3 rounded-xl px-4 py-6 text-center">
          <p className="text-caption text-muted">
            还没有记录到站内行为事件，可以让 AI 自动为关键按钮和转化入口加上数据统计。
          </p>
          {onAskAgent && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="rounded-full"
              onClick={() =>
                onAskAgent(
                  buildSiteAgentPrompt(
                    fallbackPromptTarget(slug ?? site?.slug ?? "site", site),
                    "add_analytics",
                  ),
                )
              }
            >
              <Sparkles size={14} aria-hidden="true" />
              让 AI 帮我加上数据统计
            </Button>
          )}
        </div>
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

type SiteAnalyticsAdvancedSectionProps = {
  slug: string;
  site?: SiteItem;
  totals: SiteAnalyticsData["totals"] | undefined;
  attribution: SiteAttributionData | null | undefined;
  events: SiteEventStat[];
  initialSkeleton: boolean;
  onAskAgent?: (prompt: string) => void;
};

export function SiteAnalyticsAdvancedSection({
  slug,
  site,
  totals,
  attribution,
  events,
  initialSkeleton,
  onAskAgent,
}: SiteAnalyticsAdvancedSectionProps) {
  const [expanded, setExpanded] = useState(false);

  const botRequests = totals?.botRequests ?? 0;
  const apiErrors = totals?.apiErrors ?? 0;
  const eventCount = totals?.eventCount ?? 0;
  const attributionClicks = attribution?.clicks ?? 0;

  const summaryParts: string[] = [];
  if (botRequests > 0) summaryParts.push(`爬虫 ${botRequests}`);
  if (apiErrors > 0) summaryParts.push(`异常 ${apiErrors}`);
  if (eventCount > 0) summaryParts.push(`事件 ${eventCount}`);
  if (attributionClicks > 0) summaryParts.push(`引流 ${attributionClicks}`);

  const hasNonZeroAdvanced = summaryParts.length > 0;

  return (
    <section
      className="oc-surface-card overflow-hidden rounded-2xl"
      aria-label="更多数据与引流分析"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-hover/40 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span className="oc-icon-badge size-8 rounded-lg" aria-hidden="true">
            <Layers size={15} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-section font-semibold text-fg">更多数据与引流分析</h3>
              {!expanded && hasNonZeroAdvanced && (
                <Badge tone="neutral" size="sm" className="tabular-nums">
                  {summaryParts.join(" · ")}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-caption text-muted">
              爬虫流量、接口异常、事件统计与引流转化
            </p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-muted">
          {expanded ? "收起" : "展开查看"}
          <ChevronDown
            size={15}
            aria-hidden="true"
            className={cn("transition-transform duration-150", expanded && "rotate-180")}
          />
        </span>
      </button>

      {expanded && (
        <div className="space-y-4 border-t border-border/70 bg-bg/40 p-5">
          <SiteAnalyticsAdvancedMetricsGrid
            totals={totals}
            initialSkeleton={initialSkeleton}
          />
          <SiteAnalyticsFunnelSection
            slug={slug}
            attribution={attribution}
            initialSkeleton={initialSkeleton}
          />
          <SiteAnalyticsEventsSection
            events={events}
            slug={slug}
            site={site}
            onAskAgent={onAskAgent}
          />
        </div>
      )}
    </section>
  );
}
