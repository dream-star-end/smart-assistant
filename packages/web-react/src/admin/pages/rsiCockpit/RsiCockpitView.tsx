import { Activity, CheckCircle2, Clock, FlaskConical, Lock, RefreshCw, ShieldCheck, Sliders } from "lucide-react";
import { useMemo } from "react";
import { Alert, Badge, Button, Card, EmptyState, SegmentedControl, Skeleton, TimeAgo } from "../../../components/ui";
import { type Column, DataTable, PageHeader, SectionCard, StatCard, StatCardRow } from "../../components";
import {
  GUARD_CATEGORY_META,
  HEALTH_STATUS_META,
  PARETO_STATUS_META,
  type RsiCockpitOverviewResponse,
  type RsiCockpitViewProps,
  type RsiEvalCaseView,
  type RsiExamGuardStatusView,
  type RsiHarborHistoryView,
  type RsiParetoPointView,
  type RsiParetoSummaryView,
  type RsiRuntimeEventBusView,
  type RsiTunableKnobView,
  type RsiWindowDays,
  SEVERITY_META,
  formatCostUsd,
  formatInteger,
  formatLatencyMs,
  formatPassRatePct,
  formatPctOrDash,
  shortSha,
} from "./types";

const WINDOW_OPTIONS = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
] as const;

function LoadingView() {
  return (
    <div className="space-y-5" data-testid="rsi-cockpit-loading">
      <StatCardRow cols={4}>
        <StatCard label="RSI 闭环状态" value="—" loading />
        <StatCard label="防改考卷守卫" value="—" loading />
        <StatCard label="事故 → Eval 队列" value="—" loading />
        <StatCard label="Pareto 前沿 / 旋钮" value="—" loading />
      </StatCardRow>
      <Card padding="lg" className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-4 w-72" />
        <Skeleton className="h-40 w-full rounded-lg" />
      </Card>
    </div>
  );
}

function MetaStrip({ data }: { data: RsiCockpitOverviewResponse }) {
  return (
    <div
      data-testid="rsi-cockpit-meta"
      className="oc-surface-recessed flex flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-xl px-4 py-2.5 text-meta text-muted"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">Commit</span>
          <code className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-caption text-fg">
            {shortSha(data.commitSha)}
          </code>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">自动恢复率</span>
          <span className="font-medium text-fg tabular-nums">
            {formatPctOrDash(data.health.autoRecoveryRatePct)}
          </span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">A0 触碰</span>
          <span className="font-medium text-fg tabular-nums">{data.examGuard.a0TouchCount}</span>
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

function ExamGuardSection({ examGuard }: { examGuard: RsiExamGuardStatusView }) {
  return (
    <section data-testid="rsi-exam-guard">
      <SectionCard
        title="防改考卷硬不变量（Exam Tamper Guard）"
        hint="候选提案触碰以下任意红线路径即机械拒收，杜绝刷分与越权"
        icon={Lock}
        iconTone="success"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="success" size="sm">已武装 · {examGuard.ruleCount} 条规则</Badge>
            <Badge tone="info" size="sm">kl-mirror / prod 物理隔离</Badge>
          </div>
        }
      >
        <div className="grid gap-3 md:grid-cols-2">
          {examGuard.rules.map((rule) => {
            const cat = GUARD_CATEGORY_META[rule.category];
            return (
              <div key={rule.id} className="oc-surface-recessed flex flex-col gap-1.5 rounded-lg p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-body font-medium text-fg">{rule.label}</span>
                  <Badge tone={cat.tone} size="sm">{cat.label}</Badge>
                </div>
                <code className="break-all font-mono text-caption text-muted">{rule.scope}</code>
              </div>
            );
          })}
        </div>
      </SectionCard>
    </section>
  );
}

function EvalQueueSection({ queue }: { queue: RsiEvalCaseView[] }) {
  const columns = useMemo<Column<RsiEvalCaseView>[]>(
    () => [
      {
        key: "caseId",
        title: "不可变考题 ID",
        render: (row) => (
          <div className="space-y-0.5">
            <code className="font-mono text-caption font-semibold text-fg">{row.caseId}</code>
            <div className="font-mono text-caption text-faint">#{shortSha(row.frozenHash)}</div>
          </div>
        ),
      },
      {
        key: "signature",
        title: "事故签名（已脱敏）",
        render: (row) => (
          <div className="space-y-0.5">
            <div className="font-mono text-caption font-medium text-fg">{row.code}</div>
            <div className="text-caption text-muted">
              {row.surface} / {row.stage}
              {row.reason ? ` · ${row.reason}` : ""}
            </div>
          </div>
        ),
      },
      {
        key: "severity",
        title: "等级",
        render: (row) => {
          const meta = SEVERITY_META[row.severity];
          return <Badge tone={meta.tone} size="sm">{meta.label}</Badge>;
        },
      },
      {
        key: "occurrences",
        title: "频次 / 均耗",
        render: (row) => (
          <div className="tabular-nums text-meta text-fg">
            {formatInteger(row.occurrences)} 次
            <span className="ml-1.5 text-caption text-muted">({formatLatencyMs(row.avgLatencyMs)})</span>
          </div>
        ),
      },
      {
        key: "lastSeenAt",
        title: "最近出现",
        render: (row) =>
          row.lastSeenAt ? (
            <TimeAgo value={row.lastSeenAt} className="text-caption text-muted" />
          ) : (
            <span className="text-caption text-faint">—</span>
          ),
      },
    ],
    [],
  );

  return (
    <section data-testid="rsi-eval-queue">
      <SectionCard
        title="事故 → Eval 最小复现候选队列"
        hint="来自 product_friction_events 高频失败/放弃模式，严格脱敏并冻结哈希"
        icon={FlaskConical}
        iconTone={queue.length > 0 ? "warning" : "success"}
        action={<Badge tone="neutral" size="sm">{formatInteger(queue.length)} 条候选</Badge>}
      >
        {queue.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title="当前窗口无待转化故障模式"
            hint="一旦捕获高频 failed / abandoned 摩擦事件，将自动脱敏生成不可变复现考题。"
          />
        ) : (
          <DataTable columns={columns} rows={queue} rowKey={(row) => row.caseId} />
        )}
      </SectionCard>
    </section>
  );
}

function ParetoPointCard({ point, recommended }: { point: RsiParetoPointView; recommended: boolean }) {
  const statusMeta = PARETO_STATUS_META[point.status];
  return (
    <div data-testid={`rsi-pareto-card-${point.candidateId}`} className="oc-surface-recessed flex flex-col gap-2 rounded-xl p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-body font-medium text-fg">{point.label}</div>
          <code className="font-mono text-caption text-faint">{point.candidateId}</code>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {recommended && <Badge tone="accent" size="sm">推荐前沿</Badge>}
          <Badge tone={statusMeta.tone} size="sm">{statusMeta.label}</Badge>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2 text-caption">
        <div className="rounded-lg bg-surface px-2.5 py-1.5">
          <div className="text-faint">通过率 ↑</div>
          <div className="font-mono font-semibold text-fg tabular-nums">{formatPassRatePct(point.passRate)}</div>
        </div>
        <div className="rounded-lg bg-surface px-2.5 py-1.5">
          <div className="text-faint">延迟 ↓</div>
          <div className="font-mono font-semibold text-fg tabular-nums">{formatLatencyMs(point.latencyMs)}</div>
        </div>
        <div className="rounded-lg bg-surface px-2.5 py-1.5">
          <div className="text-faint">成本 ↓</div>
          <div className="font-mono font-semibold text-fg tabular-nums">{formatCostUsd(point.costUsd)}</div>
        </div>
      </div>
      {point.dominatedBy && <div className="text-caption text-muted">被 <code className="font-mono">{point.dominatedBy}</code> 严格支配</div>}
      {point.disqualificationReason && <div className="text-caption text-muted">拒收原因：<code className="font-mono">{point.disqualificationReason}</code></div>}
    </div>
  );
}

function ParetoAndKnobsSection({ pareto, knobs }: { pareto: RsiParetoSummaryView; knobs: RsiTunableKnobView[] }) {
  const allPoints = [...pareto.frontier, ...pareto.dominated, ...pareto.disqualified];
  const knobColumns = useMemo<Column<RsiTunableKnobView>[]>(
    () => [
      {
        key: "id",
        title: "LimitRegistry 旋钮 ID",
        render: (row) => (
          <div className="space-y-0.5">
            <code className="font-mono text-caption font-medium text-fg">{row.id}</code>
            <div className="text-caption text-muted">{row.rationale}</div>
          </div>
        ),
      },
      {
        key: "tier",
        title: "分层 / 策略",
        render: (row) => (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={row.tunable ? "accent" : "neutral"} size="sm">{row.tunable ? "可调旋钮" : "固定护栏"}</Badge>
            <code className="font-mono text-caption text-muted">{row.tier}</code>
          </div>
        ),
      },
      {
        key: "values",
        title: "个人版 / 商业版阈值",
        render: (row) => (
          <div className="font-mono text-caption text-fg tabular-nums">
            {formatInteger(row.personalAdminValue)} / {formatInteger(row.commercialTenantValue)}{" "}
            <span className="text-faint">{row.unit}</span>
          </div>
        ),
      },
    ],
    [],
  );

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <section data-testid="rsi-pareto-section">
        <SectionCard
          title="Harbor 零成本重判与 Pareto 前沿对比"
          hint="按 (passRate↑, latencyMs↓, costUsd↓) 机械筛选非支配解，零外部 LLM 开销"
          icon={Activity}
          iconTone="accent"
          action={<Badge tone="neutral" size="sm">前沿 {pareto.frontier.length} · 支配 {pareto.dominated.length} · 拒收 {pareto.disqualified.length}</Badge>}
        >
          {allPoints.length === 0 ? (
            <EmptyState icon={Activity} title="尚无 Harbor 离线重判记录" hint="已就绪零成本 Pareto 选优引擎；接入 Harbor 产物后将在此展示前沿对比卡。" />
          ) : (
            <div className="space-y-2.5">
              {allPoints.map((point) => (
                <ParetoPointCard key={point.candidateId} point={point} recommended={point.candidateId === pareto.recommendedId} />
              ))}
            </div>
          )}
        </SectionCard>
      </section>

      <section data-testid="rsi-knobs-section">
        <SectionCard
          title="LimitRegistry 可调旋钮清单"
          hint="外置 RSI 仅允许在已登记 tunable 旋钮区间内提出调优建议"
          icon={Sliders}
          iconTone="info"
          action={<Badge tone="info" size="sm">可调 {knobs.filter((k) => k.tunable).length} / {knobs.length}</Badge>}
        >
          <DataTable columns={knobColumns} rows={knobs} rowKey={(row) => row.id} />
        </SectionCard>
      </section>
    </div>
  );
}

function HarborRuntimeSection({
  harborHistory,
  eventBus,
}: {
  harborHistory?: RsiHarborHistoryView;
  eventBus?: RsiRuntimeEventBusView;
}) {
  if (!harborHistory && !eventBus) return null;
  const latest = harborHistory?.latest ?? null;
  return (
    <section data-testid="rsi-harbor-runtime">
      <SectionCard
        title="Harbor 后台回放与 RuntimeEventBus 遥测"
        hint="零 LLM 确定性回放产物摘要（SHA-256 寻址）与进程级 OCP-07 事件总线实时计数"
        icon={Activity}
        iconTone="info"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            {harborHistory && (
              <Badge tone="neutral" size="sm">
                已记录 {formatInteger(harborHistory.totalRecorded)} 次回放
              </Badge>
            )}
            {eventBus && (
              <Badge tone="accent" size="sm">
                总线发布 {formatInteger(eventBus.stats.publishedCount)} 次
              </Badge>
            )}
          </div>
        }
      >
        <div className="grid gap-3 md:grid-cols-2">
          <div className="oc-surface-recessed space-y-2 rounded-lg p-3" data-testid="rsi-harbor-latest">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-body font-medium text-fg">最新 Harbor 回放</span>
              {latest ? (
                <Badge tone={latest.degraded ? "warning" : "success"} size="sm">
                  {latest.dryRun ? "Dry-Run 种子" : latest.persisted ? "已落盘 ArtifactStore" : "仅内存"}
                </Badge>
              ) : (
                <Badge tone="neutral" size="sm">待触发</Badge>
              )}
            </div>
            {latest ? (
              <div className="space-y-1 text-caption text-muted">
                <div>
                  运行 ID：<code className="font-mono text-fg">{latest.runId}</code> · 考例{" "}
                  <span className="font-medium text-fg tabular-nums">{formatInteger(latest.evalCaseCount)}</span> · 拦截{" "}
                  <span className="font-medium text-fg tabular-nums">{formatInteger(latest.tamperViolationCount)}</span>
                </div>
                <div className="truncate">
                  产物摘要：<code className="font-mono text-fg">{shortSha(latest.artifactDigest)}</code>
                  {" · "}套件哈希：<code className="font-mono text-fg">{shortSha(latest.evalSuiteHash)}</code>
                </div>
              </div>
            ) : (
              <div className="text-caption text-faint">尚无回放摘要记录</div>
            )}
          </div>

          <div className="oc-surface-recessed space-y-2 rounded-lg p-3" data-testid="rsi-eventbus-stats">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-body font-medium text-fg">OCP-07 运行时事件总线</span>
              <Badge tone="info" size="sm">
                订阅者 {formatInteger(eventBus?.stats.subscriberCount ?? 0)}
              </Badge>
            </div>
            {eventBus ? (
              <div className="space-y-1 text-caption text-muted">
                <div>
                  累计发布：<span className="font-medium text-fg tabular-nums">{formatInteger(eventBus.stats.publishedCount)}</span>
                  {" · "}投递：<span className="font-medium text-fg tabular-nums">{formatInteger(eventBus.stats.deliveredCount)}</span>
                  {" · "}死信：<span className="font-medium text-fg tabular-nums">{formatInteger(eventBus.stats.deadLetterCount)}</span>
                </div>
                <div className="truncate font-mono text-faint">
                  {eventBus.recentActionTriggers.length > 0
                    ? eventBus.recentActionTriggers
                        .slice(-3)
                        .map((t) => `${t.trigger}:${t.subjectId}`)
                        .join(" · ")
                    : "暂无高优动作路由触发"}
                </div>
              </div>
            ) : (
              <div className="text-caption text-faint">当前快照未附带事件总线指标</div>
            )}
          </div>
        </div>
      </SectionCard>
    </section>
  );
}

export function RsiCockpitView({
  data,
  windowDays,
  loading,
  refreshing,
  error,
  onWindowDaysChange,
  onRefresh,
  pageTitle = "RSI 评测闭环",
  pageDesc = "外置事故→Eval 转化队列、防改考卷硬守卫、Harbor 零成本 Pareto 选优与 LimitRegistry 可调旋钮（只读）。",
}: RsiCockpitViewProps) {
  const healthMeta = data ? HEALTH_STATUS_META[data.health.status] : null;
  const tunableCount = data ? data.tunableKnobs.filter((k) => k.tunable).length : 0;

  return (
    <div className="space-y-5">
      <PageHeader
        title={pageTitle}
        desc={pageDesc}
        icon={ShieldCheck}
        badge={<Badge tone="info" size="sm">只读净室 · OCP-08</Badge>}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="sm"
              value={String(windowDays) as "7" | "30"}
              onValueChange={(next) => onWindowDaysChange((next === "30" ? 30 : 7) as RsiWindowDays)}
              options={WINDOW_OPTIONS}
              disabled={loading && !data}
              aria-label="RSI 统计时间窗"
            />
            <Button variant="secondary" size="sm" loading={refreshing} onClick={onRefresh}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      {error && (
        <Alert tone="danger" title="RSI 评测闭环数据加载失败" action={<Button variant="secondary" size="sm" onClick={onRefresh}>重试加载</Button>}>
          {error}
        </Alert>
      )}
      {loading && !data && <LoadingView />}

      {data && healthMeta && (
        <div className="space-y-5" data-testid="rsi-cockpit-content">
          <MetaStrip data={data} />
          {data.health.degraded && data.health.notes.length > 0 && (
            <Alert tone="info" title="数据源已优雅降级">{data.health.notes.join(" · ")}</Alert>
          )}
          <StatCardRow cols={4}>
            <StatCard label="RSI 闭环健康态" value={healthMeta.label} hint={healthMeta.hint} icon={ShieldCheck} tone={healthMeta.tone} />
            <StatCard label="防改考卷守卫" value={`已武装 (${data.examGuard.ruleCount})`} hint="0 A0 触碰 · kl-mirror 隔离" icon={Lock} tone="success" />
            <StatCard
              label="事故 → Eval 队列"
              value={formatInteger(data.health.evalQueueCount)}
              hint={`失败/放弃 ${formatInteger(data.health.failedOrAbandonedCount)} / 总摩擦 ${formatInteger(data.health.totalFrictionEvents)}`}
              icon={FlaskConical}
              tone={data.health.evalQueueCount > 0 ? "warning" : "success"}
            />
            <StatCard
              label="Pareto 前沿 / 可调旋钮"
              value={`${formatInteger(data.pareto.frontier.length)} / ${formatInteger(tunableCount)}`}
              hint={data.pareto.recommendedId ? `推荐前沿：${data.pareto.recommendedId}` : `共 ${formatInteger(data.tunableKnobs.length)} 项 LimitRegistry 规则`}
              icon={Sliders}
              tone="accent"
            />
          </StatCardRow>
          <ExamGuardSection examGuard={data.examGuard} />
          <HarborRuntimeSection harborHistory={data.harborHistory} eventBus={data.eventBus} />
          <EvalQueueSection queue={data.evalQueue} />
          <ParetoAndKnobsSection pareto={data.pareto} knobs={data.tunableKnobs} />
        </div>
      )}
    </div>
  );
}
