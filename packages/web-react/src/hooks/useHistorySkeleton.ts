import { useEffect, useState } from "react";
import {
  countSubstantiveHistoryMessages,
  type HistorySurface,
  isSubstantiveHistoryMessage,
  sessionHistorySurface,
  shouldShowHistorySkeleton,
} from "../lib/chat/historyLoadState";

export { countSubstantiveHistoryMessages, isSubstantiveHistoryMessage };

export function hasSubstantiveHistory(
  messages: Parameters<typeof countSubstantiveHistoryMessages>[0],
  nowMs = Date.now(),
): boolean {
  return messages.some((message) => isSubstantiveHistoryMessage(message, nowMs));
}

/**
 * 冷会话加载骨架（moved out of App.tsx, FINDINGS §7 step 3a, OCV5-466）。
 *
 * App.tsx 原先把两个截止计时器放在一处、把唯一消费它们的派生（activeMeta /
 * loadingHistory / historySurface）放在约 1000 行之后；这里收成一个 hook，在派生的原位置调用。
 *
 * 切换/深链到本地无缓存会话、getSession 拉取期间显示消息形骨架，取代「空白 → 突然填满」。
 * meta（messageCount）取自侧栏当前选中会话，metaKnown 需 listSessions 已落定且命中列表
 * （否则视为深链未决走 GRACE 兜底窗）。
 */

// 冷会话骨架屏窗口（见 HistorySkeleton.shouldShowHistorySkeleton）：
//  - GRACE：meta 未知（深链/列表未落定）时的兜底窗，过后放行 EmptyState。
//  - CAP：确知有历史但迟迟不到（getSession 慢/失败）的安全封顶，防骨架永停。
export const HISTORY_SKELETON_GRACE_MS = 800;
export const HISTORY_SKELETON_SLOW_MS = 5000;
export const HISTORY_SKELETON_CAP_MS = 8000;

export type HistoryLoadPhase = "cold" | "fetching" | "settled";

export interface HistorySkeletonInput {
  demo: boolean;
  activeId: string | undefined;
  sessions: ReadonlyArray<{ id: string; messageCount?: number }>;
  gated: boolean;
  /** Only zero vs nonzero matters; callers may stop at the first substantive message. */
  wsMessageCount: number;
  wsSending: boolean;
  /** demo 回放的本地消息数与忙碌态。 */
  demoMessageCount: number;
  demoBusy: boolean;
  serverListSettled: boolean;
  historyLoading: boolean;
  /** 当前会话 canonical history 是否已至少落定一次（成功或 404）。 */
  historySettled?: boolean;
  /** 非 null = 当前会话 canonical history 读取失败。 */
  historyError: unknown;
  /** 显式会话加载态（OCV5-1150）：命中预取缓存/已落定时跳过 800ms 定时器防闪烁。 */
  loadPhase?: HistoryLoadPhase;
  /** 命中预取缓存（例如侧栏 hover/列表预取）：直接跳过冷态骨架计时器。 */
  prefetched?: boolean;
}

export function deriveHistoryLoadPhase(input: {
  demo: boolean;
  activeId: string | undefined;
  wsMessageCount: number;
  historyLoading: boolean;
  historySettled?: boolean;
  historyError: unknown;
  loadPhase?: HistoryLoadPhase;
  prefetched?: boolean;
}): HistoryLoadPhase {
  if (input.loadPhase) return input.loadPhase;
  if (input.demo || !input.activeId) return "settled";
  if (input.prefetched || input.wsMessageCount > 0 || input.historySettled === true || input.historyError !== null) {
    return "settled";
  }
  if (input.historyLoading) return "fetching";
  return "cold";
}

export function useHistorySkeleton(input: HistorySkeletonInput): {
  loadingHistory: boolean;
  historySurface: HistorySurface;
  slowHistory: boolean;
} {
  const { demo, activeId, sessions } = input;
  const loadPhase = deriveHistoryLoadPhase(input);
  const skipColdTimers = demo || !activeId || loadPhase === "settled";
  // 只有真正超时才发布状态。快速切换或历史及时返回时，共享 null 空态，
  // 不为重置三个 false 标记再触发整棵工作区重绘。
  const timerOwner = skipColdTimers ? undefined : activeId;
  const [expired, setExpired] = useState<{
    sessionId: string;
    grace?: boolean;
    cap?: boolean;
    slow?: boolean;
  } | null>(null);
  useEffect(() => {
    setExpired(null);
    if (!timerOwner) return;
    let cancelled = false;
    const expire = (flag: "grace" | "cap" | "slow") => {
      if (cancelled) return;
      setExpired((prev) => ({
        ...(prev?.sessionId === timerOwner ? prev : null),
        sessionId: timerOwner,
        [flag]: true,
      }));
    };
    const grace = setTimeout(() => expire("grace"), HISTORY_SKELETON_GRACE_MS);
    const slow = setTimeout(() => expire("slow"), HISTORY_SKELETON_SLOW_MS);
    const cap = setTimeout(() => expire("cap"), HISTORY_SKELETON_CAP_MS);
    return () => {
      cancelled = true;
      clearTimeout(grace);
      clearTimeout(slow);
      clearTimeout(cap);
    };
  }, [timerOwner]);
  // 首帧就隔离旧会话的超时状态，不能等 effect 清理后才显示新会话骨架。
  const current = expired?.sessionId === timerOwner ? expired : null;
  const historyGraceExpired = current?.grace === true;
  const historyCapExpired = current?.cap === true;
  const historySlow = current?.slow === true;

  const activeMeta = !demo && activeId ? sessions.find((s) => s.id === activeId) : undefined;
  const hasHistoryError = !demo && input.historyError !== null;
  const loadingHistory =
    !demo &&
    shouldShowHistorySkeleton({
      selected: !!activeId,
      gated: input.gated,
      cachedCount: input.wsMessageCount,
      sending: input.wsSending,
      knownMessageCount: activeMeta?.messageCount ?? 0,
      metaKnown: input.serverListSettled && !!activeMeta,
      loading: input.historyLoading,
      graceExpired: historyGraceExpired,
      capExpired: historyCapExpired,
      historyError: hasHistoryError,
      settledEmpty: !demo && (input.historySettled === true || (loadPhase === "settled" && input.wsMessageCount === 0)),
    });
  const historySurface = sessionHistorySurface({
    gated: input.gated,
    loadingHistory,
    hasMessages: demo ? input.demoMessageCount > 0 : input.wsMessageCount > 0,
    sending: demo ? input.demoBusy : input.wsSending,
    knownNonEmpty: (activeMeta?.messageCount ?? 0) > 0,
    historyError: !demo && input.historyError !== null,
  });
  return { loadingHistory, historySurface, slowHistory: loadingHistory && historySlow };
}
