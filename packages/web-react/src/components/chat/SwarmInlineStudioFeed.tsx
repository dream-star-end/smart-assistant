/**
 * SwarmInlineStudioFeed — De-noised column-aligned activity stream and quiet
 * collapsible telemetry footer for SwarmInlineCard (Soft Studio).
 */
import type {
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, GitBranch } from "lucide-react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { timelineMarker, timelineRow } from "../ui/InlineBoardParts";
import { CrewAvatar } from "../ui/ClarvyCrew";
import { crewPostAuthor, resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
import { cleanProtocolPrefix, type OpenBoardExtra } from "./SwarmInlineStudioParts";
import {
  classifySwarmPost,
  detectSwarmBriefPost,
  detectSwarmP2PHandoff,
  formatCompactTokenCount,
  formatPostClock,
  formatTelemetryTokens,
  humanizeSwarmPostDisplay,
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
  const { short: hm, full: hms } = compactClockHm(post.time);
  const semantic = classifySwarmPost(post);
  const briefMeta = detectSwarmBriefPost(post, members);
  const p2p = detectSwarmP2PHandoff(post, members);
  const display = humanizeSwarmPostDisplay(post);
  const sender = !display.isSystemSender && crewPostAuthor(post.agent, members);

  const routeDotTone =
    semantic?.kind === "done"
      ? "bg-success"
      : semantic?.kind === "stall"
        ? "bg-warning"
        : display.isSystemSender
          ? "bg-faint"
          : "bg-accent";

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
        timelineRow,
        "text-meta transition-colors outline-none focus-visible:bg-hover/70",
        clickable && "cursor-pointer hover:bg-hover/70",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 font-medium text-muted">
        <span className={cn(timelineMarker, routeDotTone)} aria-hidden />
        {sender && <CrewAvatar kind={resolveStudioRoleMeta(sender).desk} size="mini" resting={sender.status === "killed"} />}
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

      <div className="col-start-1 min-w-0 truncate text-body text-muted @[520px]:col-start-2 @[520px]:row-start-1">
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
        <span title={hms} className="col-start-2 row-start-1 text-caption text-faint tabular-nums @[520px]:col-start-3">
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
    <div className="border-t border-border pt-1">
      <div className="flex min-h-11 items-center justify-between text-title">
        <span className="font-semibold text-fg">最新动态</span>
        {clickable && (
          <button
            type="button"
            onClick={() => openWith()}
            className="inline-flex min-h-11 items-center gap-1 text-meta font-medium text-accent hover:underline"
          >
            <span>全部 {snapshot.totalPosts} 条</span>
            <ArrowRight size={11} aria-hidden />
          </button>
        )}
      </div>
      <div className="oc-inline-timeline">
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

function StudioWorktreeNotice({
  active,
  devMode,
  isolatedWorktrees,
  dirtyWorktrees,
}: {
  active: boolean;
  devMode: boolean;
  isolatedWorktrees: number;
  dirtyWorktrees: readonly string[];
}) {
  if (dirtyWorktrees.length > 0) {
    return (
      <span
        data-testid="swarm-dirty-worktree-notice"
        className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 font-medium text-warning tabular-nums"
        title={
          devMode
            ? `存在未合入改动的隔离工作树：${dirtyWorktrees.join(", ")}`
            : `存在待合并的独立修改：${dirtyWorktrees.join(", ")}`
        }
      >
        <AlertTriangle size={10} aria-hidden />
        {devMode ? `${dirtyWorktrees.length} 未合入 worktree` : `${dirtyWorktrees.length} 项改动待合并`}
      </span>
    );
  }
  if (isolatedWorktrees <= 0) return null;
  const title = devMode
    ? active
      ? "成员使用独立 git worktree 隔离修改"
      : "独立 git worktree 已干净收口"
    : active
      ? "成员在独立工作副本中并行修改"
      : "独立工作副本已干净收口";
  return (
    <span className="inline-flex items-center gap-1 text-muted tabular-nums" title={title}>
      <GitBranch size={10} aria-hidden />
      {devMode ? `${isolatedWorktrees} 独立 worktree` : `${isolatedWorktrees} 个独立工作副本`}
    </span>
  );
}

function StudioTelemetryDetail({ telemetrySummary }: { telemetrySummary: SwarmTelemetrySummary }) {
  return (
    <div
      data-testid="swarm-inline-telemetry-detail"
      className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-bg/70 px-2.5 py-1.5 font-mono text-micro text-muted tabular-nums"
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
  );
}

export function StudioQuietFooter({
  expanded,
  active,
  totalMembers,
  isolatedWorktrees,
  dirtyWorktrees,
  failedCount,
  telemetrySummary,
}: {
  expanded: boolean;
  active: boolean;
  totalMembers: number;
  isolatedWorktrees: number;
  dirtyWorktrees: readonly string[];
  failedCount: number;
  telemetrySummary: SwarmTelemetrySummary;
}) {
  const [devMode] = useDeveloperMode();
  const totalTokensLabel = telemetrySummary.hasTokens
    ? `${telemetrySummary.partial ? "~" : ""}${formatTelemetryTokens(
        telemetrySummary.inputTokens,
        telemetrySummary.outputTokens,
      )}`
    : "";

  return (
    <>
      <div className={cn(
        "flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-faint",
        expanded || failedCount || dirtyWorktrees.length ? "border-t border-border py-2" : "sr-only",
      )}>
        <span>
          {totalMembers > 0
            ? `共 ${totalMembers} 位协作者 · ${active ? "实时同步中" : "协作已收口"}`
            : active ? "团队筹备中" : "单兵直答"}
        </span>
        <StudioWorktreeNotice
          active={active}
          devMode={devMode}
          isolatedWorktrees={isolatedWorktrees}
          dirtyWorktrees={dirtyWorktrees}
        />
        {failedCount > 0 && (
          <span className="inline-flex items-center gap-0.5 font-medium text-danger tabular-nums">
            <AlertTriangle size={10} aria-hidden />
            {failedCount} 异常
          </span>
        )}
        {totalTokensLabel && (
          <span
            data-testid="swarm-inline-total-tokens"
            title={
              telemetrySummary.cacheHitRatePct != null
                ? `整群总 Token · 缓存命中率 ${telemetrySummary.cacheHitRatePct}%`
                : "整群输入 / 输出 Token 汇总"
            }
            className="inline-flex flex-wrap items-center gap-1"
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
      </div>
      {expanded && <StudioTelemetryDetail telemetrySummary={telemetrySummary} />}
    </>
  );
}
