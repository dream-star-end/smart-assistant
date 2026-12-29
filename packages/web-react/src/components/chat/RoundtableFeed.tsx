/**
 * RoundtableFeed — Soft Studio 按轮次分组折叠的圆桌讨论流（OCV5-1113）。
 *
 * 支持：
 *   - 按轮次分组与柔和折叠/展开；
 *   - 编辑感发言卡片（为主模型组局 / Carbon 裁判 / 主席配细腻左侧微色条与柔光底）；
 *   - 第 1 轮盲投等待遮罩态与统一亮牌态；
 *   - 观点标签徽章、单贴引用按钮、Markdown 富文本与 `@席位` / `#序号` 页内导航。
 */
import type { SwarmBoardPost, SwarmMemberSnapshot, SwarmSnapshot } from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  Compass,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Lock,
  PauseCircle,
  Scale,
  User,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { Markdown } from "../../hooks/sharedRenderers";
import { Badge } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { SolarIcon } from "../ui/SolarIcons";
import { hasRichMarkdown, linkifySwarmMarkdownTokens } from "./SwarmBoardRows";
import { SwarmPostQuoteAction } from "./SwarmPostQuoteAction";
import {
  groupRoundtablePostsByRound,
  roundtableMemberDisplayName,
  roundtablePostTagMeta,
} from "./roundtableUtils";
import {
  memberFailureText,
  formatPostClock,
  humanizeSwarmModel,
  swarmMemberStyle,
  tokenizeSwarmInlineText,
} from "./swarmUtils";

function RoundtablePostBody({
  text,
  onMention,
  onJumpSeq,
}: {
  text: string;
  onMention?: (name: string) => void;
  onJumpSeq?: (seq: number) => void;
}) {
  const isRich = useMemo(() => hasRichMarkdown(text), [text]);
  const linkified = useMemo(() => (isRich ? linkifySwarmMarkdownTokens(text) : text), [isRich, text]);
  const keyedTokens = useMemo(() => {
    if (isRich) return [];
    let offset = 0;
    return tokenizeSwarmInlineText(text).map((tok) => {
      const key = `${tok.kind}-${offset}`;
      offset += tok.value.length;
      return { tok, key };
    });
  }, [isRich, text]);

  const handleAnchorActivation = (target: EventTarget | null, preventDefault: () => void) => {
    const anchor = (target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("#swarm-mention:")) {
      preventDefault();
      onMention?.(decodeURIComponent(href.slice("#swarm-mention:".length)));
    } else if (href.startsWith("#swarm-seq:")) {
      preventDefault();
      const seq = Number.parseInt(href.slice("#swarm-seq:".length), 10);
      if (Number.isFinite(seq) && seq > 0) onJumpSeq?.(seq);
    }
  };

  if (isRich) {
    return (
      <div
        className="prose-sm max-w-none break-words text-meta leading-relaxed text-fg/95"
        onClick={(e) => handleAnchorActivation(e.target, () => e.preventDefault())}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            handleAnchorActivation(e.target, () => e.preventDefault());
          }
        }}
      >
        <Markdown>{linkified}</Markdown>
      </div>
    );
  }

  return (
    <p className="whitespace-pre-wrap break-words text-meta leading-relaxed text-fg/95">
      {keyedTokens.map(({ tok, key }) => {
        if (tok.kind === "mention" && tok.target !== "all") {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onMention?.(tok.target)}
              className="mx-0.5 inline-flex items-center rounded bg-accent-soft px-1 py-0 text-caption font-medium text-accent hover:bg-accent/20"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "seq") {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onJumpSeq?.(tok.seq)}
              className="mx-0.5 inline-flex items-center rounded bg-hover px-1 py-0 font-mono text-caption text-muted hover:text-fg"
            >
              {tok.value}
            </button>
          );
        }
        return <span key={key}>{tok.value}</span>;
      })}
    </p>
  );
}

function resolveRoundtablePostMeta(
  post: SwarmBoardPost,
  member: SwarmMemberSnapshot | undefined,
  plannerModel: string | undefined,
  devMode: boolean,
) {
  const lowerAgent = post.agent.toLowerCase();
  const isUser = post.tag === "user" || lowerAgent === "user";
  const isBriefing = post.tag === "briefing" || lowerAgent === "chair-planner";
  const isJudge =
    !isBriefing &&
    (post.tag === "judge" || lowerAgent.includes("judge") || lowerAgent === "carbon-judge");
  const postKind = isBriefing ? "briefing" : isJudge ? "judge" : isUser ? "user" : "seat";
  const speakerLabel = isUser
    ? "主席（你）"
    : isBriefing
      ? "主模型组局"
      : isJudge
        ? member?.displayName || (devMode ? "Carbon 裁判" : "圆桌主持人")
        : member
          ? roundtableMemberDisplayName(member)
          : post.agent;
  const modelText = isBriefing
    ? humanizeSwarmModel(plannerModel)
    : member?.model
      ? humanizeSwarmModel(member.model)
      : "";
  return { isUser, isBriefing, isJudge, postKind, speakerLabel, modelText };
}

const RoundtablePostCard = memo(function RoundtablePostCard({
  post,
  member,
  plannerModel,
  blindMasked,
  highlighted,
  onMention,
  onJumpSeq,
  onQuote,
  registerRowRef,
}: {
  post: SwarmBoardPost;
  member: SwarmMemberSnapshot | undefined;
  plannerModel?: string;
  blindMasked: boolean;
  highlighted: boolean;
  onMention?: (name: string) => void;
  onJumpSeq?: (seq: number) => void;
  onQuote?: (post: SwarmBoardPost) => void;
  registerRowRef?: (seq: number, el: HTMLDivElement | null) => void;
}) {
  const [devMode] = useDeveloperMode();
  const { isUser, isBriefing, isJudge, postKind, speakerLabel, modelText } =
    resolveRoundtablePostMeta(post, member, plannerModel, devMode);
  const tagMeta = roundtablePostTagMeta(post.tag);
  const style = swarmMemberStyle(post.agent, member?.role);
  const clock = formatPostClock(post.time);

  const cardTone = isBriefing ? "info" : isJudge || highlighted ? "accent" : undefined;

  return (
    <div
      ref={(el) => registerRowRef?.(post.seq, el)}
      data-testid={`roundtable-post-${post.seq}`}
      data-blind-hidden={blindMasked ? "true" : undefined}
      data-post-tag={post.tag ?? undefined}
      data-kind={postKind}
      data-highlighted={highlighted ? "true" : undefined}
      data-tone={cardTone}
      data-edge={isBriefing || isJudge ? "left" : undefined}
      className={cn(
        "relative rounded-xl px-3.5 py-3 transition-colors",
        highlighted
          ? "oc-studio-tint ring-2 ring-accent/25"
          : isBriefing || isJudge
            ? "oc-studio-tint"
            : isUser
              ? "oc-studio-well border-l-[3px] border-l-fg/45"
              : "border border-border/75 bg-surface shadow-soft",
      )}
    >
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => !isUser && !isJudge && !isBriefing && onMention?.(post.agent)}
          disabled={isUser || isJudge || isBriefing || !onMention}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-caption font-semibold transition-opacity disabled:cursor-default",
            isUser
              ? "border-fg/15 bg-fg/[0.07] text-fg"
              : isBriefing
                ? "border-info/25 bg-info-soft text-info"
                : isJudge
                  ? "border-accent/25 bg-accent-soft text-accent"
                  : style.badge,
          )}
        >
          {isUser ? (
            <User size={11} aria-hidden />
          ) : isBriefing ? (
            <Compass size={11} aria-hidden />
          ) : isJudge ? (
            <Scale size={11} aria-hidden />
          ) : member?.model ? (
            <ModelFamilyIcon model={member.model} size={11} className="shrink-0" />
          ) : null}
          <span>{speakerLabel}</span>
        </button>

        {tagMeta && (
          <span
            data-testid={`roundtable-post-tag-${post.seq}`}
            className={cn(
              "inline-flex items-center rounded-full border px-1.5 py-0 text-micro font-medium",
              tagMeta.className,
            )}
          >
            {tagMeta.label}
          </span>
        )}

        {modelText && !isUser && (
          <span className="hidden truncate text-micro text-faint sm:inline">{modelText}</span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span className="font-mono text-micro text-faint/80 tabular-nums">#{post.seq}</span>
          {clock && (
            <span className="font-mono text-micro text-faint tabular-nums">{clock}</span>
          )}
          {!blindMasked && onQuote && (
            <SwarmPostQuoteAction post={post} onQuote={onQuote} />
          )}
        </div>
      </div>

      {blindMasked ? (
        <div
          data-testid={`roundtable-blind-placeholder-${post.seq}`}
          data-tone="warning"
          className="oc-studio-tint flex items-center gap-2 rounded-lg border-dashed px-3 py-2.5 text-caption text-muted"
        >
          <Lock size={13} aria-hidden className="shrink-0 text-warning" />
          <span>已提交独立盲投观点，等待第 1 轮全员完成后统一亮牌。</span>
        </div>
      ) : (
        <RoundtablePostBody text={post.text} onMention={onMention} onJumpSeq={onJumpSeq} />
      )}
    </div>
  );
});

function RoundtableArchivePathRow({
  label,
  path,
  pathTestId,
  copyTestId,
}: {
  label: string;
  path: string;
  pathTestId: string;
  copyTestId: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Clipboard unavailable in restricted context; path remains selectable.
    }
  };

  return (
    <div className="oc-studio-well flex items-center gap-2.5 rounded-xl px-3 py-2 text-left">
      <FileText size={14} aria-hidden className="shrink-0 text-accent" />
      <div className="min-w-0 flex-1">
        <div className="text-micro font-medium text-muted">{label}</div>
        <div
          data-testid={pathTestId}
          title={path}
          className="select-all truncate font-mono text-caption text-fg"
        >
          {path}
        </div>
      </div>
      <button
        type="button"
        data-testid={copyTestId}
        onClick={() => void handleCopy()}
        aria-label={`复制${label}路径`}
        className="oc-swarm-studio-cta oc-spring-press inline-flex shrink-0 items-center gap-1 rounded-full border border-border-strong bg-surface px-2.5 py-1 text-micro font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated"
      >
        {copied ? (
          <>
            <Check size={12} aria-hidden className="text-success" />
            <span className="text-success">已复制</span>
          </>
        ) : (
          <>
            <Copy size={12} aria-hidden />
            <span>复制路径</span>
          </>
        )}
      </button>
    </div>
  );
}

function RoundtableFeedMemberError({ member }: { member: SwarmMemberSnapshot }) {
  const displayName = roundtableMemberDisplayName(member);
  const modelText = humanizeSwarmModel(member.model);
  const errorDetail = memberFailureText(member);
  return (
    <div
      data-testid="roundtable-feed-member-error"
      className="oc-callout oc-callout-danger mx-auto my-6 max-w-xl rounded-2xl p-4 text-left"
    >
      <div className="flex items-start gap-2.5">
        <span className="oc-icon-badge oc-icon-badge-danger mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl">
          <AlertTriangle size={16} aria-hidden />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body font-semibold text-fg">{displayName}</span>
            <Badge tone="danger" size="sm" className="py-0 text-micro">
              席位执行异常
            </Badge>
          </div>
          {modelText && (
            <div className="flex items-center gap-1 text-caption text-muted">
              {member.model && (
                <ModelFamilyIcon model={member.model} size={12} className="shrink-0" />
              )}
              <span>{modelText}</span>
            </div>
          )}
        </div>
      </div>
      <div className="oc-surface-recessed mt-3 rounded-xl px-3 py-2.5">
        <p className="select-text whitespace-pre-wrap break-words text-meta leading-relaxed text-danger">
          {errorDetail}
        </p>
      </div>
      <p className="mt-2.5 text-caption text-muted">
        该席位本轮未产生有效发言，可点击上方「查看全员」继续浏览其他席位讨论。
      </p>
    </div>
  );
}

function RoundtableFeedArchivedEmpty({
  isError,
  isConcluded,
  isPaused,
  hasArchivedPosts,
  archivedCount,
  devMode,
  transcriptPath,
  resolutionPath,
}: {
  isError: boolean;
  isConcluded: boolean;
  isPaused: boolean;
  hasArchivedPosts: boolean;
  archivedCount: number;
  devMode: boolean;
  transcriptPath: string;
  resolutionPath: string;
}) {
  const archiveSuffix = devMode ? "（快照未内嵌全文）" : "（完整记录见下方纪要文件）";
  const heading = isError
    ? hasArchivedPosts
      ? `本场圆桌异常结束，共 ${archivedCount} 条讨论记录已归档${archiveSuffix}`
      : "本场圆桌异常结束"
    : isConcluded
      ? hasArchivedPosts
        ? `本场圆桌已完成，共 ${archivedCount} 条讨论记录已归档${archiveSuffix}`
        : "本场圆桌已完成"
      : isPaused
        ? `本场圆桌已暂停，共 ${archivedCount} 条讨论记录已归档${archiveSuffix}`
        : `共 ${archivedCount} 条讨论记录已归档${archiveSuffix}`;
  const description =
    isError && !hasArchivedPosts
      ? "本场圆桌未产生有效讨论记录，可查看上方席位状态或重新发起讨论。"
      : hasArchivedPosts
        ? "右侧活体白板保留了核心共识、分歧与决议摘要；如需查阅逐条发言全文，可查看下方归档纪要文件。"
        : "右侧活体白板与决议摘要已保留本场结论。";

  return (
    <div
      data-testid="roundtable-feed-archived"
      className="oc-studio-well mx-auto my-6 flex max-w-xl flex-col items-center gap-3 rounded-2xl px-5 py-6 text-center shadow-soft"
    >
      <span
        data-tone={isError ? "danger" : isConcluded ? "success" : "accent"}
        className={cn(
          "oc-icon-badge oc-swarm-studio-orb flex size-10 items-center justify-center rounded-2xl",
          isError
            ? "oc-icon-badge-danger"
            : isConcluded
              ? "oc-icon-badge-success"
              : "oc-icon-badge-accent",
        )}
      >
        {isError ? (
          <AlertTriangle size={20} aria-hidden />
        ) : isConcluded ? (
          <CheckCircle2 size={20} aria-hidden />
        ) : (
          <Archive size={20} aria-hidden />
        )}
      </span>
      <div className="space-y-1">
        <p className="text-body font-semibold text-fg">{heading}</p>
        <p className="text-caption leading-relaxed text-muted">{description}</p>
      </div>
      {(transcriptPath || resolutionPath) && (
        <div className="mt-1 w-full space-y-2">
          {transcriptPath && (
            <RoundtableArchivePathRow
              label="完整圆桌纪要"
              path={transcriptPath}
              pathTestId="roundtable-archive-transcript-path"
              copyTestId="roundtable-copy-transcript-path"
            />
          )}
          {resolutionPath && (
            <RoundtableArchivePathRow
              label="圆桌决议书"
              path={resolutionPath}
              pathTestId="roundtable-archive-resolution-path"
              copyTestId="roundtable-copy-resolution-path"
            />
          )}
        </div>
      )}
    </div>
  );
}

export type RoundtableFeedProps = {
  snapshot: SwarmSnapshot;
  posts: readonly SwarmBoardPost[];
  selectedMember?: string | null;
  highlightedSeq?: number | null;
  onMention?: (name: string) => void;
  onJumpSeq?: (seq: number) => void;
  onQuote?: (post: SwarmBoardPost) => void;
  registerRowRef?: (seq: number, el: HTMLDivElement | null) => void;
  onInspectFirstFailed?: () => void;
  onAdjustModelRetry?: () => void;
  onFollowUpRetry?: () => void;
};

export function RoundtableFeed({
  snapshot,
  posts,
  selectedMember = null,
  highlightedSeq = null,
  onMention,
  onJumpSeq,
  onQuote,
  registerRowRef,
  onInspectFirstFailed,
  onAdjustModelRetry,
  onFollowUpRetry,
}: RoundtableFeedProps) {
  const [devMode] = useDeveloperMode();
  const blindOpeningRevealed = Boolean(snapshot.roundtable?.blindOpeningRevealed);
  const groups = useMemo(() => groupRoundtablePostsByRound(posts), [posts]);
  const [collapsedRounds, setCollapsedRounds] = useState<ReadonlySet<number>>(() => new Set());

  const memberMap = useMemo(() => {
    const map = new Map<string, SwarmMemberSnapshot>();
    for (const m of snapshot.members) {
      map.set(m.name.toLowerCase(), m);
    }
    return map;
  }, [snapshot.members]);

  const selectedMemberObj = selectedMember
    ? memberMap.get(selectedMember.toLowerCase())
    : undefined;
  const liveMembers = useMemo(
    () => snapshot.members.filter((m) => m.status !== "killed"),
    [snapshot.members],
  );
  const allLiveFailed =
    liveMembers.length > 0 &&
    liveMembers.every((m) => Boolean(m.failed)) &&
    liveMembers.every((m) => m.status !== "working");

  // If a highlighted post sits inside a collapsed round, auto-expand that round.
  useEffect(() => {
    if (!highlightedSeq) return;
    const hit = posts.find((p) => p.seq === highlightedSeq);
    if (!hit) return;
    const targetRound = typeof hit.round === "number" && hit.round >= 0 ? hit.round : 1;
    setCollapsedRounds((prev) => {
      if (!prev.has(targetRound)) return prev;
      const next = new Set(prev);
      next.delete(targetRound);
      return next;
    });
  }, [highlightedSeq, posts]);

  const toggleRound = (round: number) => {
    setCollapsedRounds((prev) => {
      const next = new Set(prev);
      if (next.has(round)) next.delete(round);
      else next.add(round);
      return next;
    });
  };

  if (posts.length === 0) {
    if (selectedMemberObj?.failed) {
      return <RoundtableFeedMemberError member={selectedMemberObj} />;
    }

    if (snapshot.posts.length === 0 && allLiveFailed) {
      return (
        <div
          data-testid="roundtable-feed-all-failed"
          className="oc-callout oc-callout-danger mx-auto my-6 flex max-w-xl flex-col items-center gap-2.5 rounded-2xl p-5 text-center"
        >
          <span className="oc-icon-badge oc-icon-badge-danger flex size-10 items-center justify-center rounded-2xl">
            <AlertTriangle size={20} aria-hidden />
          </span>
          <p className="text-body font-semibold text-fg">本轮圆桌席位均执行异常</p>
          <p className="text-caption text-muted">
            请查看异常席位的具体报错信息，或更换可用模型后重新发起讨论。
          </p>
          {(onAdjustModelRetry || onInspectFirstFailed || onFollowUpRetry) && (
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              {onAdjustModelRetry && (
                <button
                  type="button"
                  data-testid="roundtable-all-failed-adjust-model"
                  onClick={onAdjustModelRetry}
                  className="oc-spring-press inline-flex min-h-10 items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-caption font-medium text-accent-fg hover:opacity-90 sm:min-h-8"
                >
                  调整模型并邀人重试
                </button>
              )}
              {onInspectFirstFailed && (
                <button
                  type="button"
                  data-testid="roundtable-all-failed-inspect-seat"
                  onClick={onInspectFirstFailed}
                  className="oc-spring-press inline-flex min-h-10 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3.5 py-1.5 text-caption font-medium text-fg hover:bg-hover sm:min-h-8"
                >
                  查看报错详情
                </button>
              )}
              {!onAdjustModelRetry && onFollowUpRetry && (
                <button
                  type="button"
                  data-testid="roundtable-all-failed-followup"
                  onClick={onFollowUpRetry}
                  className="oc-spring-press inline-flex min-h-10 items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-caption font-medium text-accent-fg hover:opacity-90 sm:min-h-8"
                >
                  返回主线调整模型重试
                </button>
              )}
            </div>
          )}
        </div>
      );
    }

    const rtStage = snapshot.roundtable?.stage;
    const isError = snapshot.phase === "error";
    const isPaused = rtStage === "paused_for_user" || snapshot.phase === "interrupted";
    const isConcluded = rtStage === "concluded" || (snapshot.phase === "completed" && !isPaused);
    const archivedCount = Math.max(snapshot.truncatedPosts ?? 0, snapshot.totalPosts ?? 0);
    const hasArchivedPosts = (snapshot.truncatedPosts ?? 0) > 0 || snapshot.totalPosts > 0;
    const transcriptPath = snapshot.roundtable?.transcriptPath?.trim() || "";
    const resolutionPath = snapshot.roundtable?.resolutionPath?.trim() || "";

    if (snapshot.posts.length === 0 && (isConcluded || isError || hasArchivedPosts)) {
      return (
        <RoundtableFeedArchivedEmpty
          isError={isError}
          isConcluded={isConcluded}
          isPaused={isPaused}
          hasArchivedPosts={hasArchivedPosts}
          archivedCount={archivedCount}
          devMode={devMode}
          transcriptPath={transcriptPath}
          resolutionPath={resolutionPath}
        />
      );
    }

    if (snapshot.posts.length === 0 && isPaused) {
      return (
        <div
          data-testid="roundtable-feed-paused-empty"
          className="oc-studio-well mx-auto my-6 flex max-w-xl flex-col items-center gap-2.5 rounded-2xl px-5 py-6 text-center shadow-soft"
        >
          <span
            data-tone="warning"
            className="oc-icon-badge oc-icon-badge-warning oc-swarm-studio-orb flex size-10 items-center justify-center rounded-2xl"
          >
            <PauseCircle size={20} aria-hidden />
          </span>
          <p className="text-body font-semibold text-fg">圆桌讨论已暂停</p>
          <p className="text-caption leading-relaxed text-muted">
            当前尚未产生席位发言，可在下方发送指示或点击「再辩一轮」继续推进讨论。
          </p>
        </div>
      );
    }

    if (snapshot.posts.length === 0 && rtStage === "planning") {
      const plannerModelLabel = humanizeSwarmModel(snapshot.roundtable?.plannerModel);
      return (
        <div
          data-testid="roundtable-feed-planning"
          className="oc-studio-well mx-auto my-6 flex max-w-xl flex-col items-center gap-2.5 rounded-2xl px-5 py-6 text-center shadow-soft"
        >
          <span
            data-tone="accent"
            className="oc-icon-badge oc-icon-badge-accent oc-swarm-studio-orb flex size-10 items-center justify-center rounded-2xl"
          >
            <Compass size={20} aria-hidden />
          </span>
          <div className="inline-flex items-center gap-2 text-body font-semibold text-fg">
            <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5 text-accent" aria-hidden>
              <span />
              <span />
              <span />
            </span>
            <span>主模型正在摸排与动态组局</span>
          </div>
          {plannerModelLabel && (
            <span
              data-testid="roundtable-feed-planning-model"
              className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-micro font-medium text-muted"
            >
              <ModelFamilyIcon
                model={snapshot.roundtable?.plannerModel ?? plannerModelLabel}
                size={11}
                className="shrink-0"
              />
              <span>{plannerModelLabel}</span>
            </span>
          )}
          <p className="text-caption leading-relaxed text-faint">
            正在按需核实议题背景、整理共享摸排简报，并为本场圆桌匹配专家席位、模型与思考强度…
          </p>
        </div>
      );
    }

    return (
      <div
        data-testid="roundtable-feed-empty"
        className="flex h-48 flex-col items-center justify-center gap-2 text-center"
      >
        <span
          data-tone="accent"
          className="oc-icon-badge oc-icon-badge-accent oc-swarm-studio-orb flex size-10 items-center justify-center rounded-2xl"
        >
          <SolarIcon name="team" size={20} tone="inherit" />
        </span>
        <p className="text-body font-medium text-fg">
          {snapshot.posts.length === 0 ? "圆桌席位正在独立思考" : "当前筛选条件下暂无匹配发言"}
        </p>
        <p className="text-caption text-faint">
          {snapshot.posts.length === 0
            ? "第 1 轮采用独立盲投，全员完成后将同步亮牌并进入交锋辩论"
            : "尝试取消席位筛选或清空搜索关键词"}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="roundtable-feed" className="space-y-3.5">
      {groups.map((group) => {
        const isCollapsed = collapsedRounds.has(group.round);
        const isBriefingRound = group.round === 0;
        const isBlindRound = group.round === 1;
        const hasHiddenInGroup =
          !blindOpeningRevealed && group.posts.some((p) => Boolean(p.blindHidden));

        return (
          <section
            key={group.round}
            data-testid={`roundtable-round-group-${group.round}`}
            className="oc-studio-well overflow-hidden rounded-2xl"
          >
            <button
              type="button"
              onClick={() => toggleRound(group.round)}
              aria-expanded={!isCollapsed}
              data-testid={`roundtable-round-toggle-${group.round}`}
              className="flex w-full items-center gap-2 border-b border-border/60 bg-surface/85 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/70"
            >
              <ChevronDown
                size={14}
                className={cn(
                  "shrink-0 text-faint transition-transform duration-150",
                  isCollapsed && "-rotate-90",
                )}
              />
              <span className="text-caption font-semibold text-fg">
                {isBriefingRound
                  ? "会前摸排与组局"
                  : `第 ${group.round} 轮 · ${isBlindRound ? "独立盲投" : "交锋辩论"}`}
              </span>
              <span className="font-mono text-micro text-faint tabular-nums">
                {isBriefingRound
                  ? `${group.posts.length} 条简报`
                  : `周期 ${group.cycle} · ${group.posts.length} 条发言`}
              </span>

              {isBlindRound && (
                <span
                  data-testid="roundtable-blind-status-badge"
                  className={cn(
                    "ml-auto inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium",
                    hasHiddenInGroup || !blindOpeningRevealed
                      ? "border-warning/30 bg-warning-soft text-warning"
                      : "border-success/30 bg-success-soft text-success",
                  )}
                >
                  {hasHiddenInGroup || !blindOpeningRevealed ? (
                    <>
                      <EyeOff size={10} aria-hidden />
                      <span>盲投进行中</span>
                    </>
                  ) : (
                    <>
                      <Eye size={10} aria-hidden />
                      <span>已统一亮牌</span>
                    </>
                  )}
                </span>
              )}
            </button>

            {!isCollapsed && (
              <div className="space-y-2.5 p-3">
                {group.posts.map((post) => {
                  const blindMasked = Boolean(post.blindHidden && !blindOpeningRevealed);
                  return (
                    <RoundtablePostCard
                      key={post.seq}
                      post={post}
                      member={memberMap.get(post.agent.toLowerCase())}
                      plannerModel={snapshot.roundtable?.plannerModel}
                      blindMasked={blindMasked}
                      highlighted={highlightedSeq === post.seq}
                      onMention={onMention}
                      onJumpSeq={onJumpSeq}
                      onQuote={onQuote}
                      registerRowRef={registerRowRef}
                    />
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
