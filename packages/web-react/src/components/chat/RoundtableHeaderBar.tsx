/**
 * RoundtableHeaderBar — Soft Studio 去中心化圆桌抽屉顶栏（OCV5-1113 / OCV5-1128）。
 *
 * 呈现柔光微渐变顶区、议题标题、轻盈信息胶囊、6 态柔光胶囊进度轨、
 * 累计费用与编辑式 Carbon 裁判引用条。
 */
import * as RD from "@radix-ui/react-dialog";
import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { AlertTriangle, OctagonX, Scale, Search, X } from "lucide-react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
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
import { memberFailureText, humanizeSwarmModel } from "./swarmUtils";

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

function RoundtableStageStepper({
  stageInfo,
}: {
  stageInfo: ReturnType<typeof roundtableStageMeta>;
}) {
  return (
    <div
      data-testid="roundtable-stage-stepper"
      aria-label="圆桌讨论阶段进度"
      className="mt-2.5 flex flex-wrap items-center gap-1"
    >
      {ROUNDTABLE_STAGE_STEPS.map((step, idx) => {
        const isCurrent = step.stage === stageInfo.stage;
        const isDone = idx < stageInfo.index;
        const stepTone =
          step.stage === "concluded"
            ? "success"
            : step.stage === "paused_for_user"
              ? "warning"
              : "accent";
        return (
          <div key={step.stage} className="flex items-center gap-1">
            <span
              data-stage={step.stage}
              data-active={isCurrent ? "true" : undefined}
              data-done={isDone ? "true" : undefined}
              data-tone={isCurrent ? stepTone : undefined}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-micro transition-colors",
                isCurrent
                  ? cn(
                      "oc-studio-tint font-semibold shadow-soft",
                      stepTone === "success"
                        ? "text-success"
                        : stepTone === "warning"
                          ? "text-warning"
                          : "text-accent",
                    )
                  : isDone
                    ? "border border-border-strong/70 bg-hover/80 text-muted"
                    : "oc-studio-well text-faint",
              )}
            >
              <span
                aria-hidden
                data-tone={isCurrent ? stepTone : undefined}
                className={cn(
                  "inline-block size-1.5 shrink-0 rounded-full",
                  isCurrent
                    ? "oc-swarm-live-dot"
                    : isDone
                      ? "bg-fg/45"
                      : "bg-border-strong",
                )}
              />
              <span className="hidden sm:inline">{step.label}</span>
              <span className="sm:hidden">{step.shortLabel}</span>
            </span>
            {idx < ROUNDTABLE_STAGE_STEPS.length - 1 && (
              <span
                aria-hidden
                className={cn(
                  "h-px w-2 shrink-0 sm:w-3",
                  isDone ? "bg-fg/25" : "bg-border-strong/60",
                )}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function RoundtableJudgeHintStrip({
  verdict,
  lastJudgeReason,
  devMode,
}: {
  verdict: ReturnType<typeof roundtableVerdictMeta>;
  lastJudgeReason?: string;
  devMode: boolean;
}) {
  if (!verdict && !lastJudgeReason) return null;
  return (
    <div
      data-testid="roundtable-judge-hint"
      data-tone={verdict?.tone ?? "accent"}
      data-edge="left"
      className="oc-studio-tint mt-2.5 flex flex-wrap items-center gap-2 rounded-lg px-3 py-1.5 text-caption"
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-fg">
        <Scale
          size={12}
          aria-hidden
          className={cn(
            verdict?.tone === "success"
              ? "text-success"
              : verdict?.tone === "warning"
                ? "text-warning"
                : "text-accent",
          )}
        />
        <span>{verdict?.label ?? (devMode ? "Carbon 裁判提示" : "圆桌主持人提示")}</span>
      </span>
      {lastJudgeReason && (
        <span className="min-w-0 flex-1 truncate text-muted" title={lastJudgeReason}>
          {lastJudgeReason}
        </span>
      )}
    </div>
  );
}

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
  const [devMode] = useDeveloperMode();
  const meta = snapshot.roundtable;
  const stageInfo = roundtableStageMeta(meta?.stage, devMode);
  const topTone: "accent" | "success" | "warning" = stageInfo.isConcluded
    ? "success"
    : stageInfo.isPaused
      ? "warning"
      : "accent";
  const isPlanning = meta?.stage === "planning";
  const plannerModelLabel = humanizeSwarmModel(meta?.plannerModel);
  const verdict = roundtableVerdictMeta(meta?.lastVerdict);
  const costLabel = formatRoundtableCostUsd(meta?.totalCostUsd, { developerMode: devMode });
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
      data-tone={topTone}
      className="oc-swarm-studio-top border-b border-border/75 px-3.5 py-3 sm:px-5 sm:py-3.5"
    >
      <div className="flex items-start gap-3">
        <span
          data-testid="roundtable-drawer-icon"
          data-tone={topTone}
          className={cn(
            "oc-icon-badge oc-swarm-studio-orb mt-0.5 size-8 shrink-0 rounded-xl sm:size-9",
            stageInfo.isConcluded
              ? "oc-icon-badge-success"
              : stageInfo.isPaused
                ? "oc-icon-badge-warning"
                : "oc-icon-badge-accent",
          )}
        >
          <SolarIcon name="team" size={17} tone="inherit" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
            <RD.Title className="min-w-0 truncate text-section font-semibold tracking-[-0.015em] text-fg sm:text-title">
              {topicTitle}
            </RD.Title>
            <Badge tone={stageInfo.tone} className="shrink-0 rounded-full" data-testid="roundtable-stage-badge">
              {stageInfo.label}
            </Badge>
            <span
              data-testid="roundtable-cycle-round-badge"
              className="oc-studio-well inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono text-micro font-medium text-muted tabular-nums"
            >
              {isPlanning || currentRound === 0
                ? "会前摸排"
                : `周期 ${currentCycle} · 第 ${currentRound}/${maxRounds} 轮`}
            </span>
            {active && isPlanning ? (
              <span
                data-testid="roundtable-header-progress-badge"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-micro font-medium text-accent"
              >
                <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5" aria-hidden>
                  <span />
                  <span />
                  <span />
                </span>
                <span>
                  {plannerModelLabel ? `主模型摸排中 · ${plannerModelLabel}` : "主模型摸排组局中"}
                </span>
              </span>
            ) : active && liveMembers.length > 0 && failedMembers.length < liveMembers.length ? (
              <span
                data-testid="roundtable-header-progress-badge"
                className="oc-studio-well inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-micro text-muted tabular-nums"
              >
                {workingCount > 0 ? (
                  <>
                    <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5 text-accent" aria-hidden>
                      <span />
                      <span />
                      <span />
                    </span>
                    <span className="font-medium text-fg/85">
                      思考中 {workingCount}/{liveMembers.length}
                    </span>
                  </>
                ) : (
                  <span>本轮已发言 {spokenCount}/{liveMembers.length}</span>
                )}
              </span>
            ) : null}
            {failedMembers.length > 0 && (
              <Badge
                tone="danger"
                size="sm"
                data-testid="roundtable-header-failed-badge"
                className="text-micro"
                title={failedMembers
                  .map((m) => `${roundtableMemberDisplayName(m)}：${memberFailureText(m)}`)
                  .join("\n")}
              >
                <AlertTriangle size={11} aria-hidden />
                <span>{failedMembers.length} 席异常</span>
              </Badge>
            )}
            {costLabel && (
              <span
                data-testid="roundtable-cost-badge"
                className="oc-studio-well inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono text-micro text-muted tabular-nums"
                title="本次圆桌累计消耗估算（按平台积分口径换算，最终以账单为准）"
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

          {/* 6-stage Soft Studio capsule progress stepper */}
          <RoundtableStageStepper stageInfo={stageInfo} />
        </div>

        {/* Right controls: abort + search + close */}
        <div className="flex shrink-0 items-center gap-1.5">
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
                "oc-spring-press min-h-11 min-w-11 shrink-0 rounded-full text-danger sm:min-h-8 sm:min-w-0",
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
              className="oc-field-control oc-studio-well h-8 w-full rounded-full pl-8 pr-3 text-base text-fg outline-none placeholder:text-sm placeholder:text-faint focus:border-accent/45 focus:bg-surface focus:ring-2 focus:ring-accent/15 md:text-meta"
            />
          </div>
          <IconButton
            onClick={onToggleMobileSearch}
            aria-label="搜索讨论"
            aria-expanded={mobileSearchOpen}
            data-testid="swarm-mobile-search-toggle"
            shape="round"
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
            shape="round"
            className="oc-spring-press min-h-11 min-w-11 shrink-0 sm:size-8 sm:min-h-0 sm:min-w-0"
          >
            <X size={16} strokeWidth={1.75} />
          </IconButton>
        </div>
      </div>

      {/* Carbon Judge editorial quote strip */}
      <RoundtableJudgeHintStrip
        verdict={verdict}
        lastJudgeReason={meta?.lastJudgeReason}
        devMode={devMode}
      />
    </div>
  );
}
