let _idSeq = 0;

/**
 * 本地 mint message id（无 server canonical id 时的 fallback，§9）。
 * 下沉至 F1（web-lib）供 `lib/modelSwitchCostClient.tsx` 与 `lib/chat/model.ts` 共用，
 * 避免 F1 → F2 向上依赖。
 */
export function mintMsgId(): string {
  _idSeq = (_idSeq + 1) % 1_000_000;
  return `m-${Date.now().toString(36)}-${_idSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
