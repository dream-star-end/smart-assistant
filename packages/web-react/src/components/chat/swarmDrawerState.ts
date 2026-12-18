import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type { RoundtableHandoffPayload, SwarmBoardPost, SwarmSnapshot } from "@openclaude/protocol/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import type { Agent } from "../../lib/agents";
import type { SwarmWakeDelivery } from "../../lib/api/wave4Api";
import type { AuthSession, PublicModel } from "../../lib/types";
import { useToast } from "../ui";
import { scrollContainerTo, snapScrollToBottomOnce } from "../../lib/chat/stickToBottom";
import { buildSwarmPostQuoteText, pickBestSwarmFollowUpPost } from "./SwarmPostQuoteAction";
import {
  detectSwarmAlerts,
  extractPendingKillTargets,
  getPreservedDirtyWorktrees,
  isSwarmActive,
  postMatchesMember,
  summarizeSwarmTelemetry,
} from "./swarmUtils";

export interface SwarmDrawerProps {
  open: boolean; onOpenChange: (open: boolean) => void; snapshot: SwarmSnapshot | null;
  sessionId?: string | null; auth?: AuthSession | null;
  initialFocusMember?: string | null; initialFocusChannel?: string | null; initialFocusSeq?: number | null;
  syncStale?: boolean; swarmMode?: boolean; onExitSwarmMode?: () => void;
  onStopSwarm?: () => void; onQuoteToComposer?: (text: string) => void;
  myAgents?: readonly Agent[];
  models?: readonly PublicModel[];
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveRoundtableTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
}

function resolveDrawerInitialFocus(
  snap: SwarmSnapshot | null,
  focusMember: string | null,
  focusChannel: string | null,
  focusSeq: number | null,
): { nextMember: string | null; nextChannel: string | null; focusedIsKilled: boolean; headSeq: number } {
  const targetPost = typeof focusSeq === "number" && focusSeq > 0 ? snap?.posts.find((p) => p.seq === focusSeq) : undefined;
  const nextChannel = targetPost
    ? focusChannel && (targetPost.channel || "main") === focusChannel ? focusChannel : null
    : (focusChannel ?? null);
  const nextMember = targetPost
    ? focusMember && postMatchesMember(targetPost, focusMember) ? focusMember : null
    : (focusMember ?? null);
  const focusedIsKilled = Boolean(
    nextMember && snap?.members.some((m) => isArchivedSwarmMember(m) && m.name.toLowerCase() === nextMember.toLowerCase()),
  );
  return { nextMember, nextChannel, focusedIsKilled, headSeq: snap?.posts[snap.posts.length - 1]?.seq ?? 0 };
}

function mergeOptimisticSwarmPosts(
  snapshotPosts: readonly SwarmBoardPost[] | undefined,
  optimisticPosts: readonly SwarmBoardPost[],
): { mergedPosts: readonly SwarmBoardPost[]; optimisticSeqSet: Set<number> } {
  if (!snapshotPosts) return { mergedPosts: [], optimisticSeqSet: new Set<number>() };
  if (optimisticPosts.length === 0) return { mergedPosts: snapshotPosts, optimisticSeqSet: new Set<number>() };
  const confirmedSeqs = new Set(snapshotPosts.map((p) => p.seq));
  const pending = optimisticPosts.filter((p) => !confirmedSeqs.has(p.seq));
  if (pending.length === 0) return { mergedPosts: snapshotPosts, optimisticSeqSet: new Set<number>() };
  const merged = [...snapshotPosts, ...pending].sort((a, b) => a.seq - b.seq);
  return { mergedPosts: merged, optimisticSeqSet: new Set(pending.map((p) => p.seq)) };
}

export function useSwarmDrawerState(props: SwarmDrawerProps) {
  const { open, onOpenChange, snapshot, auth: authProp, initialFocusMember = null, initialFocusChannel = null, initialFocusSeq = null, onExitSwarmMode, onQuoteToComposer } = props;
  const ctxAuth = useOptionalAuth();
  const effectiveAuth = authProp !== undefined ? authProp : ctxAuth;
  const [selectedMember, setSelectedMember] = useState<string | null>(initialFocusMember);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(initialFocusChannel);
  const [search, setSearch] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [showKilledRoster, setShowKilledRoster] = useState(false);
  const [followLatest, setFollowLatest] = useState(true);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [unreadNewCount, setUnreadNewCount] = useState(0);
  const [mobileTab, setMobileTab] = useState<"board" | "roster">("board");
  const [rtMobileTab, setRtMobileTab] = useState<"feed" | "whiteboard">("feed");
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [optimisticPosts, setOptimisticPosts] = useState<SwarmBoardPost[]>([]);
  const [optimisticDeliveries, setOptimisticDeliveries] = useState<Record<number, SwarmWakeDelivery>>({});
  const [localStopRequested, setLocalStopRequested] = useState<ReadonlySet<string>>(() => new Set());
  const toast = useToast();

  const contentRef = useRef<HTMLDivElement>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const postRefs = useRef(new Map<number, HTMLDivElement>());
  const highlightTimerRef = useRef<number | null>(null);
  const pendingJumpSeqRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<number | null>(null);
  const lastSeenSeqRef = useRef<number>(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  // Clear optimistic posts when switching to a different swarm or closing drawer.
  const currentSwarmId = snapshot?.swarmId ?? null;
  useEffect(() => {
    void currentSwarmId; // Ownership boundary for optimistic state.
    setOptimisticPosts([]);
    setOptimisticDeliveries({});
    setLocalStopRequested(new Set());
    setConfirmAbort(false);
  }, [currentSwarmId]);

  useEffect(() => {
    if (!open) {
      setConfirmAbort(false);
      return;
    }
    const { nextMember, nextChannel, focusedIsKilled, headSeq } = resolveDrawerInitialFocus(
      snapshotRef.current,
      initialFocusMember,
      initialFocusChannel,
      initialFocusSeq,
    );
    setSelectedMember(nextMember);
    setSelectedChannel(nextChannel);
    setSearch("");
    setMobileSearchOpen(false);
    setMobileTab("board");
    setRtMobileTab("feed");
    setUnreadNewCount(0);
    setShowKilledRoster(focusedIsKilled);
    lastSeenSeqRef.current = headSeq;

    if (typeof initialFocusSeq === "number" && initialFocusSeq > 0) {
      pendingJumpSeqRef.current = initialFocusSeq;
      setFollowLatest(false);
      setIsNearBottom(false);
      setHighlightedSeq(initialFocusSeq);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedSeq(null), 2200);
    } else {
      pendingJumpSeqRef.current = null;
      setFollowLatest(true);
      setIsNearBottom(true);
    }
  }, [open, initialFocusMember, initialFocusChannel, initialFocusSeq]);

  useEffect(() => {
    if (!mobileSearchOpen) return;
    mobileSearchInputRef.current?.focus();
  }, [mobileSearchOpen]);

  const active = snapshot ? isSwarmActive(snapshot.phase) : false;

  useEffect(() => {
    if (!active && confirmAbort) setConfirmAbort(false);
  }, [active, confirmAbort]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (programmaticScrollTimerRef.current !== null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }
    };
  }, []);

  const snapshotPosts = snapshot?.posts;
  const hasSnapshot = snapshot !== null;
  const { mergedPosts, optimisticSeqSet } = useMemo(
    () => mergeOptimisticSwarmPosts(snapshotPosts, optimisticPosts),
    [snapshotPosts, optimisticPosts],
  );

  // Drop confirmed optimistic posts so memory stays clean.
  useEffect(() => {
    if (!snapshotPosts || optimisticPosts.length === 0) return;
    const confirmedSeqs = new Set(snapshotPosts.map((p) => p.seq));
    if (optimisticPosts.some((p) => confirmedSeqs.has(p.seq))) {
      setOptimisticPosts((prev) => prev.filter((p) => !confirmedSeqs.has(p.seq)));
    }
  }, [snapshotPosts, optimisticPosts]);

  const filteredPosts = useMemo(() => {
    if (!hasSnapshot) return [];
    const q = search.trim().toLowerCase();
    return mergedPosts.filter((post) => {
      if (selectedChannel && (post.channel || "main") !== selectedChannel) return false;
      if (selectedMember && !postMatchesMember(post, selectedMember)) return false;
      if (q) {
        const hay = `#${post.seq} @${post.agent} ${post.channel ?? ""} ${post.text}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [hasSnapshot, mergedPosts, selectedChannel, selectedMember, search]);

  const clearProgrammaticScrollFence = useCallback(() => {
    programmaticScrollRef.current = false;
    if (programmaticScrollTimerRef.current !== null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
  }, []);

  const armProgrammaticScrollFence = useCallback((durationMs: number) => {
    programmaticScrollRef.current = true;
    if (programmaticScrollTimerRef.current !== null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false;
      programmaticScrollTimerRef.current = null;
    }, durationMs);
  }, []);

  // Single helper for scrolling feed to bottom (strictly respects UI-SCROLL-SINGLE-WRITER budget).
  const scrollFeedToBottom = useCallback(
    (smooth: boolean) => {
      const el = feedRef.current;
      if (!el) return;
      armProgrammaticScrollFence(smooth ? 420 : 80);
      snapScrollToBottomOnce(el);
    },
    [armProgrammaticScrollFence],
  );

  // Auto-follow newest board posts ONLY when latestPostSeq or filteredPosts.length changes (ignores telemetry ticks).
  const latestPostSeq = filteredPosts[filteredPosts.length - 1]?.seq ?? 0;
  const filteredPostsLen = filteredPosts.length;
  const filteredPostsRef = useRef(filteredPosts);
  filteredPostsRef.current = filteredPosts;
  useEffect(() => {
    if (!open) return;
    void filteredPostsLen; // Filtering can change scroll height without changing the tail seq.
    if (followLatest) {
      lastSeenSeqRef.current = Math.max(lastSeenSeqRef.current, latestPostSeq);
      setUnreadNewCount(0);
      scrollFeedToBottom(false);
    } else if (latestPostSeq > lastSeenSeqRef.current) {
      const unseen = filteredPostsRef.current.filter((p) => p.seq > lastSeenSeqRef.current).length;
      setUnreadNewCount(unseen);
    }
  }, [open, followLatest, latestPostSeq, filteredPostsLen, scrollFeedToBottom]);

  // Recalculate overflow when filter narrows results so the jump-to-bottom pill hides on <=1 screen.
  useEffect(() => {
    if (!open) return;
    const el = feedRef.current;
    if (!el) return;
    // Changes to the visible rows may alter layout even for a same-length result.
    void filteredPosts.length;
    void selectedChannel;
    void selectedMember;
    void search;
    const noOverflow = el.scrollHeight - el.clientHeight <= 48;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (noOverflow || nearBottom) {
      setIsNearBottom(true);
      setUnreadNewCount(0);
      lastSeenSeqRef.current = Math.max(lastSeenSeqRef.current, latestPostSeq);
    }
  }, [open, filteredPosts.length, selectedChannel, selectedMember, search, latestPostSeq]);

  const registerRowRef = useCallback((seq: number, el: HTMLDivElement | null) => {
    if (el) postRefs.current.set(seq, el);
    else postRefs.current.delete(seq);
  }, []);

  const handleMention = useCallback((name: string) => {
    setSelectedMember(name);
    setMobileTab("board");
  }, []);

  const handleChannel = useCallback((ch: string) => {
    setSelectedChannel(ch);
  }, []);

  const handleSelectRosterMember = useCallback((memberName: string) => {
    setSelectedMember((prev) =>
      prev?.toLowerCase() === memberName.toLowerCase() ? null : memberName,
    );
    setMobileTab("board");
  }, []);

  const handleOptimisticSteer = useCallback((post: SwarmBoardPost, wakeDelivery?: SwarmWakeDelivery) => {
    setOptimisticPosts((prev) => (prev.some((p) => p.seq === post.seq) ? prev : [...prev, post]));
    if (wakeDelivery) setOptimisticDeliveries((prev) => ({ ...prev, [post.seq]: wakeDelivery }));
  }, []);

  const handleMemberStopRequested = useCallback((memberName: string) => {
    const key = memberName.trim().toLowerCase();
    if (!key) return;
    setLocalStopRequested((prev) => (prev.has(key) ? prev : new Set([...prev, key])));
  }, []);

  const jumpToSeq = useCallback(
    (seq: number) => {
      const targetPost = mergedPosts.find((p) => p.seq === seq);
      if (!targetPost) {
        toast(`#${seq} 属于更早的历史记录，当前窗口未保留`, "info");
        return;
      }
      // Preserve active filters when the target #seq is already visible; only clear conflicting ones.
      const visibleNow = filteredPosts.some((p) => p.seq === seq);
      if (!visibleNow) {
        if (selectedChannel && (targetPost.channel || "main") !== selectedChannel) {
          setSelectedChannel(null);
        }
        if (selectedMember && !postMatchesMember(targetPost, selectedMember)) {
          setSelectedMember(null);
        }
        const q = search.trim().toLowerCase();
        if (q) {
          const hay = `#${targetPost.seq} @${targetPost.agent} ${targetPost.channel ?? ""} ${targetPost.text}`.toLowerCase();
          if (!hay.includes(q)) setSearch("");
        }
      }
      pendingJumpSeqRef.current = seq;
      setFollowLatest(false);
      setMobileTab("board");
      setHighlightedSeq(seq);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedSeq(null), 2200);
    },
    [mergedPosts, filteredPosts, selectedChannel, selectedMember, search, toast],
  );

  useEffect(() => {
    // The target row may only mount after the highlight or the filter changes.
    void filteredPosts;
    void highlightedSeq;
    const seq = pendingJumpSeqRef.current;
    if (!open || seq === null) return;
    const target = postRefs.current.get(seq);
    const feed = feedRef.current;
    if (!target || !feed) return;
    pendingJumpSeqRef.current = null;
    armProgrammaticScrollFence(420);
    const feedRect = feed.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = Math.max(
      0,
      feed.scrollTop + (targetRect.top - feedRect.top) - Math.max(0, (feed.clientHeight - targetRect.height) / 2),
    );
    scrollContainerTo(feed, targetTop);
  }, [open, filteredPosts, highlightedSeq, armProgrammaticScrollFence]);

  const quotePostToMainline = useCallback(
    (post: SwarmBoardPost) => {
      if (!onQuoteToComposer) return;
      onQuoteToComposer(buildSwarmPostQuoteText(post));
      onOpenChange(false);
      toast(`已引用 #${post.seq} 到主输入框`, "success");
    },
    [onQuoteToComposer, onOpenChange, toast],
  );

  const followUpSummaryToMainline = useCallback(() => {
    if (!onQuoteToComposer || !snapshot) return;
    const best = pickBestSwarmFollowUpPost(mergedPosts, highlightedSeq);
    if (best) {
      quotePostToMainline(best);
      return;
    }
    onQuoteToComposer(`> [蜂群协作「${snapshot.title || "蜂群协作"}」]\n> 请基于上述协作结果继续：`);
    onOpenChange(false);
    toast("已引用蜂群上下文到主输入框", "success");
  }, [onQuoteToComposer, snapshot, mergedPosts, highlightedSeq, quotePostToMainline, onOpenChange, toast]);

  const switchToSoloFollowUp = useCallback(() => {
    if (!onExitSwarmMode) return;
    onExitSwarmMode();
    onOpenChange(false);
    toast("已切回单兵模式，可直接继续追问", "success");
  }, [onExitSwarmMode, onOpenChange, toast]);

  // `[` / `]` keyboard stepping across currently filtered posts when not typing in inputs.
  useEffect(() => {
    if (!open || filteredPosts.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key !== "[" && e.key !== "]") return;
      e.preventDefault();
      const idx =
        highlightedSeq !== null
          ? filteredPosts.findIndex((p) => p.seq === highlightedSeq)
          : filteredPosts.length - 1;
      const nextIdx =
        e.key === "["
          ? Math.max(0, idx <= 0 ? 0 : idx - 1)
          : Math.min(filteredPosts.length - 1, idx < 0 ? 0 : idx + 1);
      const target = filteredPosts[nextIdx];
      if (target) jumpToSeq(target.seq);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, filteredPosts, highlightedSeq, jumpToSeq]);

  const liveMembers = useMemo(
    () => (snapshot ? snapshot.members.filter((m) => !isArchivedSwarmMember(m)) : []),
    [snapshot],
  );
  const killedMembers = useMemo(
    () => (snapshot ? snapshot.members.filter((m) => isArchivedSwarmMember(m)) : []),
    [snapshot],
  );
  const selectedMemberObj = useMemo(() => {
    if (!snapshot || !selectedMember) return null;
    const key = selectedMember.toLowerCase();
    return snapshot.members.find((m) => m.name.toLowerCase() === key) ?? null;
  }, [snapshot, selectedMember]);

  const telemetrySummary = useMemo(() => (snapshot ? summarizeSwarmTelemetry(snapshot.members) : null), [snapshot]);
  const alerts = useMemo(() => (snapshot ? detectSwarmAlerts(snapshot) : null), [snapshot]);
  const dirtyWorktrees = useMemo(() => (snapshot ? getPreservedDirtyWorktrees(snapshot) : []), [snapshot]);
  const stopRequestedSet = useMemo(() => {
    if (!snapshot) return localStopRequested;
    const derived = extractPendingKillTargets(mergedPosts, snapshot.members);
    for (const k of localStopRequested) {
      const m = snapshot.members.find((it) => it.name.toLowerCase() === k);
      if (m && !isArchivedSwarmMember(m)) derived.add(k);
    }
    return derived;
  }, [snapshot, mergedPosts, localStopRequested]);

  return {
    effectiveAuth, selectedMember, setSelectedMember, selectedChannel, setSelectedChannel, search,
    setSearch, mobileSearchOpen, setMobileSearchOpen, showKilledRoster, setShowKilledRoster,
    followLatest, setFollowLatest, isNearBottom, setIsNearBottom, unreadNewCount, setUnreadNewCount,
    mobileTab, setMobileTab, rtMobileTab, setRtMobileTab, highlightedSeq, confirmAbort, setConfirmAbort,
    optimisticDeliveries, toast, contentRef, mobileSearchInputRef, feedRef, programmaticScrollRef,
    lastSeenSeqRef, active, mergedPosts, optimisticSeqSet, filteredPosts, clearProgrammaticScrollFence,
    scrollFeedToBottom, latestPostSeq, registerRowRef, handleMention, handleChannel,
    handleSelectRosterMember, handleOptimisticSteer, handleMemberStopRequested, jumpToSeq,
    quotePostToMainline, followUpSummaryToMainline, switchToSoloFollowUp, liveMembers, killedMembers,
    selectedMemberObj, telemetrySummary, alerts, dirtyWorktrees, stopRequestedSet,
  };
}
