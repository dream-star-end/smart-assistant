export type HistorySurface =
  | "skeleton"
  | "error"
  | "empty"
  | "messages";

export type SubstantiveHistoryCandidate = {
  role?: string;
  _resolved?: boolean;
  _controlPending?: boolean;
  _askUserExpiresAt?: unknown;
} | null | undefined;

/**
 * Whether a locally hydrated message represents real transcript history or an
 * active user prompt. Settled `permission` cards and client `system` /
 * `runtime-event` rows remain in IndexedDB after `_timelineRecord` stripping;
 * an orphan card alone must not suppress the cold-load skeleton or error view.
 */
export function isSubstantiveHistoryMessage(
  message: SubstantiveHistoryCandidate,
  nowMs: number = Date.now(),
): boolean {
  const role = message?.role;
  if (typeof role !== "string" || role.length === 0) return false;
  if (role === "permission") {
    if (message?._controlPending === true) return true;
    if (message?._resolved === true) return false;
    const expiresAt = message?._askUserExpiresAt;
    if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= nowMs) {
      return false;
    }
    return true;
  }
  if (role === "system" || role === "runtime-event") return false;
  return true;
}

export function countSubstantiveHistoryMessages(
  messages: ReadonlyArray<SubstantiveHistoryCandidate>,
  nowMs: number = Date.now(),
): number {
  let count = 0;
  for (const message of messages) {
    if (isSubstantiveHistoryMessage(message, nowMs)) count += 1;
  }
  return count;
}

/** Canonical GET failure must never look like a brand-new empty session. */
export function sessionHistorySurface(input: {
  gated?: boolean;
  loadingHistory: boolean;
  hasMessages: boolean;
  sending?: boolean;
  knownNonEmpty: boolean;
  historyError: boolean;
}): HistorySurface {
  if (input.gated) return "empty";
  if (input.loadingHistory && !input.hasMessages && !input.sending) return "skeleton";
  if (input.historyError && input.knownNonEmpty && !input.hasMessages) return "error";
  if (!input.hasMessages && !input.sending) return "empty";
  return "messages";
}

/**
 * 冷会话加载骨架判定（F2 `web-state` 纯函数，供 `hooks/useHistorySkeleton.ts` 与
 * `components/chat/HistorySkeleton.tsx` 共用，消除 F3 → F4 反向依赖）。
 */
export function shouldShowHistorySkeleton(p: {
  /** 已选中会话且非 demo。 */
  selected: boolean;
  /** 前置门（容器未就绪/未订阅）激活时不显示骨架（AgentGate 占位）。 */
  gated: boolean;
  /** 本地缓存/流式消息条数（wsMessages.length）。>0 即绝不骨架。 */
  cachedCount: number;
  /** 本轮进行中（wsSending）。 */
  sending: boolean;
  /** 当前活动会话的 canonical history 请求是否仍在途。 */
  loading: boolean;
  /** 侧栏 meta 已知的历史消息数；0=未知或确为空。 */
  knownMessageCount: number;
  /** 是否权威已知该会话 meta（listSessions 已落定且命中列表）。 */
  metaKnown: boolean;
  /** 800ms 兜底窗已过（meta 未知分支用）。 */
  graceExpired: boolean;
  /** 安全兜底超时已过（有历史分支的封顶，防历史拉取失败时骨架永停）。 */
  capExpired: boolean;
  /** 当前会话 canonical history 请求已失败：不再用骨架遮蔽错误重试面（OCV5-786）。 */
  historyError?: boolean;
  /** 当前会话 canonical history 已落定为空（成功返回 0 条实质消息或 404）：不再空等 capExpired。 */
  settledEmpty?: boolean;
}): boolean {
  if (!p.selected || p.gated) return false;
  if (p.cachedCount > 0) return false; // 有缓存消息 → 绝不骨架
  if (p.sending) return false; // 有 in-flight turn → 走 typing 指示
  if (p.loading) return true; // 真请求仍在途时固定 cap 不得伪装成 EmptyState
  if (p.historyError) return false; // 失败立即让位给错误态 + 重试按钮，不白卡 8s 骨架
  if (p.settledEmpty) return false; // 已落定为空，不再白等 8s cap
  if (p.knownMessageCount > 0) return !p.capExpired; // 确知有历史 → 骨架至到达/兜底
  if (p.metaKnown) return false; // 权威已知为空会话 → 直接 EmptyState
  return !p.graceExpired; // meta 未知（深链/列表未落定）→ 800ms 兜底窗
}
