/**
 * RoundtableHeaderBar — 去中心化圆桌抽屉顶栏（OCV5-1113 / OCV5-1128 · Clarvy Atelier）。
 *
 * 呈现议题标题、6 态阶段进度条（摸排组局 / 独立盲投 / 交锋辩论 / Carbon 裁判 / 待你拍板 / 已决议）、
 * 周期与轮次徽章（如 `会前摸排` / `周期 1 · 第 2/9 轮`）、累计费用与 Carbon 裁决提示。
 */
import * as RD from "@radix-ui/react-dialog";
import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { AlertTriangle, OctagonX, Scale, Search, X } from "lucide-react";
import { cn } from "../../lib/utils";
import { Badge, Button, IconButton, Spinner } from "../ui";
import { SolarIcon } from "../ui/SolarIcons";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import {
  ROUNDTABLE_STAGE_STEPS,
  formatRoundtableCostUsd,
  roundtableMemberDisplayName,
  roundtableStageMeta,
  roundtableVerdictMeta,
} from "./roundtableUtils";
import { humanizeSwarmModel } from "./swarmUtils";

export type RoundtableHeaderBarProps = {
  snapshot: SwarmSnapshot;
  active: boolean;
  syncStale?: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  mobileSearchOpen: boolean;
  onToggleMobileSearch: () => void;
  confirmAbort: boolean;
  onToggleConfirmAbort: () => void;
  onStopSwarm?: () => void;
  onClose: () => void;
};

export function RoundtableHeaderBar({
  snapshot,
  active,
  syncStale = false,
  search,
  onSearchChange,
  mobileSearchOpen,
  onToggleMobileSearch,
  confirmAbort,
  onToggleConfirmAbort,
  onStopSwarm,
  onClose,
}: RoundtableHeaderBarProps) {
  const meta = snapshot.roundtable;
  const stageInfo = roundtableStageMeta(meta?.stage);
  const isPlanning = meta?.stage === "planning";
  const plannerModelLabel = humanizeSwarmModel(meta?.plannerModel);
  const verdict = roundtableVerdictMeta(meta?.lastVerdict);
  const costLabel = formatRoundtableCostUsd(meta?.totalCostUsd);
  const maxRounds = meta ? Math.max(1, meta.roundsPerCycle * meta.maxCycles) : 9;
  const currentCycle = meta?.cycle ?? 1;
  const currentRound = meta?.round ?? 1;
  const topicTitle = meta?.resolutionTitle || meta?.whiteboard?.topic || snapshot.title || "圆桌讨论";
  const trimmedSearch = search.trim();
  const liveMembers = snapshot.members.filter((m) => m.status !== "killed");
  const failedMembers = liveMembers.filter((m) => Boolean(m.failed));
  const workingCount = active
    ? liveMembers.filter((m) => m.status === "working" && !m.failed).length
    : 0;
  const spokenInRound = new Set(
    snapshot.posts
      .filter((p) => (typeof p.round === "number" && p.round >= 0 ? p.round : 1) === currentRound)
      .map((p) => p.agent.toLowerCase()),
  );
  const spokenCount = liveMembers.filter(
    (m) => !m.failed && spokenInRound.has(m.name.toLowerCase()),
  ).length;

  return (
    <div
      data-testid="roundtable-header-bar"
      className="border-b border-border/80 bg-surface px-3.5 py-2.5 sm:px-4 sm:py-3"
    >
      <div className="flex items-start gap-2.5">
        <span
          data-testid="roundtable-drawer-icon"
          className={cn(
            "oc-icon-badge mt-0.5 size-7 shrink-0 rounded-xl sm:size-8",
            stageInfo.isConcluded
              ? "oc-icon-badge-success"
              : stageInfo.isPaused
                ? "oc-icon-badge-warning"
                : "oc-icon-badge-accent",
          )}
        >
          <SolarIcon name="team" size={16} tone="inherit" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
            <RD.Title className="min-w-0 truncate text-section font-semibold tracking-[-0.015em] text-fg sm:text-title">
              {topicTitle}
            </RD.Title>
            <Badge tone={stageInfo.tone} className="shrink-0" data-testid="roundtable-stage-badge">
              {stageInfo.label}
            </Badge>
            <span
              data-testid="roundtable-cycle-round-badge"
              className="inline-flex shrink-0 items-center rounded-full border border-border bg-bg px-2 py-0.5 font-mono text-micro font-medium text-muted tabular-nums"
            >
              {isPlanning || currentRound === 0
                ? "会前摸排"
                : `周期 ${currentCycle} · 第 ${currentRound}/${maxRounds} 轮`}
            </span>
            {active && isPlanning ? (
              <span
                data-testid="roundtable-header-progress-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-accent-soft/75 px-2 py-0.5 text-micro font-medium text-accent"
              >
                <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent" />
                <span>
                  {plannerModelLabel ? `主模型摸排中 · ${plannerModelLabel}` : "主模型摸排组局中"}
                </span>
              </span>
            ) : active && liveMembers.length > 0 && failedMembers.length < liveMembers.length ? (
              <span
                data-testid="roundtable-header-progress-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg px-2 py-0.5 font-mono text-micro text-muted tabular-nums"
              >
                {workingCount > 0 ? (
                  <>
                    <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent" />
                    <span>思考中 {workingCount}/{liveMembers.length}</span>
                  </>
                ) : (
                  <span>本轮已发言 {spokenCount}/{liveMembers.length}</span>
                )}
              </span>
            ) : null}
            {failedMembers.length > 0 && (
              <span
                data-testid="roundtable-header-failed-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-danger/35 bg-danger-soft px-2 py-0.5 text-micro font-medium text-danger tabular-nums"
                title={failedMembers
                  .map((m) => `${roundtableMemberDisplayName(m)}：${m.lastError?.trim() || "本轮执行异常"}`)
                  .join("\n")}
              >
                <AlertTriangle size={11} aria-hidden />
                <span>{failedMembers.length} 席异常</span>
              </span>
            )}
            {costLabel && (
              <span
                data-testid="roundtable-cost-badge"
                className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-bg px-2 py-0.5 font-mono text-micro text-muted tabular-nums"
                title="本次圆桌累计模型费用估算"
              >
                {costLabel}
              </span>
            )}
            <SwarmElapsedTicker
              startedAt={snapshot.startedAt}
              endedAt={snapshot.updatedAt}
              active={active}
              prefix={active ? undefined : "耗时 "}
              data-testid="roundtable-drawer-elapsed"
              className="hidden shrink-0 font-mono text-micro text-faint tabular-nums sm:inline"
            />
            {syncStale && (
              <span
                data-testid="swarm-sync-reconnecting"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-micro font-medium text-warning"
              >
                <Spinner size={10} />
                同步重连中
              </span>
            )}
          </div>

          {/* 6-stage progress stepper */}
          <div
            data-testid="roundtable-stage-stepper"
            aria-label="圆桌讨论阶段进度"
            className="mt-2 flex flex-wrap items-center gap-1"
          >
            {ROUNDTABLE_STAGE_STEPS.map((step, idx) => {
              const isCurrent = step.stage === stageInfo.stage;
              const isDone = idx < stageInfo.index;
              return (
                <div key={step.stage} className="flex items-center gap-1">
                  <span
                    data-stage={step.stage}
                    data-active={isCurrent ? "true" : undefined}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro transition-colors",
                      isCurrent
                        ? step.stage === "concluded"
                          ? "border-success/35 bg-success-soft font-semibold text-success"
                          : step.stage === "paused_for_user"
                            ? "border-warning/35 bg-warning-soft font-semibold text-warning"
                            : "border-accent/35 bg-accent-soft font-semibold text-accent"
                        : isDone
                          ? "border-border-strong/70 bg-hover/80 text-fg/80"
                          : "border-border/60 bg-bg/50 text-faint",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        isCurrent
                          ? step.stage === "concluded"
                            ? "bg-success"
                            : step.stage === "paused_for_user"
                              ? "bg-warning"
                              : "bg-accent"
                          : isDone
                            ? "bg-fg/55"
                            : "bg-border-strong",
                      )}
                    />
                    <span className="hidden sm:inline">{step.label}</span>
                    <span className="sm:hidden">{step.shortLabel}</span>
                  </span>
                  {idx < ROUNDTABLE_STAGE_STEPS.length - 1 && (
                    <span aria-hidden className="h-px w-2 bg-border-strong/60 sm:w-3" />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right controls: abort + search + close */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {active && onStopSwarm && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="swarm-abort-trigger"
              onClick={onToggleConfirmAbort}
              aria-label="暂停圆桌讨论"
              title="暂停圆桌讨论并保留当前白板"
              className={cn(
                "oc-spring-press min-h-11 min-w-11 shrink-0 text-danger sm:min-h-8 sm:min-w-0",
                confirmAbort && "ring-2 ring-ring",
              )}
            >
              <OctagonX size={13} aria-hidden />
              <span className="hidden sm:inline">暂停圆桌</span>
            </Button>
          )}
          <div className="relative hidden sm:block sm:w-44 lg:w-52">
            <Search
              size={13}
              strokeWidth={1.75}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="搜索发言、@席位或 #序号"
              aria-label="搜索圆桌讨论"
              className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-2.5 text-base text-fg outline-none placeholder:text-sm placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-meta"
            />
          </div>
          <IconButton
            onClick={onToggleMobileSearch}
            aria-label="搜索讨论"
            aria-expanded={mobileSearchOpen}
            data-testid="swarm-mobile-search-toggle"
            shape="square"
            className={cn(
              "oc-spring-press min-h-11 min-w-11 shrink-0 sm:hidden",
              (mobileSearchOpen || Boolean(trimmedSearch)) && "bg-accent-soft text-accent",
            )}
          >
            <Search size={15} strokeWidth={1.75} />
          </IconButton>
          <IconButton
            onClick={onClose}
            aria-label="关闭圆桌看板"
            shape="square"
            className="oc-spring-press min-h-11 min-w-11 shrink-0 sm:size-8 sm:min-h-0 sm:min-w-0"
          >
            <X size={16} strokeWidth={1.75} />
          </IconButton>
        </div>
      </div>

      {/* Carbon Judge verdict / reason strip */}
      {(verdict || meta?.lastJudgeReason) && (
        <div
          data-testid="roundtable-judge-hint"
          className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-bg/70 px-3 py-1.5 text-caption"
        >
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-fg">
            <Scale size={12} aria-hidden className="text-accent" />
            <span>{verdict?.label ?? "Carbon 裁判提示"}</span>
          </span>
          {meta?.lastJudgeReason && (
            <span className="min-w-0 flex-1 truncate text-muted" title={meta.lastJudgeReason}>
              {meta.lastJudgeReason}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
