import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import type { MediaGenerationJob } from "@openclaude/protocol/mediaGeneration";
import { useEffect, useMemo, useRef, useState } from "react";
import type { InflightDelegateItem } from "../../lib/chat/inflightDelegates";
import type { ChatMessage, LiveTurnTokenUsageSnapshot } from "../../lib/chat/model";
import type {
  SessionBgCommandItem,
  SessionCronItem,
  SessionMuseJobItem,
} from "../../lib/chat/sessionBackgroundTasks";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { SwarmOpenRequest } from "../../lib/chat/swarmDetect";
import { latestSwarmCard } from "../../lib/chat/swarmDetect";
import { useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { extractLatestTodos } from "./todoExtract";
import { currentTurnSettled } from "../../lib/chat/turnSegment";

const LiveAgentCapsuleLazy = createRetryableLazy(() => import("./LiveAgentCapsule"));

export type PinnedHudStackProps = {
  timelineMessages: ChatMessage[];
  chatVersion: number;
  wsSending: boolean;
  tokenUsage?: LiveTurnTokenUsageSnapshot;
  delegateItems: InflightDelegateItem[];
  onDismissDelegate: (id: string) => void;
  onCancelDelegate?: (jobId: string) => Promise<boolean>;
  onStopTurn?: () => void;
  latestSwarm: SwarmSnapshot | null;
  latestSwarmCardId?: string;
  latestSwarmBlockId?: string;
  latestSwarmKey?: string | null;
  dismissedSwarmKey?: string | null;
  onOpenSwarmBoard: (req: SwarmOpenRequest) => void;
  onDismissSwarm?: (key: string) => void;
  chatScrollParent?: HTMLElement | null;
  inlineSwarmVisible?: boolean;
  museJobs?: SessionMuseJobItem[];
  mediaJobs?: MediaGenerationJob[];
  bgCommands?: SessionBgCommandItem[];
  sessionCrons?: SessionCronItem[];
  onCancelMuseJob?: (jobId: string) => Promise<boolean>;
  onDismissMuseJob?: (jobId: string) => void;
  onCancelMediaJob?: (jobId: string) => Promise<boolean>;
  onCancelBgCommand?: (entryId: string) => Promise<boolean>;
  onToggleSessionCron?: (cronId: string, enabled: boolean) => Promise<boolean>;
  onDeleteSessionCron?: (cronId: string) => Promise<boolean>;
};

const INLINE_SWARM_ACTIVE_SELECTOR = '[data-swarm-inline-active="true"]';

function findActiveInlineSwarmElement(
  scrollParent: HTMLElement,
  swarmId: string | undefined,
): Element | null {
  const candidates = scrollParent.querySelectorAll(INLINE_SWARM_ACTIVE_SELECTOR);
  if (candidates.length === 0) return null;
  if (swarmId) {
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i]!;
      if (el.getAttribute("data-swarm-id") === swarmId) return el;
    }
  }
  return candidates[candidates.length - 1] ?? null;
}

function useInlineSwarmVisible(opts: {
  explicitVisible: boolean | undefined;
  chatScrollParent: HTMLElement | null | undefined;
  swarmActive: boolean;
  swarmId: string | undefined;
  chatVersion: number;
  latestSwarmKey: string | null | undefined;
}): boolean {
  const { explicitVisible, chatScrollParent, swarmActive, swarmId, chatVersion, latestSwarmKey } = opts;
  const [observedVisible, setObservedVisible] = useState(false);
  const syncTargetRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (
      explicitVisible !== undefined ||
      !swarmActive ||
      !chatScrollParent ||
      typeof IntersectionObserver === "undefined"
    ) {
      syncTargetRef.current = null;
      setObservedVisible(false);
      return;
    }

    let observedEl: Element | null = null;
    let rafId = 0;

    const io = new IntersectionObserver(
      (entries) => {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i]!;
          if (!observedEl || entry.target === observedEl) {
            setObservedVisible(entry.isIntersecting);
            break;
          }
        }
      },
      { root: chatScrollParent, threshold: 0.15 },
    );

    const syncTarget = () => {
      const nextEl = findActiveInlineSwarmElement(chatScrollParent, swarmId);
      if (nextEl === observedEl) return;
      if (observedEl) io.unobserve(observedEl);
      observedEl = nextEl;
      setObservedVisible(false);
      if (observedEl) io.observe(observedEl);
    };

    syncTargetRef.current = syncTarget;
    syncTarget();

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncTarget();
      });
    };

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleSync)
        : null;
    mo?.observe(chatScrollParent, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-swarm-inline-active", "data-swarm-id"],
    });

    return () => {
      syncTargetRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      mo?.disconnect();
      io.disconnect();
    };
  }, [explicitVisible, chatScrollParent, swarmActive, swarmId, latestSwarmKey]);

  useEffect(() => {
    void chatVersion;
    syncTargetRef.current?.();
  }, [chatVersion]);

  if (explicitVisible !== undefined) return explicitVisible;
  return swarmActive && observedVisible;
}

/**
 * Zero-cost gatekeeper above the Composer: stays out of the first-screen modulepreload
 * graph while idle and lazy-loads LiveAgentCapsule (plus swarmUtils/icons/CSS) only when
 * at least one live signal (Swarm / Delegate / Media / BgCmd / Schedule / Task) is active.
 */
export function PinnedHudStack(props: PinnedHudStackProps) {
  const {
    timelineMessages: propTimelineMessages,
    chatVersion: propChatVersion,
    wsSending,
    delegateItems,
    latestSwarm: propLatestSwarm,
    latestSwarmCardId: propLatestSwarmCardId,
    latestSwarmBlockId: propLatestSwarmBlockId,
    latestSwarmKey: propLatestSwarmKey,
    tokenUsage: propTokenUsage,
    chatScrollParent,
    inlineSwarmVisible: inlineSwarmVisibleProp,
    museJobs = [],
    mediaJobs = [],
    bgCommands = [],
    sessionCrons = [],
  } = props;

  const liveCtx = useChatLiveContext();
  const propSwarmActive = Boolean(
    propLatestSwarm && (propLatestSwarm.phase === "starting" || propLatestSwarm.phase === "running"),
  );
  const canLive = Boolean(
    liveCtx && !liveCtx.demo && liveCtx.activeId && liveCtx.source.subscribeLive && (wsSending || propSwarmActive),
  );
  const liveVersion = useChatLiveVersion(liveCtx?.source, canLive);
  const chatVersion = canLive ? liveVersion : propChatVersion;

  const liveRawMessages = canLive && liveCtx?.activeId
    ? liveCtx.source.getMessages(liveCtx.activeId)
    : null;
  const timelineMessages = useMemo(() => {
    void chatVersion;
    if (!liveRawMessages) return propTimelineMessages;
    return liveRawMessages.filter((m) => !(m.role === "user" && m.status === "queued"));
  }, [liveRawMessages, propTimelineMessages, chatVersion]);
  const liveSwarmCard = useMemo(() => {
    void chatVersion;
    return liveRawMessages ? latestSwarmCard(liveRawMessages) : null;
  }, [liveRawMessages, chatVersion]);
  const latestSwarm = liveSwarmCard?.snapshot ?? propLatestSwarm;
  const latestSwarmCardId = liveSwarmCard?.messageId ?? propLatestSwarmCardId;
  const latestSwarmBlockId = liveSwarmCard?.blockId ?? propLatestSwarmBlockId;
  const latestSwarmKey = liveSwarmCard
    ? `${liveSwarmCard.blockId ?? liveSwarmCard.messageId}:${liveSwarmCard.snapshot.swarmId}`
    : propLatestSwarmKey;
  const tokenUsage =
    (canLive && liveCtx?.activeId ? liveCtx.source.getSession(liveCtx.activeId)?._liveTurnUsage?.usage : undefined) ??
    propTokenUsage;

  const { todos, settled } = useMemo(() => {
    void chatVersion;
    const todos = extractLatestTodos(timelineMessages);
    // Only a pending task outside a live turn needs historical settlement.
    const settled = !wsSending && todos.some((t) => t.status !== "completed") &&
      currentTurnSettled(timelineMessages);
    return { todos, settled };
  }, [timelineMessages, chatVersion, wsSending]);

  // Only keep the floating HUD pinned while a swarm is actively running AND its inline card isn't visible in viewport.
  const swarmActive = Boolean(latestSwarm && (latestSwarm.phase === "starting" || latestSwarm.phase === "running"));
  const inlineSwarmVisible = useInlineSwarmVisible({
    explicitVisible: inlineSwarmVisibleProp,
    chatScrollParent,
    swarmActive,
    swarmId: latestSwarm?.swarmId,
    chatVersion,
    latestSwarmKey,
  });
  const hasSwarm = swarmActive && !inlineSwarmVisible;
  const hasDelegate = delegateItems.length > 0;
  const hasMedia = museJobs.length > 0 || mediaJobs.length > 0;
  // 当前回合正在执行时不重复弹出后台命令胶囊，仅对脱离当前回合的独立/残留后台任务展示
  const visibleBgCommands = wsSending ? [] : bgCommands;
  const hasBgCmd = visibleBgCommands.length > 0;
  const hasSchedule = sessionCrons.length > 0;
  const hasTask = todos.some((t) => t.status !== "completed") && (!settled || wsSending);

  if (!hasSwarm && !hasDelegate && !hasMedia && !hasBgCmd && !hasSchedule && !hasTask) {
    return null;
  }

  return (
    <LazyBoundary fallback={null}>
      <LiveAgentCapsuleLazy
        {...props}
        timelineMessages={timelineMessages}
        tokenUsage={tokenUsage}
        latestSwarm={latestSwarm}
        latestSwarmCardId={latestSwarmCardId}
        latestSwarmBlockId={latestSwarmBlockId}
        latestSwarmKey={latestSwarmKey}
        inlineSwarmVisible={inlineSwarmVisible}
        museJobs={museJobs}
        mediaJobs={mediaJobs}
        bgCommands={visibleBgCommands}
        sessionCrons={sessionCrons}
        todos={todos}
        settled={settled}
      />
    </LazyBoundary>
  );
}
