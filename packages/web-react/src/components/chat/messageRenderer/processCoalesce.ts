import type { ChatMessage, LiveTurnTokenUsageSnapshot } from "../../../lib/chat/model";
import { isPlatedAssistantMessage } from "../../../lib/chat/pure";
import {
  isErrorCardHeld,
  isErrorCardHeldWithAnswer,
  isRedundantRuntimeEnvelope,
  messageKind,
} from "../../../lib/chat/render";
import { isSilentSystemMessage } from "../timelineProjection";
import {
  extractSwarmSnapshotFromMessage,
  isPreOpeningRoundtable,
  isRoundtableDelegate,
  processSwarmSnapshot,
} from "../../../lib/chat/swarmBoardEvidence";
import { coalesceTaskApprovalGroups } from "../../tool/taskApprovalCoalesce";
import {
  artifactEvidenceKeys,
  isClearedGoalRecord,
  isErroredAssistant,
  isFoldableWorkRole,
  isHistoricalGoalRecord,
  processMessagePlacement,
  promptShadowedToolIds,
} from "../ProcessDisclosure";
import {
  currentTurnStartIndex,
  explicitRowTurnRoot,
  turnFinalAssistantFlags,
  turnLineageRoot,
  turnRatingFlags,
} from "../../../lib/chat/turnSegment";
import { coalesceTeam } from "./teamCoalesce";
import {
  itemMessages,
  itemRows,
  type LeafRenderItem,
  type ProcessRenderItem,
  type RenderItem,
  renderItemKey,
  type SingleRenderItem,
} from "./types";

function withActiveSwarm(
  out: RenderItem[],
  messages: ChatMessage[],
  activeStart: number,
  sending: boolean,
): RenderItem[] {
  if (!sending) return out;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const item = out[i];
    if (!item || item.kind !== "process" || !item.active) continue;
    item.swarm = processSwarmSnapshot(messages, activeStart, item.members.at(-1));
    break;
  }
  return out;
}

// Missing user rows (paging or another tab) can leave several turn owners
// in the active segment. Find the last explicit owner different from the
// tail. Earlier rows have BOTH owners after them; the boundary itself has
// the different tail after it. Later explicit rows all share one owner.
function lastOwnerBeforeTail(
  messages: ChatMessage[],
  activeStart: number,
  rootOf: (id: string) => string,
): number {
  let tail: string | undefined;
  for (let i = messages.length - 1; i >= activeStart; i--) {
    const owner = explicitRowTurnRoot(messages[i], rootOf);
    if (!owner) continue;
    if (tail && tail !== owner) return i;
    tail = owner;
  }
  return -1;
}

function liveTurnPredicate(
  messages: ChatMessage[],
  activeStart: number,
  sending: boolean,
  rootOf: (id: string) => string,
) {
  let boundary: number | undefined;
  return (index: number): boolean => {
    if (!sending || index < activeStart) return false;
    const message = messages[index];
    if (message?.cronPush) return false;
    // OCV5-868: only complete records with an explicit owner use this
    // fence. Compute it at most once, and not at all for ordinary deltas.
    if (message?._turnTapeComplete !== true || !explicitRowTurnRoot(message, rootOf)) return true;
    boundary ??= lastOwnerBeforeTail(messages, activeStart, rootOf);
    return index > boundary;
  };
}

function disclosureAnswerIds(
  messages: ChatMessage[],
  finals: boolean[],
  isLive: (index: number) => boolean,
): Set<string> {
  const ids = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    if (!finals[i] || isLive(i)) continue;
    const id = messages[i]?.id;
    if (id) ids.add(id);
  }
  const lastAssistant = new Map<string, number>();
  let segment = "head";
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "user") {
      segment = message.id;
      continue;
    }
    if (message.role === "assistant" && !message.cronPush) {
      lastAssistant.set(message._clientMessageId || segment, i);
    }
  }
  for (const index of lastAssistant.values()) {
    if (isLive(index)) continue;
    const message = messages[index];
    if (message?._payloadDeferred && message.id) ids.add(message.id);
  }
  return ids;
}

function advanceDisclosureBoundary(
  rows: ChatMessage[],
  owner: string,
): { owner: string; boundary: string } {
  const nextOwner = rows[0]?.role === "user" ? rows[0].id : owner;
  return { owner: nextOwner, boundary: nextOwner };
}

function isNonSubstantiveContinuationRow(message: ChatMessage): boolean {
  return Boolean(
    message._payloadDeferred ||
    message._turnStatusRecord ||
    message._genPlaceholder ||
    message._turnTapeProcess ||
    message._timelineAuxiliary ||
    message._hideUnpublishedFallback === true,
  );
}

/**
 * OCV5-307 / OCV5-1015: errored assistant rows followed by a later substantive
 * continuation in the same user turn fold into the process instead of staying
 * top-level:
 * - Non-held errored rows fold once a later non-empty assistant reply arrives,
 *   or once a later recovery attempt (different `_clientMessageId`) starts
 *   foldable work steps (while keeping same-attempt trailing tools on a
 *   terminal error uncontinued, preserving OCV5-307 webmuqjhduqb0ifd9).
 * - Held-for-recovery errored rows (`isErrorCardHeldWithAnswer`) fold when
 *   their own attempt (`_clientMessageId`) already ran foldable work steps
 *   after that text — proving it was mid-turn narration before tool execution,
 *   not a final partial answer saved before manual continuation.
 */
function continuedErrorIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  let pending: Array<{ id: string; clientMessageId?: string }> = [];
  let pendingHeld: Array<{ id: string; clientMessageId?: string }> = [];
  for (const message of messages) {
    if (message.role === "user") {
      pending = [];
      pendingHeld = [];
      continue;
    }
    if (isNonSubstantiveContinuationRow(message)) continue;
    const isAssistantReply =
      message.role === "assistant" &&
      !message.cronPush &&
      !isErroredAssistant(message) &&
      (message.text ?? "").trim().length > 0;
    if (isAssistantReply && pending.length > 0) {
      for (const entry of pending) ids.add(entry.id);
      pending = [];
    }
    if (isFoldableWorkRole(message)) {
      const workCmid =
        typeof message._clientMessageId === "string" && message._clientMessageId
          ? message._clientMessageId
          : undefined;
      if (workCmid && pending.length > 0) {
        const remaining: typeof pending = [];
        for (const entry of pending) {
          if (entry.clientMessageId && entry.clientMessageId !== workCmid) {
            ids.add(entry.id);
          } else {
            remaining.push(entry);
          }
        }
        pending = remaining;
      }
      if (pendingHeld.length > 0) {
        const remainingHeld: typeof pendingHeld = [];
        for (const entry of pendingHeld) {
          const sameAttempt =
            (entry.clientMessageId && workCmid && entry.clientMessageId === workCmid) ||
            (!entry.clientMessageId && !workCmid);
          if (sameAttempt) {
            ids.add(entry.id);
          } else {
            remainingHeld.push(entry);
          }
        }
        pendingHeld = remainingHeld;
      }
    }
    if (isErroredAssistant(message) && message.id) {
      const entry = {
        id: message.id,
        clientMessageId:
          typeof message._clientMessageId === "string" && message._clientMessageId
            ? message._clientMessageId
            : undefined,
      };
      if (isErrorCardHeldWithAnswer(message)) {
        pendingHeld.push(entry);
      } else {
        pending.push(entry);
      }
    }
  }
  return ids;
}

function collectActiveDisclosureIds(
  messages: ChatMessage[],
  activeStart: number,
  isLive: (index: number) => boolean,
): Set<string> {
  const ids = new Set<string>();
  for (let i = activeStart; i < messages.length; i += 1) {
    if (isLive(i)) {
      const id = messages[i]?.id;
      if (id) ids.add(id);
    }
  }
  return ids;
}

function collectAssistantArtifactKeys(items: LeafRenderItem[]): Map<string, Set<string>> {
  const assistantArtifactKeys = new Map<string, Set<string>>();
  let scanOwner = "head";
  for (const item of items) {
    const rows = itemMessages(item);
    const advanced = advanceDisclosureBoundary(rows, scanOwner);
    scanOwner = advanced.owner;
    for (const message of rows) {
      if (message.role !== "assistant" || message._hideUnpublishedFallback === true) continue;
      const keys = artifactEvidenceKeys(message);
      if (keys.length === 0) continue;
      let owned = assistantArtifactKeys.get(advanced.boundary);
      if (!owned) {
        owned = new Set();
        assistantArtifactKeys.set(advanced.boundary, owned);
      }
      for (const key of keys) owned.add(key);
    }
  }
  return assistantArtifactKeys;
}

type CarryState = {
  boundary: string;
  answerOwner?: string;
  group: ProcessRenderItem | undefined;
  answerIndex: number;
};

type BoundaryQueue = {
  boundary: string;
  items: LeafRenderItem[];
};

type DisclosureAcc = {
  out: RenderItem[];
  owner: string;
  group: ProcessRenderItem | undefined;
  boundary: string;
  carry: CarryState | undefined;
  shellOrdinal: Map<string, number>;
  beforeAnswer: Map<string, ProcessRenderItem>;
  interactive: BoundaryQueue | undefined;
  terminal: BoundaryQueue | undefined;
};

function sealProcessGroup(
  acc: DisclosureAcc,
  current: ProcessRenderItem | undefined,
  keyBoundary: string,
): void {
  if (!current || current.key) return;
  const work = current.members.find((message) =>
    !isClearedGoalRecord(message) && (isFoldableWorkRole(message) || isHistoricalGoalRecord(message)),
  );
  const ordinal = acc.shellOrdinal.get(keyBoundary) ?? 0;
  acc.shellOrdinal.set(keyBoundary, ordinal + 1);
  current.key = ordinal === 0 ? `process:${keyBoundary}` : `process:${keyBoundary}:${ordinal}`;
  if (!work) {
    const index = acc.out.indexOf(current);
    if (index >= 0) acc.out.splice(index, 1, ...current.items);
  }
}

function flushBoundaryQueuesOnTurnChange(acc: DisclosureAcc, nextBoundary: string): void {
  const interactiveChanged = Boolean(acc.interactive && acc.interactive.boundary !== nextBoundary);
  const terminalChanged = Boolean(acc.terminal && acc.terminal.boundary !== nextBoundary);
  if (!interactiveChanged && !terminalChanged) return;
  sealProcessGroup(acc, acc.group, acc.boundary);
  if (acc.carry?.group && acc.carry.group.key === "") {
    sealProcessGroup(acc, acc.carry.group, acc.carry.boundary);
  }
  if (interactiveChanged && acc.interactive) {
    acc.out.push(...acc.interactive.items);
    acc.interactive = undefined;
  }
  if (terminalChanged && acc.terminal) {
    acc.out.push(...acc.terminal.items);
    acc.terminal = undefined;
  }
}

function flushAllBoundaryQueues(acc: DisclosureAcc): void {
  sealProcessGroup(acc, acc.group, acc.boundary);
  if (acc.carry?.group && acc.carry.group.key === "") {
    sealProcessGroup(acc, acc.carry.group, acc.carry.boundary);
  }
  if (acc.interactive) {
    acc.out.push(...acc.interactive.items);
    acc.interactive = undefined;
  }
  if (acc.terminal) {
    acc.out.push(...acc.terminal.items);
    acc.terminal = undefined;
  }
}

function isTerminalErroredRow(rows: ChatMessage[], continuedErrors: ReadonlySet<string>): boolean {
  return (
    rows.length > 0 &&
    rows.every(
      (message) =>
        isErroredAssistant(message) &&
        !isErrorCardHeldWithAnswer(message) &&
        !continuedErrors.has(message.id),
    )
  );
}

function handleUnfoldedDisclosureItem(
  acc: DisclosureAcc,
  item: LeafRenderItem,
  rows: ChatMessage[],
  nextBoundary: string,
  answerIds: ReadonlySet<string>,
  rootOf: (id: string) => string,
): void {
  sealProcessGroup(acc, acc.group, acc.boundary);
  const crossedAnswer = rows.some((message) => answerIds.has(message.id));
  const heldPartialAnswer = rows.some(isErrorCardHeldWithAnswer);
  if (crossedAnswer) {
    acc.beforeAnswer.delete(acc.boundary);
    const answerRow = rows.find((message) => answerIds.has(message.id));
    const answerOwner = explicitRowTurnRoot(answerRow, rootOf);
    const kept = acc.group ?? (acc.carry?.boundary === nextBoundary ? acc.carry.group : undefined);
    acc.carry = { boundary: nextBoundary, answerOwner, group: kept, answerIndex: acc.out.length };
  } else if (heldPartialAnswer) {
    // OCV5-1015: a held partial answer kept outside the fold must not pull
    // subsequent recovery tools back above it and invert the timeline.
    acc.beforeAnswer.delete(acc.boundary);
    acc.carry = undefined;
  } else if (acc.group && acc.out.includes(acc.group)) {
    acc.beforeAnswer.set(acc.boundary, acc.group);
    acc.carry = undefined;
  } else {
    acc.carry = undefined;
  }
  acc.group = undefined;
  acc.out.push(item);
}

function appendFoldedDisclosureItem(
  acc: DisclosureAcc,
  item: LeafRenderItem,
  rows: ChatMessage[],
  nextBoundary: string,
  activeIds: ReadonlySet<string>,
  rootOf: (id: string) => string,
): void {
  const rowOwner = explicitRowTurnRoot(rows[0], rootOf);
  const carryMatchesTurn = !(acc.carry?.answerOwner && rowOwner && rowOwner !== acc.carry.answerOwner);
  if (acc.carry && acc.carry.boundary === nextBoundary && carryMatchesTurn && !acc.group) {
    if (!acc.carry.group || acc.out.indexOf(acc.carry.group) < 0) {
      const created: ProcessRenderItem = { kind: "process", key: "", members: [], items: [], active: false };
      acc.carry.group = created;
      acc.out.splice(acc.carry.answerIndex, 0, created);
      acc.carry.answerIndex += 1;
    }
    acc.carry.group.items.push(item);
    acc.carry.group.members.push(...rows);
    if (rows.some((message) => activeIds.has(message.id))) acc.carry.group.active = true;
    return;
  }
  if (acc.carry) acc.carry = undefined;
  const rejoin = !acc.group ? acc.beforeAnswer.get(nextBoundary) : undefined;
  if (rejoin && acc.out.includes(rejoin)) {
    acc.group = rejoin;
    acc.boundary = nextBoundary;
  } else if (!acc.group || acc.boundary !== nextBoundary) {
    sealProcessGroup(acc, acc.group, acc.boundary);
    acc.group = { kind: "process", key: "", members: [], items: [], active: false };
    acc.boundary = nextBoundary;
    acc.beforeAnswer.set(nextBoundary, acc.group);
    acc.out.push(acc.group);
  }
  acc.group.items.push(item);
  acc.group.members.push(...rows);
  if (rows.some((message) => activeIds.has(message.id))) acc.group.active = true;
}

// A grouped item only moves as a whole. Mixed groups stay on the timeline.
function disclosurePlacement(
  rows: readonly ChatMessage[],
  answerIds: ReadonlySet<string>,
  ownedArtifacts: ReadonlySet<string> | undefined,
  continuedErrors: ReadonlySet<string>,
) {
  let placement: ReturnType<typeof processMessagePlacement> | undefined;
  for (const row of rows) {
    const next = processMessagePlacement(row, answerIds.has(row.id), ownedArtifacts, continuedErrors.has(row.id));
    if (next === "standalone" || (placement && placement !== next)) return "standalone";
    placement = next;
  }
  return placement ?? "standalone";
}

export function discloseProcess(
  items: LeafRenderItem[],
  messages: ChatMessage[],
  finals: boolean[],
  sending: boolean,
  turnLineageParents?: ReadonlyMap<string, string>,
): RenderItem[] {
  const rootOf = turnLineageRoot(messages, turnLineageParents);
  const activeStart = currentTurnStartIndex(messages);
  const isLive = liveTurnPredicate(messages, activeStart, sending, rootOf);
  const answerIds = disclosureAnswerIds(messages, finals, isLive);
  const continuedErrors = continuedErrorIds(messages);
  const activeIds = sending ? collectActiveDisclosureIds(messages, activeStart, isLive) : new Set<string>();
  const assistantArtifactKeys = collectAssistantArtifactKeys(items);
  const acc: DisclosureAcc = {
    out: [],
    owner: "head",
    group: undefined,
    boundary: "",
    carry: undefined,
    shellOrdinal: new Map(),
    beforeAnswer: new Map(),
    interactive: undefined,
    terminal: undefined,
  };

  for (const item of items) {
    const rows = itemMessages(item);
    if (rows.length > 0 && rows.every(isClearedGoalRecord)) continue;
    if (rows.length > 0 && rows.every((message) => message.role === "goal" && !isHistoricalGoalRecord(message))) {
      continue;
    }
    const advanced = advanceDisclosureBoundary(rows, acc.owner);
    acc.owner = advanced.owner;
    const nextBoundary = advanced.boundary;
    flushBoundaryQueuesOnTurnChange(acc, nextBoundary);
    const placement = disclosurePlacement(rows, answerIds, assistantArtifactKeys.get(nextBoundary), continuedErrors);
    if (placement === "interactive") {
      (acc.interactive ??= { boundary: nextBoundary, items: [] }).items.push(item);
      continue;
    }
    if (isTerminalErroredRow(rows, continuedErrors)) {
      (acc.terminal ??= { boundary: nextBoundary, items: [] }).items.push(item);
      continue;
    }
    if (placement !== "process") {
      handleUnfoldedDisclosureItem(acc, item, rows, nextBoundary, answerIds, rootOf);
      continue;
    }
    appendFoldedDisclosureItem(acc, item, rows, nextBoundary, activeIds, rootOf);
  }

  flushAllBoundaryQueues(acc);
  // At most one ProcessDisclosure shell can be live at once: when an unfolded
  // item (e.g. a held partial answer) separates earlier work from a newer
  // active recovery shell, only the latest shell remains active.
  let seenActiveProcess = false;
  for (let i = acc.out.length - 1; i >= 0; i -= 1) {
    const item = acc.out[i];
    if (!item || item.kind !== "process" || !item.active) continue;
    if (seenActiveProcess) {
      item.active = false;
    } else {
      seenActiveProcess = true;
    }
  }
  return withActiveSwarm(acc.out, messages, activeStart, sending);
}

function processTurnRoot(
  process: RenderItem,
  rootOf: (id: string) => string,
): string | undefined {
  const rows = itemRows(process);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const owner = explicitRowTurnRoot(rows[i], rootOf);
    if (owner) return owner;
  }
  return undefined;
}

/**
 * OCV5-367: where a process shell's step timings start and end.
 * Consecutive background callback turns (`ccb-tn-*`, etc.) share no intervening
 * `user` row, so `following` and `endedAt` must also stop when an explicit turn
 * lineage root changes.
 */
export function processTimeBounds(
  items: readonly RenderItem[],
  process: RenderItem,
  knownIndex?: number,
  turnLineageParents?: ReadonlyMap<string, string>,
): { startedAt: number | null; endedAt: number | null; next?: ChatMessage; following: ChatMessage[] } {
  const index = typeof knownIndex === "number" && items[knownIndex] === process ? knownIndex : items.indexOf(process);
  const time = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const rootOf = turnLineageRoot([], turnLineageParents);
  const ownerRoot = processTurnRoot(process, rootOf);
  const before = index > 0 ? itemRows(items[index - 1]!).at(-1) : undefined;
  const rawAfter = index >= 0 && index + 1 < items.length ? itemRows(items[index + 1]!)[0] : undefined;
  const afterRoot = explicitRowTurnRoot(rawAfter, rootOf);
  const after = ownerRoot && afterRoot && afterRoot !== ownerRoot ? undefined : rawAfter;
  const following: ChatMessage[] = [];
  if (index >= 0) {
    for (let cursor = index + 1; cursor < items.length; cursor += 1) {
      let stopped = false;
      for (const message of itemRows(items[cursor]!)) {
        if (message.role === "user") {
          stopped = true;
          break;
        }
        const messageRoot = explicitRowTurnRoot(message, rootOf);
        if (ownerRoot && messageRoot && messageRoot !== ownerRoot) {
          stopped = true;
          break;
        }
        following.push(message);
      }
      if (stopped) break;
    }
  }
  return {
    startedAt: before && !before._liveUnit ? time(before.completedAt) ?? time(before.ts) : null,
    endedAt: after && after.role !== "user" && !after._liveUnit ? time(after.ts) : null,
    next: after,
    following,
  };
}

export function turnHasVisibleWork(
  processDisclosure: boolean,
  items: RenderItem[],
  messages: ChatMessage[],
  turnStart: number,
): boolean {
  if (processDisclosure && items.some((item) => item.kind === "process" && item.active)) return true;
  for (let i = Math.max(0, turnStart); i < messages.length; i += 1) {
    const message = messages[i];
    if (message && !message.cronPush && isPlatedAssistantMessage(message)) return true;
  }
  return false;
}

export function filterTimelineInputMessages(
  rawMessages: ChatMessage[],
  messagesFingerprint: string,
): ChatMessage[] {
  void messagesFingerprint;
  let next = rawMessages.filter((message) => {
    if (message.role === "user") return message.status !== "queued";
    if (message.role === "agent-group" || message.role === "delegate-progress") {
      return !isRoundtableDelegate(message._delegateRunId || message.runId);
    }
    // Filter before grouping/virtualization so a hidden board never splits the leader's process.
    return message.role !== "tool" ||
      !isPreOpeningRoundtable(message._swarmSnapshot ?? extractSwarmSnapshotFromMessage(message));
  });
  const shadowedAskTools = promptShadowedToolIds(next);
  if (shadowedAskTools.size > 0) next = next.filter((message) => !shadowedAskTools.has(message.id));
  return next;
}

/**
 * Returns true when a top-level `RenderItem` would statically render `null` in
 * `MessageRendererInner` / card components, preventing `PaintedTimelineRows`
 * from mounting zero-height `[data-chat-virtual-key]` wrapper shells.
 */
export function isSuppressedTopLevelRenderItem(
  item: RenderItem,
  turnStart: number,
  sending: boolean,
): boolean {
  if (item.kind !== "single") return false;
  const m = item.m;
  if (m._genPlaceholder) return false;
  if (
    m._timelineAuxiliary ||
    m.role === "runtime-event" ||
    isRedundantRuntimeEnvelope(m) ||
    Boolean(m._turnTapeProcess)
  ) {
    return true;
  }
  if (m._payloadDeferred || m._turnStatusRecord) return false;
  const inActiveTurn = item.idx >= turnStart;
  switch (messageKind(m)) {
    case "assistant":
      if (m._hideUnpublishedFallback === true) return true;
      if (isErrorCardHeld(m) && !isErrorCardHeldWithAnswer(m)) return true;
      return false;
    case "tool":
      return m.toolName === "TodoWrite" && inActiveTurn && sending;
    case "plan":
      return (m.steps?.length ?? 0) > 0 && inActiveTurn && sending;
    case "goal":
      return isClearedGoalRecord(m) || !isHistoricalGoalRecord(m);
    case "system":
      return isSilentSystemMessage(m);
    case "unknown":
      return m._timelineRecord !== true && !m._turnTapeId;
    default:
      return false;
  }
}

export function buildTimelineRenderPipeline(
  renderableMessages: ChatMessage[],
  turnLineageParents: ReadonlyMap<string, string>,
  sending: boolean,
  liveTurnUsage: { clientMessageId: string; usage: LiveTurnTokenUsageSnapshot } | undefined,
  processDisclosure: boolean,
) {
  const nextTurnStart = currentTurnStartIndex(renderableMessages);
  let nextRatingFinal: boolean[] = [];
  let leafItems: LeafRenderItem[] = [];
  try {
    nextRatingFinal = turnFinalAssistantFlags(renderableMessages, turnLineageParents);
    leafItems = coalesceTeam(renderableMessages, 0, sending, liveTurnUsage);
  } catch {
    nextRatingFinal = renderableMessages.map(() => false);
    leafItems = renderableMessages.map((m, absIdx) => ({
      kind: "single" as const,
      m,
      isLast: absIdx === renderableMessages.length - 1,
      idx: absIdx,
    }));
  }
  let nextRenderItems: RenderItem[] = processDisclosure
    ? discloseProcess(leafItems, renderableMessages, nextRatingFinal, sending, turnLineageParents)
    : leafItems;
  nextRenderItems = coalesceTaskApprovalGroups<SingleRenderItem, RenderItem>(
    nextRenderItems,
    renderItemKey,
  );
  nextRenderItems = nextRenderItems.filter(
    (item) => !isSuppressedTopLevelRenderItem(item, nextTurnStart, sending),
  );
  const nextActionRowFinal = turnRatingFlags(renderableMessages, nextRatingFinal, turnLineageParents);
  return {
    turnStart: nextTurnStart,
    ratingFinal: nextRatingFinal,
    renderItems: nextRenderItems,
    actionRowFinal: nextActionRowFinal,
  };
}
