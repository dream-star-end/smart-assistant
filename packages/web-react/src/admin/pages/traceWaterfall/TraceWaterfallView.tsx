import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Database,
  FileSearch,
  GitBranch,
  Layers,
  ListTree,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { useMemo } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Skeleton,
} from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  CopyChip,
  KeyValue,
  PageHeader,
  SectionCard,
  StatCard,
  StatCardRow,
  TimeAgo,
} from "../../components";
import {
  STAGE_STATUS_META,
  TAG_KIND_META,
  type TraceCoreInfo,
  type TraceWaterfallData,
  type TraceWaterfallViewProps,
  computeWaterfallLayout,
  formatDurationMs,
  formatLocalTime,
  outcomeTone,
  resolveWaterfallData,
  shortHash,
} from "./types";

function LoadingView() {
  return (
    <div className="space-y-5" data-testid="trace-waterfall-loading">
      <StatCardRow cols={4}>
        <StatCard label="端到端总耗时" value="—" loading />
        <StatCard label="首字可见" value="—" loading />
        <StatCard label="已采集阶段" value="—" loading />
        <StatCard label="调度终态" value="—" loading />
      </StatCardRow>
      <Card padding="lg" className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-4 w-72" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card padding="lg" className="space-y-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-36 w-full rounded-lg" />
        </Card>
        <Card padding="lg" className="space-y-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-36 w-full rounded-lg" />
        </Card>
      </div>
    </div>
  );
}

function TagsSection({ waterfall }: { waterfall: TraceWaterfallData }) {
  return (
    <section data-testid="trace-waterfall-tags">
      <SectionCard
        title="错误与恢复信号"
        hint="仅聚合 turn_dispatches / turn_upstream_performance / agent_audit / product_friction_events 真实记录"
        icon={ShieldCheck}
        iconTone={
          waterfall.tags.some((t) => t.kind === "error")
            ? "danger"
            : waterfall.tags.some((t) => t.kind === "recovery")
              ? "warning"
              : "success"
        }
        action={
          <Badge tone="neutral" size="sm">
            {waterfall.tags.length} 条信号
          </Badge>
        }
      >
        {waterfall.tags.length === 0 ? (
          <p className="text-meta text-muted">
            未关联到异常、冲突或自动恢复事件（仅基础 Trace 记录或运行正常）。
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {waterfall.tags.map((tag, idx) => {
              const meta = TAG_KIND_META[tag.kind];
              return (
                <div
                  key={`${tag.source}-${tag.code}-${idx}`}
                  className="oc-surface-recessed inline-flex flex-wrap items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-meta"
                >
                  <Badge tone={meta.tone} size="sm">
                    {meta.label}
                  </Badge>
                  <code className="font-mono text-caption font-semibold text-fg">{tag.code}</code>
                  <span className="text-muted">{tag.label}</span>
                  <span className="font-mono text-caption text-faint">({tag.source})</span>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </section>
  );
}

function WaterfallTimelineSection({ waterfall }: { waterfall: TraceWaterfallData }) {
  const layout = useMemo(() => computeWaterfallLayout(waterfall), [waterfall]);
  const midTick = layout.scaleMs !== null ? Math.round(layout.scaleMs / 2) : null;

  return (
    <section data-testid="trace-waterfall-timeline">
      <SectionCard
        title="分阶段耗时瀑布"
        hint="缺失起止时间或埋点字段的阶段诚实标为「未采集」，绝不补算或插值造假"
        icon={ListTree}
        iconTone="accent"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="success" size="sm">
              已采集 {waterfall.measuredStageCount}
            </Badge>
            <Badge tone="neutral" size="sm">
              未采集 {waterfall.missingStageCount}
            </Badge>
          </div>
        }
      >
        <div className="space-y-4">
          {/* 时间刻度轴 */}
          <div className="oc-surface-recessed flex items-center justify-between gap-4 rounded-lg px-3.5 py-2 text-caption text-muted tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <Clock size={12.5} aria-hidden="true" />
              <span>起点基准：</span>
              <span className="font-mono text-fg">{formatLocalTime(waterfall.anchorStartAt)}</span>
            </span>
            {layout.scaleMs !== null ? (
              <div className="hidden items-center gap-6 font-mono text-faint sm:flex">
                <span>0 ms</span>
                <span>{formatDurationMs(midTick)}</span>
                <span className="text-fg">{formatDurationMs(layout.scaleMs)}</span>
              </div>
            ) : (
              <span className="text-faint">暂无可绘制的已采集阶段</span>
            )}
          </div>

          {/* 阶段瀑布列表 */}
          <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-surface">
            {waterfall.stages.map((stage) => {
              const stMeta = STAGE_STATUS_META[stage.status];
              const bar = layout.bars[stage.key] ?? { measured: false, leftPct: 0, widthPct: 0 };

              return (
                <div
                  key={stage.key}
                  data-testid={`waterfall-stage-${stage.key}`}
                  data-stage-status={stage.status}
                  className="grid gap-3 px-4 py-3 md:grid-cols-12 md:items-center"
                >
                  {/* 阶段名 + 状态 */}
                  <div className="space-y-1 md:col-span-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-body font-medium text-fg">{stage.label}</span>
                      <Badge tone={stMeta.tone} size="sm">
                        {stMeta.label}
                      </Badge>
                    </div>
                    <div className="font-mono text-caption text-faint">{stage.key}</div>
                  </div>

                  {/* 瀑布条轨道 */}
                  <div className="space-y-1 md:col-span-6">
                    <div className="oc-surface-recessed relative h-3 w-full overflow-hidden rounded-sm">
                      {bar.measured ? (
                        <div
                          data-testid={`waterfall-bar-${stage.key}`}
                          className={cn("absolute top-0 bottom-0 rounded-sm", stMeta.barClass)}
                          style={{
                            left: `${bar.leftPct}%`,
                            width: `${bar.widthPct}%`,
                          }}
                          title={`${stage.label}: ${formatDurationMs(stage.durationMs)}`}
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center">
                          <span className="font-mono text-micro text-faint">未采集</span>
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-caption text-faint">
                      <span className="truncate" title={stage.detail ?? undefined}>
                        {stage.detail ?? "—"}
                      </span>
                      <span className="font-mono">{stage.source}</span>
                    </div>
                  </div>

                  {/* 精确耗时与偏移 */}
                  <div className="flex items-baseline justify-between gap-2 md:col-span-3 md:flex-col md:items-end">
                    <span
                      className={cn(
                        "font-mono text-body font-semibold tabular-nums",
                        stage.durationMs === null ? "text-faint" : "text-fg",
                      )}
                    >
                      {formatDurationMs(stage.durationMs)}
                    </span>
                    <span className="font-mono text-caption text-faint tabular-nums">
                      {stage.offsetMs !== null
                        ? `偏移 +${formatDurationMs(stage.offsetMs)}`
                        : stage.durationMs !== null
                          ? "无时间轴偏移"
                          : "起止时间缺失"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {waterfall.gaps.length > 0 && (
            <Alert tone="info" title="观测字段缺口说明（诚实降级）">
              <div className="flex flex-wrap gap-1.5 pt-1">
                {waterfall.gaps.map((gap) => (
                  <code
                    key={gap}
                    className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-caption text-muted"
                  >
                    {gap}
                  </code>
                ))}
              </div>
            </Alert>
          )}
        </div>
      </SectionCard>
    </section>
  );
}

function MetadataSection({
  trace,
  waterfall,
}: {
  trace: TraceCoreInfo;
  waterfall: TraceWaterfallData;
}) {
  const { metadata } = waterfall;

  return (
    <section
      data-testid="trace-waterfall-metadata"
      className="grid gap-5 lg:grid-cols-2"
    >
      <SectionCard
        title="请求归属与调度详情"
        hint="只读元数据（不含对话正文、提示词或工具原始输入输出）"
        icon={FileSearch}
        iconTone="info"
      >
        <div className="divide-y divide-border/60">
          <KeyValue label="trace_id" value={<CopyChip value={trace.trace_id} />} />
          <KeyValue
            label="用户"
            value={
              <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
                {trace.username ? <span className="text-fg">{trace.username}</span> : null}
                <CopyChip value={trace.user_id} label={`#${trace.user_id}`} />
              </span>
            }
          />
          <KeyValue label="会话 Key" value={<CopyChip value={trace.session_key} />} />
          <KeyValue
            label="Agent / 模型"
            value={
              <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
                <span className="font-mono text-meta text-fg">{trace.agent_id ?? "—"}</span>
                {trace.model ? (
                  <Badge tone="accent" size="sm" className="font-mono">
                    {trace.model}
                  </Badge>
                ) : null}
              </span>
            }
          />
          <KeyValue
            label="dispatch_id"
            value={
              metadata.dispatchId ? (
                <CopyChip value={metadata.dispatchId} />
              ) : (
                <span className="text-faint">未关联</span>
              )
            }
          />
          <KeyValue
            label="计费 / 请求 ID"
            value={
              metadata.billingRequestId || metadata.requestId ? (
                <CopyChip value={metadata.billingRequestId ?? metadata.requestId ?? ""} />
              ) : (
                <span className="text-faint">—</span>
              )
            }
          />
          <KeyValue
            label="调度状态 / 终态"
            value={
              <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-meta">
                <span>{metadata.dispatchStatus ?? "—"}</span>
                {metadata.dispatchOutcome ? (
                  <Badge
                    tone={outcomeTone(metadata.dispatchOutcome, metadata.dispatchStatus)}
                    size="sm"
                  >
                    {metadata.dispatchOutcome}
                  </Badge>
                ) : null}
              </span>
            }
          />
          <KeyValue
            label="创建时间"
            value={
              <span className="tabular-nums">
                <TimeAgo value={trace.created_at} />
              </span>
            }
          />
        </div>
      </SectionCard>

      <SectionCard
        title="版本指纹与运行态遥测"
        hint="控制面 / 容器运行态 / 前端构建版本与采集数据来源"
        icon={GitBranch}
        iconTone="accent"
      >
        <div className="divide-y divide-border/60">
          <KeyValue
            label="控制面版本"
            value={
              <span className="font-mono text-meta text-fg">
                {metadata.controlPlaneRelease ?? "—"}
                {metadata.controlPlaneCommit ? ` @ ${shortHash(metadata.controlPlaneCommit)}` : ""}
              </span>
            }
          />
          <KeyValue
            label="运行态版本"
            value={
              <span className="font-mono text-meta text-fg">
                {metadata.runtimeRelease ?? "—"}
                {metadata.runtimeSourceCommit
                  ? ` @ ${shortHash(metadata.runtimeSourceCommit)}`
                  : ""}
              </span>
            }
          />
          <KeyValue
            label="Boot Hash / Bundle"
            value={
              <span className="font-mono text-meta text-muted">
                {shortHash(metadata.runtimeBootHash)} / {metadata.bundleRev ?? "—"}
              </span>
            }
          />
          <KeyValue
            label="前端构建"
            value={<span className="font-mono text-meta text-fg">{metadata.clientBuild ?? "—"}</span>}
          />
          <KeyValue
            label="运行态工具调用"
            value={
              <span className="font-mono text-meta tabular-nums text-fg">
                {metadata.runtimeToolCalls !== null ? `${metadata.runtimeToolCalls} 次` : "未采集"}
              </span>
            }
          />
          <KeyValue
            label="上游调用 / TTFT"
            value={
              <span className="font-mono text-meta tabular-nums text-fg">
                {metadata.upstreamCalls !== null ? `${metadata.upstreamCalls} 次` : "未采集"}
                {" · "}
                {formatDurationMs(metadata.upstreamTtftMs)}
              </span>
            }
          />
          <KeyValue
            label="物化状态"
            value={
              metadata.materializationStatus ? (
                <Badge
                  tone={
                    metadata.materializationStatus === "complete"
                      ? "success"
                      : metadata.materializationStatus === "failed"
                        ? "danger"
                        : "warning"
                  }
                  size="sm"
                >
                  {metadata.materializationStatus}
                </Badge>
              ) : (
                <span className="text-faint">未采集</span>
              )
            }
          />
          <KeyValue
            label="命中数据源"
            value={
              <div className="flex flex-wrap justify-end gap-1">
                {waterfall.sources.map((src) => (
                  <Badge key={src} tone="neutral" size="sm" className="font-mono">
                    {src}
                  </Badge>
                ))}
              </div>
            }
          />
        </div>
      </SectionCard>
    </section>
  );
}

/**
 * 管理后台「Trace 分阶段瀑布」只读展示视图（V6.2 Wave 1 · Track 3）。
 * 100% 消费 styles.css 语义 Token 与既有 Admin 原语，零硬编码裸色。
 */
export function TraceWaterfallView({
  query,
  activeTraceId,
  data,
  loading,
  notFound,
  error,
  copiedSummary,
  onQueryChange,
  onSubmit,
  onClear,
  onRefresh,
  onCopySummary,
  pageTitle = "Trace 分阶段瀑布",
  pageDesc = "按请求 ID（trace_id）只读反查排队、路由、首字、引擎、工具与落盘耗时瀑布与诊断元数据。",
}: TraceWaterfallViewProps) {
  const waterfall = useMemo(() => (data ? resolveWaterfallData(data) : null), [data]);
  const firstVisibleStage = waterfall?.stages.find((s) => s.key === "first_visible") ?? null;

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit();
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title={pageTitle}
        desc={pageDesc}
        icon={ListTree}
        badge={
          <Badge tone="info" size="sm">
            只读排障 · 零正文暴露
          </Badge>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={!activeTraceId || loading}
              onClick={onRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!data || loading}
              onClick={onCopySummary}
            >
              {copiedSummary ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copiedSummary ? "已复制摘要" : "复制诊断摘要"}
            </Button>
          </div>
        }
      />

      {/* 反查输入条 */}
      <Card padding="md">
        <form
          onSubmit={handleFormSubmit}
          className="flex flex-col gap-3 sm:flex-row sm:items-center"
          role="search"
          aria-label="Trace 反查表单"
        >
          <div className="relative flex-1">
            <Search
              size={15}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <Input
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="输入请求 ID（trace_id，例如 tr_20261216_abcd1234）"
              aria-label="Trace ID 输入框"
              className="pl-9 pr-8 font-mono"
            />
            {query.length > 0 && (
              <button
                type="button"
                onClick={onClear}
                aria-label="清空输入"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-faint hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <Button type="submit" variant="primary" size="md" loading={loading}>
            <Search size={14} aria-hidden="true" />
            反查瀑布
          </Button>
        </form>
        <p className="mt-2 text-caption text-faint">
          支持深链直达：<code className="font-mono text-muted">#tab=traceWaterfall&amp;traceId=&lt;id&gt;</code>
          {" 或 "}
          <code className="font-mono text-muted">#tab=traceWaterfall?traceId=&lt;id&gt;</code>
          （格式：8–128 位字母、数字、下划线或连字符）。
        </p>
      </Card>

      {error && (
        <Alert
          tone="danger"
          title="Trace 反查失败"
          action={
            activeTraceId ? (
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                重试反查
              </Button>
            ) : undefined
          }
        >
          {error}
        </Alert>
      )}

      {notFound && !loading && (
        <Alert tone="warning" title="未找到该 Trace 记录">
          未在 <code className="font-mono">turn_traces</code> 中命中{" "}
          <code className="font-mono font-semibold">{activeTraceId ?? query.trim()}</code>
          。请核对请求 ID 是否完整，或确认该记录是否已超过 90 天留存期。
        </Alert>
      )}

      {loading && <LoadingView />}

      {!loading && !data && !notFound && !error && (
        <Card padding="lg" data-testid="trace-waterfall-empty">
          <EmptyState
            icon={ListTree}
            title="输入请求 ID 反查分阶段耗时瀑布"
            hint="从对话底部复制请求 ID（trace_id）粘贴至上方输入框，即可只读查看队列准入、上游首包、首字可见、引擎执行、工具调用与落盘物化各阶段真实耗时。"
          />
        </Card>
      )}

      {!loading && data && waterfall && (
        <div className="space-y-5" data-testid="trace-waterfall-result">
          <StatCardRow cols={4}>
            <StatCard
              label="端到端总耗时"
              value={formatDurationMs(waterfall.totalDurationMs)}
              hint={
                waterfall.totalDurationMs !== null
                  ? "按真实调度/运行态时间戳计算"
                  : "起止时间戳缺失"
              }
              icon={Clock}
              tone="accent"
            />
            <StatCard
              label="首字可见"
              value={formatDurationMs(firstVisibleStage?.durationMs)}
              hint={
                waterfall.metadata.firstVisibleKind
                  ? `首现类型: ${waterfall.metadata.firstVisibleKind}`
                  : waterfall.metadata.upstreamTtftMs !== null
                    ? `上游 TTFT ${formatDurationMs(waterfall.metadata.upstreamTtftMs)}`
                    : "未采集 first_visible_at"
              }
              icon={Activity}
              tone={firstVisibleStage?.durationMs !== null ? "info" : "neutral"}
            />
            <StatCard
              label="已采集阶段"
              value={`${waterfall.measuredStageCount} / ${waterfall.stages.length}`}
              hint={
                waterfall.missingStageCount > 0
                  ? `未采集 ${waterfall.missingStageCount} 项（已诚实标注）`
                  : "全部 6 阶段均已采集"
              }
              icon={Layers}
              tone={waterfall.measuredStageCount > 0 ? "success" : "neutral"}
            />
            <StatCard
              label="调度终态"
              value={
                waterfall.metadata.dispatchOutcome ??
                waterfall.metadata.dispatchStatus ??
                "仅基础 Trace"
              }
              hint={
                waterfall.metadata.failureCode
                  ? `失败码: ${waterfall.metadata.failureCode}`
                  : waterfall.metadata.attemptNo !== null
                    ? `尝试 #${waterfall.metadata.attemptNo}`
                    : "未关联 turn_dispatches"
              }
              icon={
                waterfall.metadata.failureCode ||
                outcomeTone(
                  waterfall.metadata.dispatchOutcome,
                  waterfall.metadata.dispatchStatus,
                ) === "danger"
                  ? AlertTriangle
                  : Database
              }
              tone={outcomeTone(
                waterfall.metadata.dispatchOutcome,
                waterfall.metadata.dispatchStatus,
              )}
            />
          </StatCardRow>

          <TagsSection waterfall={waterfall} />

          <WaterfallTimelineSection waterfall={waterfall} />

          <MetadataSection trace={data.trace} waterfall={waterfall} />
        </div>
      )}
    </div>
  );
}
