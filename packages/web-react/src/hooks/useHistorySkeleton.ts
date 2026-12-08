import { useEffect, useState } from "react";
import {
  countSubstantiveHistoryMessages,
  type HistorySurface,
  isSubstantiveHistoryMessage,
  sessionHistorySurface,
  shouldShowHistorySkeleton,
} from "../lib/chat/historyLoadState";

export { countSubstantiveHistoryMessages, isSubstantiveHistoryMessage };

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
  /** wsMessages.length */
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
  // activeId 变化即同步派生重置截止标记，彻底消除旧会话 >8s 后切冷会话首帧闪现欢迎页；
  // 命中预取缓存或已落定时跳过三层定时器，消除 800ms 闪烁窗口。
  const [expiredState, setExpiredState] = useState<{
    sessionId: string | undefined;
    grace: boolean;
    cap: boolean;
    slow: boolean;
  }>({ sessionId: activeId, grace: false, cap: false, slow: false });
  useEffect(() => {
    setExpiredState({ sessionId: activeId, grace: false, cap: false, slow: false });
    if (skipColdTimers) return;
    const t1 = setTimeout(
      () => setExpiredState((prev) => (prev.sessionId === activeId ? { ...prev, grace: true } : prev)),
      HISTORY_SKELETON_GRACE_MS,
    );
    const t2 = setTimeout(
      () => setExpiredState((prev) => (prev.sessionId === activeId ? { ...prev, cap: true } : prev)),
      HISTORY_SKELETON_CAP_MS,
    );
    const t3 = setTimeout(
      () => setExpiredState((prev) => (prev.sessionId === activeId ? { ...prev, slow: true } : prev)),
      HISTORY_SKELETON_SLOW_MS,
    );
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [activeId, skipColdTimers]);
  const expiredForActive = expiredState.sessionId === activeId;
  const historyGraceExpired = expiredForActive && expiredState.grace;
  const historyCapExpired = expiredForActive && expiredState.cap;
  const historySlow = expiredForActive && expiredState.slow;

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
