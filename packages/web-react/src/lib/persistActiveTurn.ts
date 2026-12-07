import type { ChatMessage } from "./chat/model";

function validOrderSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validTs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

interface DurableTimelineContext {
  slotMaxTsByOrderSeq: Map<number, number>;
  turnMaxTsByOwner: Map<string, number>;
  orderSeqByOwner: Map<string, number>;
  minLaterOrderSeq: number | null;
}

function isDurableNonActiveCandidate(
  m: ChatMessage,
  activeOwner: string,
  turnOwnerId: (row: ChatMessage) => string | undefined,
): boolean {
  if (m.role === "user") {
    if (m.id === activeOwner || m._clientMessageId === activeOwner) return false;
    return validOrderSeq(m._orderSeq);
  }
  if (isActiveTurnLiveRow(m, activeOwner, turnOwnerId)) return false;
  const rowOwner = turnOwnerId(m);
  if (rowOwner === activeOwner) return false;
  if (validOrderSeq(m._orderSeq)) return true;
  if (m._source === "server" || typeof m._turnTapeId === "string" || m._timelineRecord === true) {
    return typeof rowOwner === "string" && rowOwner.length > 0 && rowOwner !== activeOwner;
  }
  return false;
}

function buildDurableTimelineContext(
  rows: ChatMessage[],
  activeOwner: string,
  ownerTs: number | null,
  turnOwnerId: (row: ChatMessage) => string | undefined,
): DurableTimelineContext {
  const slotMaxTsByOrderSeq = new Map<number, number>();
  const turnMaxTsByOwner = new Map<string, number>();
  const orderSeqByOwner = new Map<string, number>();
  let minLaterOrderSeq: number | null = null;

  for (const m of rows) {
    if (!m || !isDurableNonActiveCandidate(m, activeOwner, turnOwnerId)) continue;
    const seq = validOrderSeq(m._orderSeq) ? m._orderSeq : null;
    const ts = validTs(m.ts) ? m.ts : null;
    const ownerKey = m.role === "user" ? m.id : turnOwnerId(m);

    if (seq !== null && ts !== null) {
      const prevSlot = slotMaxTsByOrderSeq.get(seq);
      if (prevSlot === undefined || ts > prevSlot) slotMaxTsByOrderSeq.set(seq, ts);
    }
    if (ownerKey && ts !== null) {
      const prevTurn = turnMaxTsByOwner.get(ownerKey);
      if (prevTurn === undefined || ts > prevTurn) turnMaxTsByOwner.set(ownerKey, ts);
    }
    if (ownerKey && seq !== null) {
      const prevOrder = orderSeqByOwner.get(ownerKey);
      if (prevOrder === undefined || seq > prevOrder) orderSeqByOwner.set(ownerKey, seq);
    }
    if (ownerTs !== null && seq !== null && ts !== null && ts > ownerTs) {
      if (minLaterOrderSeq === null || seq < minLaterOrderSeq) {
        minLaterOrderSeq = seq;
      }
    }
  }

  return {
    slotMaxTsByOrderSeq,
    turnMaxTsByOwner,
    orderSeqByOwner,
    minLaterOrderSeq,
  };
}

/**
 * 判断某条本地行是否属于当前活跃轮（client-owned、非 server-authored、未被 absorb）。
 * 全量同步（mergeFullServerWins）若活跃轮实时行恰好落在 server 已有行之前，
 * 必须保留它们，避免 SwarmBoard / tool 等活跃过程卡被误删（OCV5-867）。
 */
export function isActiveTurnLiveRow(
  m: ChatMessage,
  activeOwner: string | undefined,
  turnOwnerId: (row: ChatMessage) => string | undefined,
): boolean {
  if (!activeOwner) return false;
  if (m._source === "server" || typeof m._turnTapeId === "string") return false;
  if (m._adoptedInto) return false;
  return turnOwnerId(m) === activeOwner;
}

/**
 * 判断位于活跃轮 `owner` 之后（或 `owner` 尚缺席时）的某行，是否属于更早的耐久历史轮：
 * - 例如 `toStored` 剥离 `_timelineRecord` 或 Turn 1 旧 live 行被 Phase-B tape 淘汰后，
 *   `mergeFullServerWins` 先排 `local = [u2, T2_live]` 再把 Turn 1 耐久行尾追到末尾；
 * - 当 `ownerOrderSeq !== null` 时优先以权威 `_orderSeq` 判断；
 * - 当 `ownerOrderSeq === null` 时绝不无条件把全部服务端耐久行视为早于 `owner`，必须结合
 *   时间戳 `ts` 与耐久序单调性（`minLaterOrderSeq`）确认该行确实早于 `owner`，防止把更晚
 *   的终态轮挪到旧消息前面造成用户消息倒挂（OCV5-969）。
 */
function isEarlierDurableNonActiveRow(
  m: ChatMessage,
  activeOwner: string,
  ownerOrderSeq: number | null,
  ownerTs: number | null,
  ctx: DurableTimelineContext,
  turnOwnerId: (row: ChatMessage) => string | undefined,
): boolean {
  if (!isDurableNonActiveCandidate(m, activeOwner, turnOwnerId)) return false;

  const rowSeq = validOrderSeq(m._orderSeq) ? m._orderSeq : null;
  const ownerKey = m.role === "user" ? m.id : turnOwnerId(m);

  if (ownerOrderSeq !== null) {
    if (rowSeq !== null) return rowSeq < ownerOrderSeq;
    const inferredSeq = ownerKey ? ctx.orderSeqByOwner.get(ownerKey) : undefined;
    if (inferredSeq !== undefined) return inferredSeq < ownerOrderSeq;
    const rowTs = validTs(m.ts) ? m.ts : (ownerKey ? ctx.turnMaxTsByOwner.get(ownerKey) ?? null : null);
    return ownerTs !== null && rowTs !== null && rowTs <= ownerTs;
  }

  // ownerOrderSeq === null: fail closed unless timestamp + durable order monotonicity prove m is earlier.
  if (ownerTs === null) return false;
  if (rowSeq !== null && ctx.minLaterOrderSeq !== null && rowSeq >= ctx.minLaterOrderSeq) {
    return false;
  }
  const effectiveRowTs =
    (validTs(m.ts) ? m.ts : null) ??
    (rowSeq !== null ? ctx.slotMaxTsByOrderSeq.get(rowSeq) ?? null : null) ??
    (ownerKey ? ctx.turnMaxTsByOwner.get(ownerKey) ?? null : null);
  if (effectiveRowTs === null || effectiveRowTs > ownerTs) return false;
  if (m.role === "user") {
    const turnMaxTs = ctx.turnMaxTsByOwner.get(m.id);
    if (turnMaxTs !== undefined && turnMaxTs > ownerTs) return false;
  }
  return true;
}

/**
 * 活跃轮合并归位（OCV5-867 + OCV5-868 + OCV5-969）：
 * 1. 所有可证明早于 `activeOwner` 的耐久历史行（即使在 `mergeFullServerWins` Loop 2 被尾追到
 *    `owner` 之后）拉回 `owner` 之前，并经 `sortPreOwner`（`stableSortByTs`）按耐久序归位；
 * 2. 落在 `owner` 之前的同轮 client-owned 实时行（SwarmBoard、tool、agent-group、thinking 等）
 *    移回 `owner` 之后，且保持本轮实时行的原始相对顺序（不破坏 OCV5-272）；
 * 3. 当 `owner` 尚缺席（跨 tab 尚未拉回 `u2`）时，同样确保可证明更早的耐久历史行排在活跃轮实时行之前，
 *    且不把更晚的耐久轮挪到旧活跃行前面。
 */
export function repositionActiveTurnRowsAfterOwner(
  rows: ChatMessage[],
  activeOwner: string | undefined,
  turnOwnerId: (row: ChatMessage) => string | undefined,
  sortPreOwner?: (preRows: ChatMessage[]) => ChatMessage[],
): ChatMessage[] {
  if (!activeOwner || rows.length < 2) return rows;
  const ownerIdx = rows.findIndex(
    (m) => m.role === "user" && (m.id === activeOwner || m._clientMessageId === activeOwner),
  );
  if (ownerIdx < 0) {
    let firstActiveIdx = -1;
    let earliestActiveTs: number | null = null;
    for (let idx = 0; idx < rows.length; idx++) {
      const m = rows[idx];
      if (!m || !isActiveTurnLiveRow(m, activeOwner, turnOwnerId)) continue;
      if (firstActiveIdx < 0) firstActiveIdx = idx;
      if (validTs(m.ts) && (earliestActiveTs === null || m.ts < earliestActiveTs)) {
        earliestActiveTs = m.ts;
      }
    }
    if (firstActiveIdx < 0) return rows;

    const durableCtx = buildDurableTimelineContext(rows, activeOwner, earliestActiveTs, turnOwnerId);
    let hasInvertedDurable = false;
    for (let idx = firstActiveIdx + 1; idx < rows.length; idx++) {
      const m = rows[idx];
      if (m && isEarlierDurableNonActiveRow(m, activeOwner, null, earliestActiveTs, durableCtx, turnOwnerId)) {
        hasInvertedDurable = true;
        break;
      }
    }
    if (!hasInvertedDurable) return rows;

    const pre: ChatMessage[] = [];
    const active: ChatMessage[] = [];
    const after: ChatMessage[] = [];
    for (let idx = 0; idx < rows.length; idx++) {
      const m = rows[idx]!;
      if (idx < firstActiveIdx) {
        pre.push(m);
      } else if (isActiveTurnLiveRow(m, activeOwner, turnOwnerId)) {
        active.push(m);
      } else if (isEarlierDurableNonActiveRow(m, activeOwner, null, earliestActiveTs, durableCtx, turnOwnerId)) {
        pre.push(m);
      } else {
        after.push(m);
      }
    }
    const sortedPre = sortPreOwner && pre.length > 1 ? sortPreOwner(pre) : pre;
    const out = [...sortedPre, ...active, ...after];
    return out.length === rows.length && out.every((m, idx) => m === rows[idx]) ? rows : out;
  }

  const owner = rows[ownerIdx]!;
  const ownerOrderSeq = validOrderSeq(owner._orderSeq) ? owner._orderSeq : null;
  const ownerTs = validTs(owner.ts) ? owner.ts : null;
  const durableCtx = buildDurableTimelineContext(rows, activeOwner, ownerTs, turnOwnerId);

  let hasMisplacedActive = false;
  for (let idx = 0; idx < ownerIdx; idx++) {
    const m = rows[idx];
    if (m && m.role !== "user" && isActiveTurnLiveRow(m, activeOwner, turnOwnerId)) {
      hasMisplacedActive = true;
      break;
    }
  }
  let hasTrailingEarlierHistory = false;
  for (let idx = ownerIdx + 1; idx < rows.length; idx++) {
    const m = rows[idx];
    if (m && isEarlierDurableNonActiveRow(m, activeOwner, ownerOrderSeq, ownerTs, durableCtx, turnOwnerId)) {
      hasTrailingEarlierHistory = true;
      break;
    }
  }
  if (!hasMisplacedActive && !hasTrailingEarlierHistory) return rows;

  const before: ChatMessage[] = [];
  const misplaced: ChatMessage[] = [];
  for (let idx = 0; idx < ownerIdx; idx++) {
    const m = rows[idx]!;
    if (m.role !== "user" && isActiveTurnLiveRow(m, activeOwner, turnOwnerId)) {
      misplaced.push(m);
    } else {
      before.push(m);
    }
  }
  const after: ChatMessage[] = [];
  for (let idx = ownerIdx + 1; idx < rows.length; idx++) {
    const m = rows[idx]!;
    if (isEarlierDurableNonActiveRow(m, activeOwner, ownerOrderSeq, ownerTs, durableCtx, turnOwnerId)) {
      before.push(m);
    } else {
      after.push(m);
    }
  }
  const sortedBefore = hasTrailingEarlierHistory && sortPreOwner && before.length > 1
    ? sortPreOwner(before)
    : before;
  const out = [...sortedBefore, owner, ...misplaced, ...after];
  return out.length === rows.length && out.every((m, idx) => m === rows[idx]) ? rows : out;
}
