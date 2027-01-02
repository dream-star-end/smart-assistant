import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { ChevronDown, Pencil, Send } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  selectProcessDisclosureTurnState,
  selectProcessRoundCredits,
  sumAssistantCostCredits,
} from "@openclaude/client-core/chat/turnAggregate";
import { STATUS } from "../../lib/ui/statusTone";
import type { DisplayTokenUsage } from "./tokenUsage";
import type { TurnActivityInfo } from "./TurnActivity";
import { assistantReceiptLabel } from "./assistantReceiptLabel";
import { useArtifactInspect } from "../tool/context";
import { ProcessStages } from "./lazyProcessStages";
import { QUIET_TAIL_MS, RUNNING_META_MS, formatElapsed, swarmGapStatus, isSwarmWaitTool, type ProcessLiveStatus } from "./processWaitStatus";
import { ProcessShellSolarIcon } from "./ProcessShellSolarIcon";
import type { ChatMessage } from "../../lib/chat/model";
import type { CardCallbacks } from "./cards";
import { computeStepTimings, stepTimingsSignature } from "../../lib/chat/stepTiming";
import { groupDigits } from "../../lib/utils";
import {
  StepTimingContext,
  activeRunningTools,
  activeToolWaveStart,
  countLabel,
  delegateTitle,
  keepDistinctActivity,
  runningToolPhrase,
  toolChangedFileCount,
  toolStillRunning,
  workSummary,
  type ProcessSection,
} from "./processPresentation";

export * from "./processPresentation";
export type { PhaseKind } from "./phaseTimeline";

/** 兼容历史测试预加载入口（OCV5-1076 移除展开态阶段筛选条与收起态阶段胶囊后为空操作）。 */
export function preloadPhaseTimelineSummary(): Promise<void> {
  return Promise.resolve();
}

function stepLiveStatus(messages: readonly ChatMessage[]): ProcessLiveStatus {
  const work = messages.filter((message) => message.role !== "assistant" && message.role !== "user");
  const runningTool = activeRunningTools(messages).at(-1);
  const latest = runningTool ?? work.at(-1);
  if (!latest) return { text: "", pending: false };
  if (latest.role === "thinking") return { text: "正在思考", pending: true };
  if (latest.role === "plan") {
    return { text: (latest.text || "计划").replace(/\s+/g, " ").trim().slice(0, 48), pending: false };
  }
  if (latest.role === "agent-group" || latest.role === "delegate-progress") {
    return { text: delegateTitle([latest]).slice(0, 48), pending: true };
  }
  if (latest.role === "tool") {
    if (latest.error || latest._isError || latest._errorCode) {
      // The raw miss stays in the expanded card. The live line only says the step did not succeed.
      return { text: "未成功", pending: false };
    }
    if (!latest._completed) {
      return isSwarmWaitTool(latest)
        ? { text: "等待蜂群回复", pending: true, kind: "swarm" }
        : { text: runningToolPhrase(latest), pending: true };
    }
    return { text: assistantReceiptLabel([latest]) ?? "工具执行完成", pending: false };
  }
  return { text: countLabel(latest), pending: false };
}

// ── OCV5-310 时间轴呈现 ──────────────────────────────────────────────────────
// 外壳:一行标题(运行中 = 叠光标志 + 当前动作 + 计时;结束 = 结局 + 工作摘要)。
// 展开:一条竖向时间轴。中途说明是正文;连续的工具步骤收成一行人话摘要(「运行 7 条命令，
// 读取 1 个文件」,同原生 Claude Code);默认不露命令、路径、任务号,点开摘要才逐条列出,每条再
// 点开才看输出。「正在做什么」由外壳标题(动作 + 计时)和当前段节点的运行光晕表达。

function ShellGlyph({ active, outcome }: { active: boolean; outcome: "done" | "stopped" | "failed" }) {
  if (active) {
    return (
      <span aria-hidden data-testid="process-glyph-live" className="flex size-5 shrink-0 items-center justify-center">
        <ProcessShellSolarIcon name="running" size={16} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-testid="process-glyph-done"
      data-outcome={outcome}
      className="flex size-5 shrink-0 items-center justify-center"
    >
      <ProcessShellSolarIcon name={outcome} size={16} />
    </span>
  );
}


/** 1s 一跳的「现在」(统一驱动外壳已耗时与静默/运行计时)。只在有可信时间源时开表,结束即停。 */
function useNowTicker(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [enabled]);
  return now;
}

/** 当前活跃波次里仍在运行的工具中最早的开始时刻(行的 ts = 工具调用到达浏览器的时刻)。不早于本轮起点。 */
function earliestRunningSince(messages: readonly ChatMessage[], turnStartedAt: number | null | undefined): number | null {
  let since: number | null = null;
  for (const message of activeRunningTools(messages)) {
    const ts = message.ts;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) continue;
    if (typeof turnStartedAt === "number" && Number.isFinite(turnStartedAt) && ts < turnStartedAt) continue;
    if (since === null || ts < since) since = ts;
  }
  return since;
}

/** A completed tool's result is the wait boundary, not a later heartbeat.
 * Do not infer a wait while another tool/thinking/delegate row is active. */
function completedToolsSince(messages: readonly ChatMessage[]): number | null {
  if (messages.at(-1)?.role !== "tool") return null;
  if (messages.some((message) => message.role !== "tool" && message.role !== "thinking")) return null;
  const wave = messages.slice(activeToolWaveStart(messages));
  if (wave.length === 0 || wave.some(toolStillRunning)) return null;
  let latest: number | null = null;
  for (const message of wave) {
    if (message.role !== "tool") continue;
    if (message._liveUnit || !Number.isFinite(message.ts) || message.ts <= 0) return null;
    const end = message.completedAt ?? (typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
      ? message.ts + message.durationMs : undefined);
    if (typeof end !== "number" || !Number.isFinite(end) || end < message.ts) return null;
    latest = Math.max(latest ?? end, end);
  }
  return latest;
}

function shellLivePhrase<T>(
  current: ProcessSection<T> | undefined,
  narrativeSettled: boolean,
  swarm: SwarmSnapshot | null | undefined,
  completedSince: number | null,
): ProcessLiveStatus {
  if (!current) return { text: "正在处理", pending: true };
  if (current.narrative && !narrativeSettled) return { text: "正在组织回复", pending: true };
  if (!current.narrative) {
    const status = stepLiveStatus(current.messages);
    if (!status.text) return { text: "正在处理", pending: true };
    if (status.pending) return status;
  }
  return swarmGapStatus(current, swarm, completedSince) ?? { text: "等待模型响应", pending: true };
}


const shellToggleClass =
  "group/shell inline-flex min-h-7 max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left transition-colors duration-150 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [@media(hover:none)]:min-h-11";


export { sumAssistantCostCredits };

/** Phase-A fallback is still waiting for exact tape records to materialize, so
 *  local process steps may be incomplete and must not be reported as final totals. */
export function hasPendingTurnRecords(following: readonly ChatMessage[] | undefined): boolean {
  if (!following || following.length === 0) return false;
  return following.some(
    (message) =>
      message.role === "assistant" &&
      (message._recordsPending === true || message._displayDegradeReason === "records_unpublished"),
  );
}

/** Live header reads the settled total. After refresh, the answer label wins
 * over a copy sitting inside the section, so the same figure is not added twice. */
export function processRoundCredits(input: {
  active: boolean;
  settledCredits?: string | null;
  sectionMessages: readonly ChatMessage[];
  following?: readonly ChatMessage[];
  ownerId?: string;
}): string | null {
  return selectProcessRoundCredits(input);
}

type DisclosureProps<T> = {
  sections: ProcessSection<T>[];
  onFirstTextPaint?: CardCallbacks["onFirstTextPaint"];
  active: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  detailOpen: (key: string) => boolean;
  setDetailOpen: (key: string, open: boolean) => void;
  renderItem: (item: T) => ReactNode;
  keyOf: (item: T) => string;
  messagesOf: (item: T) => ChatMessage[];
  /** Unloaded earlier steps of this same turn. Stays inside the shell. */
  olderSteps?: ReactNode;
  /**
   * 进行中这一轮的活动快照(只在 active 时给)。startedAt 用于计时;lastFrameAt(最近一帧到达浏览器)
   * 只用于「静默多久」:叙述段写完后迟迟没有下一步时挂「等待模型响应」,工具长时间运行时在摘要行旁
   * 显示已运行时长。缺省(历史轮、单测)则都不出现。
   */
  activity?: TurnActivityInfo | null;
  /**
   * OCV5-367 本轮的时间边界:startedAt = 本轮用户消息时刻(首步耗时从这里算),endedAt = 过程之后第一行
   * (本轮回答)的到达时刻(末步没有自身终点时以它收尾);next = 那一行本身。
   * following = 过程之后、下一条用户消息之前的行。结局看其中的终态行,不看 next 单独一行。
   */
  bounds?: { startedAt: number | null; endedAt: number | null; next?: ChatMessage; following?: readonly ChatMessage[] };
  /** The current render segment’s board (its card is outside the folded steps). */
  swarm?: SwarmSnapshot | null;
  /** 一步所在模型调用的 token 用量,只进耗时的悬停说明。 */
  tokenUsageOf?: (item: T) => DisplayTokenUsage | undefined;
};

export function ProcessDisclosure<T>({
  sections,
  onFirstTextPaint,
  active,
  open,
  setOpen,
  detailOpen,
  setDetailOpen,
  renderItem,
  keyOf,
  messagesOf,
  olderSteps,
  activity,
  bounds,
  swarm,
  tokenUsageOf,
}: DisclosureProps<T>) {
  const startedAt = activity?.startedAt ?? null;
  const lastFrameAt = activity?.lastFrameAt ?? null;
  const turnStartedAt = startedAt ?? bounds?.startedAt ?? null;
  const turnEndedAt = bounds?.endedAt ?? null;

  // 缓存已封口前序段（sections[0..-2]）的消息与工具签名，活跃流式帧仅增量拼接末段。
  const sealedCount = Math.max(0, sections.length - 1);
  let sealedPrefixSig = `${sealedCount}`;
  for (let i = 0; i < sealedCount; i += 1) {
    const sec = sections[i]!;
    sealedPrefixSig += `|${sec.key}:${sec.messages.length}:${sec.items.length}`;
    for (let j = 0; j < sec.messages.length; j += 1) {
      const msg = sec.messages[j]!;
      const err = msg.error || msg._isError || msg._errorCode ? 1 : 0;
      sealedPrefixSig += `;${msg.id}:${msg._completed ? 1 : 0}:${err}:${msg.cancelled ? 1 : 0}:${msg.output?.length ?? 0}:${msg.partialJson?.length ?? 0}:${msg._inputRevision ?? 0}:${msg.completedAt ?? ""}:${msg.durationMs ?? ""}`;
    }
  }
  const sealedCacheRef = useRef<{
    sig: string;
    messages: ChatMessage[];
    toolRows: ChatMessage[];
    toolSig: string;
    firstRow: ChatMessage | undefined;
  } | null>(null);
  if (sealedCacheRef.current?.sig !== sealedPrefixSig) {
    const sealedMessages: ChatMessage[] = [];
    const sealedToolRows: ChatMessage[] = [];
    const toolSigParts: string[] = [];
    let firstRow: ChatMessage | undefined;
    for (let i = 0; i < sealedCount; i += 1) {
      const sec = sections[i]!;
      for (let j = 0; j < sec.messages.length; j += 1) {
        sealedMessages.push(sec.messages[j]!);
      }
      for (let j = 0; j < sec.items.length; j += 1) {
        const rows = messagesOf(sec.items[j]!);
        for (let k = 0; k < rows.length; k += 1) {
          const row = rows[k]!;
          if (!firstRow) firstRow = row;
          if (row.role === "tool") {
            sealedToolRows.push(row);
            toolSigParts.push(
              `${row.id}:${row._completed ? 1 : 0}:${row.error || row._isError || row._errorCode ? 1 : 0}:${row.output?.length ?? 0}:${row.partialJson?.length ?? 0}:${row._inputRevision ?? 0}`,
            );
          }
        }
      }
    }
    sealedCacheRef.current = {
      sig: sealedPrefixSig,
      messages: sealedMessages,
      toolRows: sealedToolRows,
      toolSig: toolSigParts.join(","),
      firstRow,
    };
  }
  const sealedCache = sealedCacheRef.current;
  const tailSection = sections.length > 0 ? sections[sections.length - 1] : undefined;
  const messages =
    sealedCache.messages.length === 0
      ? (tailSection?.messages ?? [])
      : tailSection && tailSection.messages.length > 0
        ? [...sealedCache.messages, ...tailSection.messages]
        : sealedCache.messages;

  // OCV5-367: 每一步的耗时(自上一步结束到本步结束)。按值签名缓存,数值不变时 Map 引用不变,
  // 步骤行(在 memo 边界之下读 context)不会被每一帧无谓重渲。
  const computedTimings = computeStepTimings(messages, { turnStartedAt, turnEndedAt, active });
  const timingsSig = stepTimingsSignature(computedTimings);
  const timingsRef = useRef<{ sig: string; map: typeof computedTimings } | null>(null);
  if (timingsRef.current?.sig !== timingsSig) timingsRef.current = { sig: timingsSig, map: computedTimings };
  const stepTimings = timingsRef.current.map;
  // Cleared/completed goals are diagnostics, not a new step. They must not
  // take the current-stage identity from the work still in progress.
  let currentIndex = -1;
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    if (!sections[i]?.goal && !sections[i]?.card) {
      currentIndex = i;
      break;
    }
  }
  // 详情面板入口(OCV5-370 / OCV5-844):本轮改过文件 → 常显「改动 N 个文件」,点开面板的产出页;
  // 不再在完成行右侧挂打开「过程」Tab 的图标(单步全文按需从展开后的工具卡进入)。
  const openPane = useArtifactInspect().openPane;
  const changedFilesCacheRef = useRef<{
    sig: string;
    count: number;
    firstRow: ChatMessage | undefined;
  } | null>(null);
  let changedFiles = 0;
  let firstProcessRow: ChatMessage | undefined;
  if (openPane) {
    const tailToolRows: ChatMessage[] = [];
    const tailToolSigParts: string[] = [];
    let tailFirstRow = sealedCache.firstRow;
    if (tailSection) {
      for (let j = 0; j < tailSection.items.length; j += 1) {
        const rows = messagesOf(tailSection.items[j]!);
        for (let k = 0; k < rows.length; k += 1) {
          const row = rows[k]!;
          if (!tailFirstRow) tailFirstRow = row;
          if (row.role === "tool") {
            tailToolRows.push(row);
            tailToolSigParts.push(
              `${row.id}:${row._completed ? 1 : 0}:${row.error || row._isError || row._errorCode ? 1 : 0}:${row.output?.length ?? 0}:${row.partialJson?.length ?? 0}:${row._inputRevision ?? 0}`,
            );
          }
        }
      }
    }
    const changedSig = `${sealedCache.toolSig}|${tailToolSigParts.join(",")}`;
    if (changedFilesCacheRef.current?.sig !== changedSig) {
      const allToolRows =
        tailToolRows.length === 0
          ? sealedCache.toolRows
          : sealedCache.toolRows.length === 0
            ? tailToolRows
            : [...sealedCache.toolRows, ...tailToolRows];
      changedFilesCacheRef.current = {
        sig: changedSig,
        count: toolChangedFileCount(allToolRows),
        firstRow: tailFirstRow,
      };
    }
    changedFiles = changedFilesCacheRef.current.count;
    firstProcessRow = changedFilesCacheRef.current.firstRow;
  }
  const elapsedValid = active && typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0;
  // 长步骤 / 步骤间隙的活性信号。当前段是叙述(中途说明)时原本不挂任何动效——流式文字本身就是信号;
  // 但文字写完后模型可能还要想很久、或下一条命令还没到,整屏就没有任何「还在干活」的迹象,
  // 用户只能看到一段静止的文字(外壳标题的计时在长过程里早已滚出视口)。
  const currentSection = currentIndex >= 0 ? sections[currentIndex] : undefined;
  const completedSince = currentSection && !currentSection.narrative ? completedToolsSince(currentSection.messages) : null;
  const liveClock = active && typeof lastFrameAt === "number" && Number.isFinite(lastFrameAt) && lastFrameAt > 0;
  const now = useNowTicker(elapsedValid || liveClock || (active && completedSince !== null));
  const elapsedMs = elapsedValid ? now - (startedAt as number) : -1;
  const elapsed = elapsedMs >= 0 && elapsedMs <= 24 * 3600_000 ? formatElapsed(elapsedMs) : "";
  const quietMs = liveClock ? Math.max(0, now - (lastFrameAt as number)) : 0;
  const narrativeSettled = liveClock && !!currentSection?.narrative && quietMs >= QUIET_TAIL_MS;
  const toolWaitMs = completedSince === null ? 0 : now - completedSince;
  const toolsSettled = active && completedSince !== null && toolWaitMs >= QUIET_TAIL_MS && toolWaitMs <= 24 * 3600_000;
  const { blockedOnPrompt, outcome, roundCredits } = selectProcessDisclosureTurnState({
    active,
    now,
    settledCredits: activity?.settledCredits,
    sectionMessages: messages,
    following: bounds?.following,
  });
  const waiting = !blockedOnPrompt && (narrativeSettled || toolsSettled);
  const waitingMs = toolsSettled ? toolWaitMs : quietMs;
  const runningSince =
    liveClock && currentSection && !currentSection.narrative ? earliestRunningSince(currentSection.messages, startedAt) : null;
  const runningMs = runningSince === null ? 0 : now - runningSince;
  const runningFor = runningSince !== null && runningMs >= RUNNING_META_MS && runningMs <= 24 * 3600_000 ? formatElapsed(runningMs) : "";
  // 同一时刻只有一行运行状态:阶段归 TurnActivity 时外壳不说「正在…」;展开时那一行落在时间轴里
  // 在干活的段(或「等待模型响应」尾行),外壳只留标题和计时(OCV5-308)。
  const live = active && !blockedOnPrompt && !keepDistinctActivity(activity) ? shellLivePhrase(currentSection, narrativeSettled, swarm, completedSince) : null;
  const liveInRail = !!live && open && (waiting || (!!currentSection && !currentSection.narrative));
  const title = active ? "处理过程" : "工作过程";
  const tookMs = turnEndedAt !== null && turnStartedAt !== null ? turnEndedAt - turnStartedAt : -1;
  const meta = active ? elapsed : tookMs > 0 && tookMs <= 24 * 3600_000 ? formatElapsed(tookMs) : "";
  const recordsPending = !active && hasPendingTurnRecords(bounds?.following);
  const receipt = !active && outcome === "done" && !recordsPending ? assistantReceiptLabel(messages) : null;
  const said = active || receipt || recordsPending ? "" : workSummary(messages);
  const summary = recordsPending
    ? `${STATUS[outcome].label} · 正在同步完整过程`
    : (receipt ?? (said ? `${STATUS[outcome].label} · ${said}` : STATUS[outcome].label));
  // 历史轮挂载时不播入场动画,只有进行中新冒出来的步骤才轻轻浮入。
  const lastSection = sections.at(-1);
  const lastItem = lastSection?.items.at(-1);
  const lastItemKey = lastItem === undefined ? "" : keyOf(lastItem);

  return (
    <StepTimingContext.Provider value={stepTimings}>
    <section
      data-testid="process-disclosure"
      data-process-active={active ? "true" : "false"}
      className="min-w-0"
    >
      <div
        data-testid="process-summary-row"
        className="group/shellrow -ml-2 flex min-w-0 flex-nowrap items-center gap-2"
      >
      <button
        type="button"
        className={shellToggleClass}
        aria-expanded={open}
        data-testid="process-toggle"
        onClick={() => setOpen(!open)}
      >
        {receipt ? (
          <Send aria-hidden className="mx-0.5 size-4 shrink-0 text-muted" />
        ) : <ShellGlyph active={active} outcome={outcome} />}
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
          <span className="sr-only">{title}</span>
          {live && !liveInRail ? (
            <>
              <span
                key={live.text}
                data-testid="process-step-live"
                data-live-pending={live.pending ? "true" : "false"}
                className={`oc-swap-in min-w-0 truncate text-meta font-medium ${!open ? `text-muted ${live.pending ? "oc-live-status-shine" : ""}` : "text-faint"}`}
              >
                {live.text}
              </span>
              {meta ? (
                <>
                  <span aria-hidden className="shrink-0 text-meta text-faint/55">·</span>
                  <span className="shrink-0 whitespace-nowrap text-meta tabular-nums text-faint" data-testid="process-meta">
                    {meta}
                  </span>
                </>
              ) : null}
            </>
          ) : !active && meta ? (
            <>
              {/* Manus 2.0 极简完成态摘要：优先清晰呈现「已工作 X 分 Y 秒」，次要人话明细优雅截断不打架。 */}
              <span className="shrink-0 whitespace-nowrap text-meta font-medium tabular-nums text-muted" data-testid="process-meta">
                已工作 {meta}
              </span>
              <span aria-hidden className="shrink-0 text-meta text-faint/55">·</span>
              <span className="min-w-0 truncate text-meta font-medium text-faint" data-testid="process-title">
                {summary}
              </span>
            </>
          ) : (
            <>
              {/* UI-3 TurnSummary:「完成 · 读了 6 个文件、派出 1 个子任务、写了 1 个文件」+ 用时;进行中只写「处理中」。 */}
              <span className="min-w-0 truncate text-meta font-medium text-faint" data-testid="process-title">
                {active ? "处理中" : summary}
              </span>
              {meta ? (
                <>
                  <span aria-hidden className="shrink-0 text-meta text-faint/55">·</span>
                  <span className="shrink-0 whitespace-nowrap text-meta tabular-nums text-faint" data-testid="process-meta">
                    {meta}
                  </span>
                </>
              ) : null}
            </>
          )}
          {roundCredits ? (
            <span className="shrink-0 whitespace-nowrap text-meta tabular-nums text-faint" data-testid="process-round-credits">
              <span className="hidden sm:inline">本轮 </span>
              {groupDigits(roundCredits)} 积分
            </span>
          ) : null}
        </span>
        <ChevronDown
          size={13.5}
          strokeWidth={1.65}
          aria-hidden
          className={`shrink-0 text-faint/70 transition-transform duration-200 group-hover/shell:text-muted ${open ? "rotate-180" : ""}`}
        />
      </button>
      {openPane && changedFiles > 0 ? (
        <button
          type="button"
          data-testid="process-pane-changes"
          className="group/changes oc-btn-tactile ml-auto inline-flex shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          title="在工作台查看这一轮的产出"
          onClick={() => openPane("outputs", firstProcessRow)}
        >
          <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-border/80 bg-surface/90 px-2.5 text-caption font-medium text-muted transition-colors group-hover/changes:border-border-strong group-hover/changes:bg-hover group-hover/changes:text-fg">
            <Pencil size={11} strokeWidth={1.65} aria-hidden className="text-accent" />
            {/* 手机上省掉「改动」二字,给左边的步骤统计留位置;读屏仍念全句。 */}
            <span className="sr-only sm:not-sr-only">改动 </span>
            {changedFiles} 个文件
          </span>
        </button>
      ) : null}
      </div>
      {/* 收起时不挂任何隐藏水合节点:>1 MiB 定位桩的正文只在展开(本层或阶段详情)后按原规则
          取——尾部直接取,其余进视口 600px 再取。此前收起态也会把首屏尾部的定位桩塞进 1px
          隐藏容器立即下载并整段渲染,看不见却付全部流量与解析成本。 */}
      {open ? (
        <div className="oc-codex-rail oc-reveal relative mt-1.5 pb-1" data-testid="process-stages">
          {olderSteps}
          <ProcessStages
            sections={sections}
            active={active}
            currentIndex={currentIndex}
            live={live}
            toolsSettled={toolsSettled}
            runningFor={runningFor}
            waiting={waiting}
            waitingMs={waitingMs}
            stepTimings={stepTimings}
            lastItemKey={lastItemKey}
            detailOpen={detailOpen}
            setDetailOpen={setDetailOpen}
            renderItem={renderItem}
            keyOf={keyOf}
            messagesOf={messagesOf}
            onFirstTextPaint={onFirstTextPaint}
            tokenUsageOf={tokenUsageOf}
          />
        </div>
      ) : null}
    </section>
    </StepTimingContext.Provider>
  );
}
