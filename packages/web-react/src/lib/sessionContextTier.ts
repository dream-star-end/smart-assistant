/** Cursor 上下文只缓存到当前会话。旧全局键未区分账号，不得自动把高消耗的 1M 带到别处。 */
import { type CursorContextTier, DEFAULT_CURSOR_CONTEXT_TIER, isCursorContextTier } from "@openclaude/protocol/engineModels";

export const CONTEXT_TIER_GLOBAL_KEY = "oc_v5_context_tier";

export function contextTierSessionKey(sessionId: string): string {
  return `${CONTEXT_TIER_GLOBAL_KEY}:${sessionId}`;
}

/**
 * 读某会话的上下文档位:per-session 键优先,缺失回退全局偏好,再缺失回退产品默认(300k)。
 * localStorage 不可用 / 值非法 → 默认档。
 */
export function readContextTierForSession(sessionId: string | undefined): CursorContextTier {
  try {
    if (sessionId) {
      const v = localStorage.getItem(contextTierSessionKey(sessionId));
      if (isCursorContextTier(v)) return v;
    }
    return DEFAULT_CURSOR_CONTEXT_TIER;
  } catch {
    return DEFAULT_CURSOR_CONTEXT_TIER;
  }
}

/**
 * 未发送的草稿仅在内存保存，创建会话后落地。
 * best-effort,失败不抛(内存选择仍生效)。
 */
export function writeContextTier(sessionId: string | undefined, tier: CursorContextTier): void {
  try {
    if (sessionId) localStorage.setItem(contextTierSessionKey(sessionId), tier);
  } catch {
    // Storage 只是最佳努力;写失败不影响内存状态。
  }
}

/** 删除某会话的 per-session 键(会话删除时顺手清)。best-effort。 */
export function clearContextTierForSession(sessionId: string): void {
  try {
    localStorage.removeItem(contextTierSessionKey(sessionId));
  } catch {
    // best-effort
  }
}
