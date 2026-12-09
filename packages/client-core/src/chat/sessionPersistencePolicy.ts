/**
 * 会话持久化策略（纯函数，零宿主依赖）——OCV5-1150 `_writeEpoch` 单调版本号守卫的唯一真源。
 *
 * 守卫语义（跨标签页 / 跨窗口防「debounce 过期写覆盖更新快照」）：
 *  - 每次落盘前由调用方 `nextWriteEpoch` 推进单调纪元；
 *  - `SessionStorageAdapter` 在**事务内**读到 existing 后调用 `decideSessionPut`：
 *    `existing._writeEpoch > incoming._writeEpoch` ⇒ 拦截并回传 `newerRemote`；
 *  - 收到其他标签页广播时用 `shouldApplyRemoteEpoch` 判断是否需要拉取合并。
 */

/** 把任意值归一为合法纪元（非有限数 / 负数 / 非 number ⇒ 0）。 */
export function normalizeWriteEpoch(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 下一个纪元：取本地 live 与待写快照里的较大者 + 1（严格单调递增）。 */
export function nextWriteEpoch(liveEpoch: unknown, storedEpoch: unknown): number {
  return Math.max(normalizeWriteEpoch(liveEpoch), normalizeWriteEpoch(storedEpoch)) + 1;
}

export interface EpochCarrier {
  _writeEpoch?: number;
}

export type SessionPutDecision<T extends EpochCarrier> =
  | { written: true; writeEpoch: number }
  | { written: false; writeEpoch: number; newerRemote: T };

/**
 * 事务内写入判定。`existing` 不存在或其纪元 ≤ incoming ⇒ 允许写；否则拦截。
 * `stripExisting` 让宿主在回传 `newerRemote` 前剥离日志视图字段（保持与历史行为一致）。
 */
export function decideSessionPut<T extends EpochCarrier>(
  existing: T | undefined | null,
  incoming: EpochCarrier,
  stripExisting: (value: T) => T = (value) => value,
): SessionPutDecision<T> {
  const incomingEpoch = normalizeWriteEpoch(incoming._writeEpoch);
  const existingEpoch = normalizeWriteEpoch(existing?._writeEpoch);
  if (existing && existingEpoch > incomingEpoch) {
    return { written: false, writeEpoch: existingEpoch, newerRemote: stripExisting(existing) };
  }
  return { written: true, writeEpoch: incomingEpoch };
}

/** 远端广播 / newerRemote 是否比本地新（本地已 ≥ 远端则忽略）。 */
export function shouldApplyRemoteEpoch(localEpoch: unknown, remoteEpoch: unknown): boolean {
  return normalizeWriteEpoch(remoteEpoch) > normalizeWriteEpoch(localEpoch);
}

/** 仅当远端携带有效纪元（>0）且本地已 ≥ 该纪元时判定「陈旧远端」，与 applyRemotePersistedSession 历史语义一致。 */
export function isStaleRemoteSession(localExists: boolean, localEpoch: unknown, remoteEpoch: unknown): boolean {
  const incoming = normalizeWriteEpoch(remoteEpoch);
  return localExists && incoming > 0 && normalizeWriteEpoch(localEpoch) >= incoming;
}
