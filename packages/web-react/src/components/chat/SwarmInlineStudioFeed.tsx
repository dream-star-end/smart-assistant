/**
 * SwarmInlineStudioFeed — De-noised column-aligned activity stream and quiet
 * collapsible telemetry footer for SwarmInlineCard (Soft Studio).
 */
import type {
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, ChevronDown, GitBranch } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import { cleanProtocolPrefix, resolveStudioRoleMeta, type OpenBoardExtra } from "./SwarmInlineStudioParts";
import {
  classifySwarmPost,
  detectSwarmBriefPost,
  detectSwarmP2PHandoff,
  formatCompactTokenCount,
  formatPostClock,
  formatTelemetryTokens,
  humanizeSwarmPostDisplay,
  swarmMemberStyle,
  tokenizeSwarmInlineText,
  type SwarmTelemetrySummary,
} from "./swarmUtils";

function InlineRichSummary({
  text,
  onClickMember,
  onClickChannel,
}: {
  text: string;
  onClickMember?: (name: string) => void;
  onClickChannel?: (channel: string) => void;
}) {
  const firstLine = text.replace(/\s+/g, " ").trim().slice(0, 180);
  const tokens = tokenizeSwarmInlineText(firstLine);
  let cursor = 0;
  const keyedTokens = tokens.map((tok) => {
    const start = cursor;
    cursor += tok.value.length;
    return { tok, key: `${tok.kind}:${start}` };
  });
  return (
    <span>
      {keyedTokens.map(({ tok, key }) => {
        if (tok.kind === "mention") {
          if (tok.target === "all") {
            return (
              <span key={key} className="mx-0.5 font-medium text-warning">
                {tok.value}
              </span>
            );
          }
          return (
            <button
              key={key}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClickMember?.(tok.target);
              }}
              className="mx-0.5 inline font-medium text-accent underline-offset-2 hover:underline"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "channel_mention") {
          return (
            <button
              key={key}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClickChannel?.(tok.channel);
              }}
              className="mx-0.5 inline font-medium text-info underline-offset-2 hover:underline"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "seq") {
          return (
            <span key={key} className="mx-0.5 font-mono text-micro text-faint">
              {tok.value}
            </span>
          );
        }
        return <span key={key}>{tok.value}</span>;
      })}
      {text.trim().length > 180 ? "…" : ""}
    </span>
  );
}

function compactClockHm(time?: string): { short: string; full: string } {
  const full = formatPostClock(time);
  if (!full) return { short: "", full: "" };
  return { short: full.length >= 5 ? full.slice(0, 5) : full, full };
}

function shortActorLabel(name: string, members: readonly SwarmMemberSnapshot[]): string {
  const member = members.find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (!member) return name;
  return resolveStudioRoleMeta(member).short;
}

function StudioActivityRow({
  post,
  members,
  clickable,
  openWith,
}: {
  post: SwarmBoardPost;
  members: readonly SwarmMemberSnapshot[];
  clickable: boolean;
  openWith: (extra?: OpenBoardExtra) => void;
}) {
  const style = swarmMemberStyle(post.agent);
  const { short: hm, full: hms } = compactClockHm(post.time);
  const semantic = classifySwarmPost(post);
  const briefMeta = detectSwarmBriefPost(post, members);
  const p2p = detectSwarmP2PHandoff(post, members);
  const display = humanizeSwarmPostDisplay(post);

  const routeDotTone =
    semantic?.kind === "done"
      ? "bg-success"
      : semantic?.kind === "stall"
        ? "bg-warning"
        : display.isSystemSender
          ? "bg-faint"
          : style.dot;

  const summaryText = briefMeta.isBrief
    ? briefMeta.preview || "已分派任务书（点击查看详情）"
    : cleanProtocolPrefix(display.displayText) || display.displayText;

  const openRow = () => openWith({ focusChannel: post.channel, focusSeq: post.seq });

  return (
    <div
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? openRow : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openRow();
              }
            }
          : undefined
      }
      className={cn(
        "grid grid-cols-1 items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-caption transition-colors outline-none focus-visible:bg-hover/70 sm:grid-cols-[7.5rem_1fr_auto]",
        clickable && "cursor-pointer hover:bg-hover/70",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 font-medium text-muted">
        <span className={cn("size-1.5 shrink-0 rounded-full", routeDotTone)} aria-hidden />
        {briefMeta.isBrief ? (
          <span data-testid={`swarm-inline-brief-badge-${post.seq}`} className="inline-flex min-w-0 items-center gap-1 truncate text-accent">
            <span>任务书</span>
            {briefMeta.targetMember && (
              <>
                <span className="text-faint">›</span>
                <span className="truncate">{briefMeta.targetMember}</span>
              </>
            )}
          </span>
        ) : p2p?.crossWorker ? (
          <span data-testid={`swarm-inline-p2p-${post.seq}`} className="inline-flex min-w-0 items-center gap-1 truncate text-fg">
            <span className="truncate">{shortActorLabel(p2p.from, members)}</span>
            <span className="text-faint">›</span>
            <span className="truncate">{shortActorLabel(p2p.to, members)}</span>
          </span>
        ) : (
          <span className="truncate text-fg">
            {display.isSystemSender ? display.senderLabel : post.agent}
          </span>
        )}
      </div>

      <div className="min-w-0 truncate text-fg/90 leading-snug">
        {semantic && semantic.kind !== "done" && (
          <span
            className={cn(
              "mr-1.5 font-medium",
              semantic.tone === "warning" ? "text-warning" : semantic.tone === "info" ? "text-info" : "text-muted",
            )}
          >
            {semantic.label} ·
          </span>
        )}
        {briefMeta.isBrief ? (
          <span className="text-muted">{summaryText}</span>
        ) : (
          <InlineRichSummary
            text={summaryText}
            onClickMember={(name) => openWith({ focusMember: name })}
            onClickChannel={(ch) => openWith({ focusChannel: ch })}
          />
        )}
      </div>

      {hm && (
        <span title={hms} className="hidden shrink-0 font-mono text-micro text-faint tabular-nums sm:inline">
          {hm}
        </span>
      )}
    </div>
  );
}

export function StudioActivityFeed({
  snapshot,
  recentPosts,
  clickable,
  openWith,
}: {
  snapshot: SwarmSnapshot;
  recentPosts: readonly SwarmBoardPost[];
  clickable: boolean;
  openWith: (extra?: OpenBoardExtra) => void;
}) {
  if (recentPosts.length === 0) return null;
  return (
    <div className="oc-studio-well overflow-hidden rounded-xl">
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1 text-micro text-faint">
        <span className="font-semibold text-muted">最新协作动态</span>
        {clickable && (
          <button
            type="button"
            onClick={() => openWith()}
            className="inline-flex items-center gap-0.5 font-medium text-faint transition-colors hover:text-fg"
          >
            <span>全部 {snapshot.totalPosts} 条</span>
            <ArrowRight size={11} aria-hidden />
          </button>
        )}
      </div>
      <div className="divide-y divide-border/50 pb-1">
        {recentPosts.map((post) => (
          <StudioActivityRow
            key={post.seq}
            post={post}
            members={snapshot.members}
            clickable={clickable}
            openWith={openWith}
          />
        ))}
      </div>
    </div>
  );
}

export function StudioQuietFooter({
  snapshot,
  active,
  totalMembers,
  isolatedWorktrees,
  dirtyWorktrees,
  failedCount,
  telemetrySummary,
}: {
  snapshot: SwarmSnapshot;
  active: boolean;
  totalMembers: number;
  isolatedWorktrees: number;
  dirtyWorktrees: readonly string[];
  failedCount: number;
  telemetrySummary: SwarmTelemetrySummary;
}) {
  const [showTelemetryDetail, setShowTelemetryDetail] = useState(false);
  const totalTokensLabel = telemetrySummary.hasTokens
    ? `${telemetrySummary.partial ? "~" : ""}${formatTelemetryTokens(
        telemetrySummary.inputTokens,
        telemetrySummary.outputTokens,
      )}`
    : "";

  return (
    <div className="border-t border-border/60 px-4 py-2.5 text-micro text-faint">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span>
            {totalMembers > 0
              ? `共 ${totalMembers} 位协作者 · ${active ? "实时同步中" : "协作已收口"}`
              : active
                ? "团队筹备中"
                : "单兵直答"}
          </span>
          {dirtyWorktrees.length > 0 ? (
            <span
              data-testid="swarm-dirty-worktree-notice"
              className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 font-medium text-warning tabular-nums"
              title={`存在未合入改动的隔离工作树：${dirtyWorktrees.join(", ")}`}
            >
              <AlertTriangle size={10} aria-hidden />
              {dirtyWorktrees.length} 未合入 worktree
            </span>
          ) : isolatedWorktrees > 0 ? (
            <span
              className="inline-flex items-center gap-1 text-muted tabular-nums"
              title={active ? "成员使用独立 git worktree 隔离修改" : "独立 git worktree 已干净收口"}
            >
              <GitBranch size={10} aria-hidden />
              {isolatedWorktrees} 独立 worktree
            </span>
          ) : null}
          {failedCount > 0 && (
            <span className="inline-flex items-center gap-0.5 font-medium text-danger tabular-nums">
              <AlertTriangle size={10} aria-hidden />
              {failedCount} 异常
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowTelemetryDetail((v) => !v)}
          aria-expanded={showTelemetryDetail}
          data-testid="swarm-inline-telemetry-toggle"
          className="oc-studio-well inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-micro text-muted tabular-nums transition-colors hover:text-fg"
        >
          <SwarmElapsedTicker
            startedAt={snapshot.startedAt}
            endedAt={snapshot.updatedAt}
            active={active}
            prefix={active ? "耗时 " : "总耗时 "}
            data-testid="swarm-inline-elapsed"
          />
          {totalTokensLabel && (
            <span
              data-testid="swarm-inline-total-tokens"
              title={
                telemetrySummary.cacheHitRatePct != null
                  ? `整群总 Token · 缓存命中率 ${telemetrySummary.cacheHitRatePct}%`
                  : "整群输入 / 输出 Token 汇总"
              }
              className="inline-flex items-center gap-1"
            >
              <span className="opacity-40">·</span>
              <span>{totalTokensLabel}</span>
              {telemetrySummary.cacheHitRatePct != null && (
                <>
                  <span className="opacity-40">·</span>
                  <span>缓存 {telemetrySummary.cacheHitRatePct}%</span>
                </>
              )}
            </span>
          )}
          <ChevronDown
            size={11}
            className={cn("opacity-60 transition-transform duration-150", showTelemetryDetail && "rotate-180")}
            aria-hidden
          />
        </button>
      </div>

      {showTelemetryDetail && (
        <div
          data-testid="swarm-inline-telemetry-detail"
          className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-bg/70 px-2.5 py-1.5 font-mono text-micro text-muted tabular-nums"
        >
          <span>输入 {formatCompactTokenCount(telemetrySummary.inputTokens) || "0"}</span>
          <span>输出 {formatCompactTokenCount(telemetrySummary.outputTokens) || "0"}</span>
          {telemetrySummary.cacheReadTokens > 0 && (
            <span>缓存读取 {formatCompactTokenCount(telemetrySummary.cacheReadTokens)}</span>
          )}
          {telemetrySummary.thinkingTokens > 0 && (
            <span>思考 {formatCompactTokenCount(telemetrySummary.thinkingTokens)}</span>
          )}
          {telemetrySummary.toolCalls > 0 && <span>工具调用 {telemetrySummary.toolCalls} 次</span>}
        </div>
      )}
    </div>
  );
}
