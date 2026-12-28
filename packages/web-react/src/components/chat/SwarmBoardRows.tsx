/**
 * SwarmBoardRows — Memoized row components for SwarmBoardDrawer.
 *
 * Extracted out of SwarmBoardDrawer.tsx to keep file sizes lean and prevent
 * full-tree re-renders on long swarms (80–120 Markdown posts):
 *  - `InteractivePostBody` / `PostRow` wrapped in `React.memo` with stable callbacks
 *    and `useEffect`-based DOM ref registration (no inline ref closure churn)
 *  - Collapses `kind === "brief"` (and >280-char `@member` dispatch briefs) into a
 *    crisp 1-line "任务书 → @member" row by default
 *  - CSS `max-h` visual folding with gradient fade instead of hard 900-char slicing
 *    so Markdown code fences and tables never break mid-block
 *  - First-class semantic callout & badge treatment for `[done]`, `[stall]`,
 *    `[control:kill:*]`, `[steer]`, and `@from → @to` P2P handoffs
 *  - `RosterMemberRow` wrapped in `React.memo` with live `<SwarmElapsedTicker />`
 */
import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type { SwarmBoardPost, SwarmMemberSnapshot, SwarmPhase } from "@openclaude/protocol/browser";
import {
  Activity,
  ArrowRight,
  Check,
  Clock3,
  Copy,
  FileText,
  GitBranch,
  Hash,
  Wrench,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { SwarmWakeDelivery } from "../../lib/api/wave4Api";
import { cn } from "../../lib/utils";
import { Markdown } from "../../hooks/sharedRenderers";
import { Badge, useToast } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import "../ui/swarmInlineStudio.css";
import { CrewAvatar, deskPalette } from "../ui/ClarvyCrew";
import { crewPostAuthor, resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import { SwarmPostQuoteAction } from "./SwarmPostQuoteAction";
import {
  memberFailureText,
  classifySwarmPost,
  collectSwarmCodeRanges,
  detectSwarmBriefPost,
  detectSwarmP2PHandoff,
  formatPostClock,
  formatTelemetryTokens,
  hasMemberTelemetry,
  humanizeSwarmModel,
  humanizeSwarmPostDisplay,
  swarmMemberVisualState,
  swarmWorkspaceBadge,
  tokenizeSwarmInlineText,
} from "./swarmUtils";

export function hasRichMarkdown(text: string): boolean {
  return /(?:^|\n)(?:#{1,4}\s|```|~~~|[-*]\s|\d+\.\s|>\s|\|.*\|)|`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)/.test(
    text,
  );
}

function linkifySwarmPlainSegment(segment: string): string {
  const LINK_RE = /(\[[^\]]*\]\([^)]+\))/g;
  const parts = segment.split(LINK_RE);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return tokenizeSwarmInlineText(part)
        .map((tok) => {
          if (tok.kind === "mention") {
            if (tok.target === "all") return `[${tok.value}](#swarm-mention-all)`;
            return `[${tok.value}](#swarm-mention:${encodeURIComponent(tok.target)})`;
          }
          if (tok.kind === "channel_mention") {
            return `[${tok.value}](#swarm-channel:${encodeURIComponent(tok.channel)})`;
          }
          if (tok.kind === "seq") {
            return `[${tok.value}](#swarm-seq:${tok.seq})`;
          }
          return tok.value;
        })
        .join("");
    })
    .join("");
}

/**
 * 将富文本 Markdown 中非代码/非链接区域的 @member、@#channel、#seq 转为页内锚点链接，
 * 以便 Markdown 完整渲染的同时，仍然保持点击聚焦成员 / 切换频道 / 跳转序号的交互能力。
 */
export function linkifySwarmMarkdownTokens(text: string): string {
  const codeRanges = collectSwarmCodeRanges(text);
  if (codeRanges.length === 0) return linkifySwarmPlainSegment(text);
  let out = "";
  let pos = 0;
  for (const [start, end] of codeRanges) {
    if (start > pos) out += linkifySwarmPlainSegment(text.slice(pos, start));
    out += text.slice(start, end);
    pos = end;
  }
  if (pos < text.length) out += linkifySwarmPlainSegment(text.slice(pos));
  return out;
}

export const InteractivePostBody = memo(function InteractivePostBody({
  text,
  onMention,
  onChannel,
  onJumpSeq,
}: {
  text: string;
  onMention: (name: string) => void;
  onChannel: (ch: string) => void;
  onJumpSeq: (seq: number) => void;
}) {
  const rich = useMemo(() => hasRichMarkdown(text), [text]);
  const linkedMarkdown = useMemo(() => (rich ? linkifySwarmMarkdownTokens(text) : ""), [rich, text]);

  if (rich) {
    return (
      <div
        className={cn(
          "prose-sm max-w-none text-body leading-relaxed text-fg",
          "[&_a[href='#swarm-mention-all']]:pointer-events-none [&_a[href='#swarm-mention-all']]:mx-0.5 [&_a[href='#swarm-mention-all']]:inline-flex [&_a[href='#swarm-mention-all']]:cursor-default [&_a[href='#swarm-mention-all']]:items-center [&_a[href='#swarm-mention-all']]:rounded-md [&_a[href='#swarm-mention-all']]:border-0 [&_a[href='#swarm-mention-all']]:bg-warning-soft [&_a[href='#swarm-mention-all']]:px-1.5 [&_a[href='#swarm-mention-all']]:py-0.5 [&_a[href='#swarm-mention-all']]:text-caption [&_a[href='#swarm-mention-all']]:font-medium [&_a[href='#swarm-mention-all']]:text-warning [&_a[href='#swarm-mention-all']]:no-underline",
          "[&_a[href^='#swarm-mention:']]:mx-0.5 [&_a[href^='#swarm-mention:']]:inline-flex [&_a[href^='#swarm-mention:']]:items-center [&_a[href^='#swarm-mention:']]:rounded-md [&_a[href^='#swarm-mention:']]:border-0 [&_a[href^='#swarm-mention:']]:bg-accent-soft [&_a[href^='#swarm-mention:']]:px-1.5 [&_a[href^='#swarm-mention:']]:py-0.5 [&_a[href^='#swarm-mention:']]:text-caption [&_a[href^='#swarm-mention:']]:font-medium [&_a[href^='#swarm-mention:']]:text-accent",
          "[&_a[href^='#swarm-channel:']]:mx-0.5 [&_a[href^='#swarm-channel:']]:inline-flex [&_a[href^='#swarm-channel:']]:items-center [&_a[href^='#swarm-channel:']]:rounded-md [&_a[href^='#swarm-channel:']]:border-0 [&_a[href^='#swarm-channel:']]:bg-info-soft [&_a[href^='#swarm-channel:']]:px-1.5 [&_a[href^='#swarm-channel:']]:py-0.5 [&_a[href^='#swarm-channel:']]:text-caption [&_a[href^='#swarm-channel:']]:font-medium [&_a[href^='#swarm-channel:']]:text-info",
          "[&_a[href^='#swarm-seq:']]:mx-0.5 [&_a[href^='#swarm-seq:']]:inline-flex [&_a[href^='#swarm-seq:']]:items-center [&_a[href^='#swarm-seq:']]:rounded [&_a[href^='#swarm-seq:']]:border-0 [&_a[href^='#swarm-seq:']]:bg-hover [&_a[href^='#swarm-seq:']]:px-1.5 [&_a[href^='#swarm-seq:']]:py-0.5 [&_a[href^='#swarm-seq:']]:font-mono [&_a[href^='#swarm-seq:']]:text-caption [&_a[href^='#swarm-seq:']]:font-medium [&_a[href^='#swarm-seq:']]:text-muted",
        )}
        onKeyDown={(e) => {
          // Enter already generates a native click. Let Space activate internal chips too.
          if (e.key !== " " || !(e.target instanceof HTMLAnchorElement)) return;
          if (!e.target.getAttribute("href")?.startsWith("#swarm-")) return;
          e.preventDefault();
          e.target.click();
        }}
        onClick={(e) => {
          const anchor = (e.target as HTMLElement | null)?.closest("a");
          const href = anchor?.getAttribute("href");
          if (!href || !href.startsWith("#swarm-")) return;
          e.preventDefault();
          if (href === "#swarm-mention-all") return;
          if (href.startsWith("#swarm-mention:")) {
            const target = decodeURIComponent(href.slice("#swarm-mention:".length));
            if (target && target !== "all") onMention(target);
          } else if (href.startsWith("#swarm-channel:")) {
            const ch = decodeURIComponent(href.slice("#swarm-channel:".length));
            if (ch) onChannel(ch);
          } else if (href.startsWith("#swarm-seq:")) {
            const seq = Number.parseInt(href.slice("#swarm-seq:".length), 10);
            if (Number.isFinite(seq) && seq > 0) onJumpSeq(seq);
          }
        }}
      >
        <Markdown>{linkedMarkdown}</Markdown>
      </div>
    );
  }

  const tokens = tokenizeSwarmInlineText(text);
  let offset = 0;
  return (
    <p className="whitespace-pre-wrap break-words text-body leading-relaxed text-fg">
      {tokens.map((tok) => {
        const tokenKey = `${tok.kind}:${offset}`;
        offset += tok.value.length;
        if (tok.kind === "mention") {
          if (tok.target === "all") {
            return (
              <span
                key={tokenKey}
                data-swarm-mention="all"
                className="mx-0.5 inline-flex items-center rounded-md bg-warning-soft px-1.5 py-0.5 text-caption font-medium text-warning"
              >
                {tok.value}
              </span>
            );
          }
          return (
            <button
              key={tokenKey}
              type="button"
              onClick={() => onMention(tok.target)}
              className="mx-0.5 inline-flex items-center rounded-md bg-accent-soft px-1.5 py-0.5 text-caption font-medium text-accent transition-colors hover:bg-accent/20"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "channel_mention") {
          return (
            <button
              key={tokenKey}
              type="button"
              onClick={() => onChannel(tok.channel)}
              className="mx-0.5 inline-flex items-center rounded-md bg-info-soft px-1.5 py-0.5 text-caption font-medium text-info transition-colors hover:bg-info/20"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "seq") {
          return (
            <button
              key={tokenKey}
              type="button"
              onClick={() => onJumpSeq(tok.seq)}
              className="mx-0.5 inline-flex items-center rounded bg-hover px-1.5 py-0.5 font-mono text-caption font-medium text-muted transition-colors hover:bg-active hover:text-fg"
            >
              {tok.value}
            </button>
          );
        }
        return <span key={tokenKey}>{tok.value}</span>;
      })}
    </p>
  );
});

function rosterActivityColorClass(
  failed: boolean | undefined,
  effectivePhase: SwarmPhase,
  killed: boolean,
  working: boolean,
): string {
  if (failed && !killed) return "text-danger";
  if (effectivePhase === "interrupted" && !killed) return "text-warning";
  return working ? "font-medium text-accent" : "text-faint";
}

function RosterMemberTelemetryStrip({
  member,
  working,
  hasElapsedSource,
  fallbackStartedAt,
}: {
  member: SwarmMemberSnapshot;
  working: boolean;
  hasElapsedSource: boolean;
  fallbackStartedAt?: number;
}) {
  const tokensText = formatTelemetryTokens(member.inputTokens, member.outputTokens);
  const approxPrefix = member.telemetryPartial ? "~" : "";
  return (
    <div
      className="mt-1.5 flex flex-wrap items-center gap-1 text-micro text-muted"
      data-testid={`swarm-member-telemetry-${member.name}`}
    >
      {hasElapsedSource && (
        <span
          className="oc-studio-well inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 font-mono tabular-nums"
          title="成员累计运行耗时"
        >
          <Clock3 size={9} aria-hidden className="text-faint" />
          <SwarmElapsedTicker
            baseElapsedMs={member.elapsedMs}
            startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? fallbackStartedAt) : undefined}
            active={working}
            format="telemetry"
            approx={Boolean(member.telemetryPartial)}
          />
        </span>
      )}
      {tokensText && (
        <span
          className="oc-studio-well inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 font-mono tabular-nums"
          title="输入 / 输出 Token 用量"
        >
          <Activity size={9} aria-hidden className="text-faint" />
          {approxPrefix}
          {tokensText}
        </span>
      )}
      {typeof member.toolCalls === "number" && (
        <span
          className="oc-studio-well inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 font-mono tabular-nums"
          title="工具调用次数"
        >
          <Wrench size={9} aria-hidden className="text-faint" />
          {approxPrefix}
          {member.toolCalls} 次
        </span>
      )}
    </div>
  );
}

export const RosterMemberRow = memo(function RosterMemberRow({
  member,
  activeSwarm,
  phase,
  stopRequested = false,
  fallbackStartedAt,
  selected,
  onSelect,
}: {
  member: SwarmMemberSnapshot;
  activeSwarm: boolean;
  phase?: SwarmPhase;
  stopRequested?: boolean;
  fallbackStartedAt?: number;
  selected: boolean;
  onSelect: (memberName: string) => void;
}) {
  const identity = resolveStudioRoleMeta(member);
  const working = member.status === "working" && activeSwarm && !member.failed && !stopRequested;
  const killed = isArchivedSwarmMember(member);
  const effectivePhase: SwarmPhase = phase ?? (activeSwarm ? "running" : "completed");
  const visual = swarmMemberVisualState(member, effectivePhase, stopRequested);
  const failure = !killed && (member.failed || member.lastError) ? memberFailureText(member) : undefined;
  const modelText = humanizeSwarmModel(member.model);
  const wsBadge = swarmWorkspaceBadge(member.workspace);
  const hasElapsedSource =
    (typeof member.elapsedMs === "number" && Number.isFinite(member.elapsedMs) && member.elapsedMs >= 0) ||
    (working && Boolean(member.lastActiveAt || fallbackStartedAt));
  const showTelemetry = hasMemberTelemetry(member) || hasElapsedSource;

  return (
    <button
      type="button"
      onClick={() => onSelect(member.name)}
      aria-pressed={selected}
      data-working={working ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      style={deskPalette[identity.desk]}
      className={cn(
        "oc-stagger-in oc-spring-press relative flex w-full items-start gap-2.5 overflow-hidden rounded-xl px-3 py-2.5 text-left transition-[background-color,border-color,box-shadow,opacity] duration-150",
        "outline-none focus-visible:ring-2 focus-visible:ring-ring",
        "border hover:border-[var(--desk-tone)]",
        selected ? "border-[var(--desk-tone)] bg-[color-mix(in_oklch,var(--bot-shell)_17%,var(--surface))] shadow-soft"
          : working ? "border-[color-mix(in_oklch,var(--bot-shell)_34%,var(--border))] bg-[color-mix(in_oklch,var(--bot-shell)_10%,var(--surface))]"
            : "border-transparent hover:bg-surface/75",
        killed && !selected && "opacity-70 hover:opacity-100",
      )}
    >
      <span className="relative mt-0.5 flex shrink-0">
        <CrewAvatar kind={identity.desk} working={working} resting={killed || !activeSwarm} />
        <span
          aria-label={visual.statusLabel}
          title={visual.statusLabel}
          className={cn(
            "absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-surface",
            visual.dotClass,
          )}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-meta font-semibold text-fg">@{member.name}</span>
          {stopRequested && !killed && (
            <Badge
              tone="warning"
              size="sm"
              data-testid={`swarm-member-stopping-${member.name}`}
              className="shrink-0 rounded-full py-0 text-micro"
            >
              请求停止中
            </Badge>
          )}
          <span className="flex shrink-0 items-center gap-1">
            {working && !member.failed && (
              <span
                className="inline-flex items-center rounded-full bg-surface/70 px-1.5 py-0.5 text-[color:var(--desk-tone)]"
                title="推进中"
                aria-hidden
              >
                <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5">
                  <span />
                  <span />
                  <span />
                </span>
              </span>
            )}
            {member.unreadCount > 0 && activeSwarm && (
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0 font-mono text-micro font-medium text-accent tabular-nums">
                +{member.unreadCount}
              </span>
            )}
          </span>
        </div>
        <div
          className={cn("mt-0.5 truncate text-caption", rosterActivityColorClass(member.failed, effectivePhase, killed, working))}
          title={failure ?? visual.activityText}
        >
          {member.failed && failure ? failure : visual.activityText}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-micro text-faint">
          <span className="max-w-full truncate rounded-full bg-hover px-1.5 py-0 text-micro text-muted">
            {member.displayName?.trim() || identity.title}
          </span>
          {wsBadge && (
            <span
              title={member.workspaceBranch ? `${wsBadge.title} · 分支 ${member.workspaceBranch}` : wsBadge.title}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-info-soft px-1.5 py-0 text-micro font-medium text-info"
            >
              <GitBranch size={9} />
              {wsBadge.label}
            </span>
          )}
          {modelText && (
            <span className="inline-flex min-w-0 items-center gap-1 truncate">
              <ModelFamilyIcon model={member.model ?? modelText} size={12} className="shrink-0 text-muted" />
              <span className="truncate">{modelText}</span>
            </span>
          )}
          {member.stepCount > 0 && (
            <span className="shrink-0 font-mono tabular-nums">{member.stepCount} 步</span>
          )}
          {member.lastPostSeq !== undefined && (
            <span className="shrink-0 font-mono tabular-nums">最近 #{member.lastPostSeq}</span>
          )}
        </div>
        {showTelemetry && (
          <RosterMemberTelemetryStrip
            member={member}
            working={working}
            hasElapsedSource={hasElapsedSource}
            fallbackStartedAt={fallbackStartedAt}
          />
        )}
      </div>
    </button>
  );
});

const LONG_POST_CHAR_THRESHOLD = 720;
const LONG_POST_LINE_THRESHOLD = 14;

function isPostTextLong(isBrief: boolean, displayText: string): boolean {
  if (isBrief) return false;
  if (displayText.length > LONG_POST_CHAR_THRESHOLD) return true;
  let lines = 1;
  for (let i = 0; i < displayText.length; i += 1) {
    if (displayText.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > LONG_POST_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

function PostRowMetaBadges({
  post,
  briefMeta,
  p2p,
  semantic,
  hideSemanticBadge = false,
  optimistic,
  optimisticDelivery,
  expanded,
  onMention,
  onChannel,
  onToggleExpand,
}: {
  post: SwarmBoardPost;
  briefMeta: ReturnType<typeof detectSwarmBriefPost>;
  p2p: ReturnType<typeof detectSwarmP2PHandoff>;
  semantic: ReturnType<typeof classifySwarmPost>;
  hideSemanticBadge?: boolean;
  optimistic: boolean;
  optimisticDelivery?: SwarmWakeDelivery;
  expanded: boolean;
  onMention: (name: string) => void;
  onChannel: (ch: string) => void;
  onToggleExpand: () => void;
}) {
  return (
    <>
      {briefMeta.isBrief && (
        <button
          type="button"
          data-testid={`swarm-post-brief-badge-${post.seq}`}
          onClick={() => (briefMeta.targetMember ? onMention(briefMeta.targetMember) : onToggleExpand())}
          className="inline-flex items-center gap-1 rounded-full bg-accent-soft/80 px-2.5 py-0.5 text-caption font-medium text-accent transition-colors hover:bg-accent/20"
        >
          <FileText size={11} aria-hidden />
          <span>任务书</span>
          {briefMeta.targetMember && (
            <>
              <ArrowRight size={10} aria-hidden />
              <span className="font-mono">@{briefMeta.targetMember}</span>
            </>
          )}
        </button>
      )}
      {p2p?.crossWorker && (
        <button
          type="button"
          data-testid={`swarm-p2p-badge-${post.seq}`}
          onClick={() => onMention(p2p.to)}
          title={`跨成员点对点交接：@${p2p.from} → @${p2p.to}`}
          className="inline-flex items-center gap-1 rounded-full bg-info-soft/80 px-2 py-0.5 font-mono text-micro font-medium text-info transition-colors hover:bg-info/20"
        >
          <span>@{p2p.from}</span>
          <ArrowRight size={9} aria-hidden />
          <span>@{p2p.to}</span>
        </button>
      )}
      {post.channel && post.channel !== "main" && (
        <button
          type="button"
          onClick={() => onChannel(post.channel!)}
          className="inline-flex items-center gap-0.5 rounded-full bg-info-soft px-2 py-0.5 text-caption font-medium text-info hover:bg-info/20"
        >
          <Hash size={10} />
          {post.channel}
        </button>
      )}
      {semantic && !hideSemanticBadge && <Badge tone={semantic.tone} className="rounded-full">{semantic.label}</Badge>}
      {optimistic && (
        <Badge
          tone={optimisticDelivery === "board_only_unwoken" ? "warning" : "info"}
          data-testid={`swarm-post-delivered-${post.seq}`}
          className="rounded-full"
        >
          {optimisticDelivery === "board_only_unwoken" ? "已留言 · 待下次读板" : "已投递"}
        </Badge>
      )}
      {briefMeta.isBrief && !expanded && briefMeta.preview && (
        <span
          data-testid={`swarm-post-brief-folded-${post.seq}`}
          className="min-w-0 flex-1 truncate text-caption text-muted"
          title={briefMeta.preview}
        >
          {briefMeta.preview}
        </span>
      )}
    </>
  );
}

function resolvePostRowSurface(
  highlighted: boolean,
  semantic: ReturnType<typeof classifySwarmPost>,
  isBrief: boolean,
): { className: string; tone?: "accent" | "success" | "warning" | "danger" | "info"; edge?: "left" } {
  if (highlighted) {
    return {
      className: "oc-swarm-studio-card rounded-xl border-accent/60 bg-accent-soft/45 ring-2 ring-accent/25",
    };
  }
  if (isBrief) {
    return { className: "oc-studio-well rounded-xl" };
  }
  if (semantic?.kind === "done") {
    return { className: "oc-studio-tint rounded-xl", tone: "success", edge: "left" };
  }
  if (semantic?.kind === "steer") {
    return { className: "oc-studio-tint rounded-xl", tone: "accent", edge: "left" };
  }
  if (semantic?.kind === "stall") {
    return { className: "oc-studio-tint rounded-xl", tone: "warning", edge: "left" };
  }
  if (semantic?.kind === "control_kill") {
    return { className: "oc-studio-well rounded-xl" };
  }
  return { className: "oc-swarm-studio-card rounded-xl hover:border-border-strong" };
}

function PostRowFoldableBody({
  seq,
  isBrief,
  expanded,
  isLong,
  rawLength,
  displayText,
  onMention,
  onChannel,
  onJumpSeq,
  onToggleExpand,
}: {
  seq: number;
  isBrief: boolean;
  expanded: boolean;
  isLong: boolean;
  rawLength: number;
  displayText: string;
  onMention: (name: string) => void;
  onChannel: (ch: string) => void;
  onJumpSeq: (seq: number) => void;
  onToggleExpand: () => void;
}) {
  return (
    <>
      {(!isBrief || expanded) && (
        <div
          data-testid={isLong && !expanded ? `swarm-post-folded-${seq}` : undefined}
          className={cn("relative", isLong && !expanded && "max-h-72 overflow-hidden")}
        >
          <InteractivePostBody text={displayText} onMention={onMention} onChannel={onChannel} onJumpSeq={onJumpSeq} />
          {isLong && !expanded && (
            <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-surface via-surface/85 to-transparent" />
          )}
        </div>
      )}
      {isLong && (
        <button
          type="button"
          data-testid={`swarm-post-expand-${seq}`}
          onClick={onToggleExpand}
          className="mt-2 text-caption font-medium text-accent hover:underline"
        >
          {expanded ? "收起长文" : `展开全文（共 ${rawLength} 字）`}
        </button>
      )}
    </>
  );
}

export const PostRow = memo(function PostRow({
  post,
  members,
  highlighted,
  optimistic = false,
  optimisticDelivery,
  onMention,
  onChannel,
  onJumpSeq,
  onQuote,
  registerRowRef,
}: {
  post: SwarmBoardPost;
  members?: readonly SwarmMemberSnapshot[];
  highlighted: boolean;
  optimistic?: boolean;
  optimisticDelivery?: SwarmWakeDelivery;
  onMention: (name: string) => void;
  onChannel: (ch: string) => void;
  onJumpSeq: (seq: number) => void;
  onQuote?: (post: SwarmBoardPost) => void;
  registerRowRef: (seq: number, el: HTMLDivElement | null) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const toast = useToast();

  useEffect(() => {
    registerRowRef(post.seq, rowRef.current);
    return () => registerRowRef(post.seq, null);
  }, [post.seq, registerRowRef]);

  const clock = formatPostClock(post.time);
  const semantic = useMemo(() => classifySwarmPost(post), [post]);
  const briefMeta = useMemo(() => detectSwarmBriefPost(post, members), [post, members]);
  const p2p = useMemo(() => detectSwarmP2PHandoff(post, members), [post, members]);
  const display = useMemo(() => humanizeSwarmPostDisplay(post), [post]);
  const author = !display.isSystemSender && crewPostAuthor(post.agent, members);
  const isLong = useMemo(() => isPostTextLong(briefMeta.isBrief, display.displayText), [briefMeta.isBrief, display.displayText]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(post.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast("复制失败，请手动选中文本复制", "error");
    }
  };

  const postSurface = resolvePostRowSurface(highlighted, semantic, briefMeta.isBrief);

  return (
    <div
      ref={rowRef}
      data-swarm-post-seq={post.seq}
      data-swarm-post-kind={briefMeta.isBrief ? "brief" : (semantic?.kind ?? undefined)}
      data-swarm-optimistic={optimistic ? "true" : undefined}
      data-tone={postSurface.tone}
      data-edge={postSurface.edge}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "oc-stagger-in group px-4 py-3 transition-[background-color,border-color,box-shadow] duration-150",
        postSurface.className,
      )}
    >
      <div className={cn("flex flex-wrap items-center gap-1.5", (!briefMeta.isBrief || expanded) && "mb-2")}>
        <span className="font-mono text-micro text-faint/80 tabular-nums">
          #{post.seq}
        </span>
        {display.isSystemSender ? (
          <span
            data-testid={`swarm-post-system-author-${post.seq}`}
            className="inline-flex items-center rounded-full border border-border bg-hover px-2.5 py-0.5 text-caption font-medium text-muted"
          >
            {display.senderLabel}
          </span>
        ) : (
          <button
            type="button"
            data-testid={`swarm-post-member-author-${post.seq}`}
            onClick={() => onMention(post.agent)}
            className="inline-flex min-h-8 min-w-0 max-w-full items-center gap-1.5 rounded-lg px-1 text-meta font-semibold text-fg hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            {author && <CrewAvatar kind={resolveStudioRoleMeta(author).desk} size="message" resting={isArchivedSwarmMember(author)} />}
            <span className="truncate">{display.senderLabel}</span>
          </button>
        )}
        <PostRowMetaBadges
          post={post}
          briefMeta={briefMeta}
          p2p={p2p}
          semantic={semantic}
          hideSemanticBadge={Boolean(display.isSystemSender && semantic && display.senderLabel === semantic.label)}
          optimistic={optimistic}
          optimisticDelivery={optimisticDelivery}
          expanded={expanded}
          onMention={onMention}
          onChannel={onChannel}
          onToggleExpand={() => setExpanded((v) => !v)}
        />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {briefMeta.isBrief && (
            <button
              type="button"
              data-testid={`swarm-post-expand-${post.seq}`}
              onClick={() => setExpanded((v) => !v)}
              className="rounded-full px-2 py-0.5 text-caption font-medium text-accent transition-colors hover:bg-accent-soft"
            >
              {expanded ? "收起任务书" : `展开（${post.text.length} 字）`}
            </button>
          )}
          {clock && <span className="font-mono text-micro text-faint tabular-nums">{clock}</span>}
          {onQuote && <SwarmPostQuoteAction post={post} onQuote={onQuote} />}
          <button
            type="button"
            onClick={() => void copy()}
            aria-label="复制讨论内容"
            title="复制"
            className="flex size-7 items-center justify-center rounded-full text-faint opacity-0 transition-[background-color,border-color,color,opacity] hover:bg-hover hover:text-fg group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:size-9 [@media(hover:none)]:opacity-100"
          >
            {copied ? <Check size={12} className="oc-check-pop text-success" /> : <Copy size={12} />}
          </button>
        </div>
      </div>
      <PostRowFoldableBody
        seq={post.seq}
        isBrief={briefMeta.isBrief}
        expanded={expanded}
        isLong={isLong}
        rawLength={post.text.length}
        displayText={display.displayText}
        onMention={onMention}
        onChannel={onChannel}
        onJumpSeq={onJumpSeq}
        onToggleExpand={() => setExpanded((v) => !v)}
      />
    </div>
  );
});
