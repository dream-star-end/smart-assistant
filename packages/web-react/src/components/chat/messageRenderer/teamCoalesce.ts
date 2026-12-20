import type { ChatMessage, LiveTurnTokenUsageSnapshot } from "../../../lib/chat/model";
import {
  HIDDEN_REVIEWER_AGENT_ID,
  messageKind,
  safeMessageSignature,
} from "../../../lib/chat/render";
import {
  delegateTokenUsage,
  displayCallTokenUsage,
  type DisplayTokenUsage,
  groupedCallTokenUsage,
  tokenUsageSignature,
  tokenUsageSnapshot,
} from "../tokenUsage";
import type { LeafRenderItem } from "./types";

export function tapeRenderPageKey(message: ChatMessage | undefined): string {
  if (!message) return "";
  if (message._historyPageKey) return message._historyPageKey;
  if (message._turnTapeProcessPageKey) return message._turnTapeProcessPageKey;
  // Rows cached by the immediately preceding build do not yet carry a cursor
  // page key. Derive a stable physical-ordinal bucket so an already-open long
  // session becomes virtualized immediately after upgrade; this is only a UI
  // render identity and does not alter, summarize or discard any record.
  if (message._turnTapeProcessLoadedFrom) {
    const ordinal = typeof message._turnTapeOrdinal === "number"
      ? message._turnTapeOrdinal
      : message._recordOrdinal;
    if (typeof ordinal === "number" && Number.isFinite(ordinal)) {
      return `${message._turnTapeProcessLoadedFrom}::legacy-bucket:${Math.floor(ordinal / 200)}`;
    }
  }
  return "";
}

function computeTurnAnchorsAndStages(messages: ChatMessage[]): {
  anchorOf: number[];
  stageOf: number[];
} {
  const total = messages.length;
  const anchorOf: number[] = new Array(total);
  const stageOf: number[] = new Array(total);
  let lastUser = -1;
  let stage = 0;
  for (let i = 0; i < total; i++) {
    const row = messages[i];
    if (row?.role === "user") {
      lastUser = i;
      stage = 0;
    }
    anchorOf[i] = lastUser;
    stageOf[i] = stage;
    if (row?.role === "assistant" && !row.cronPush && typeof row.text === "string" && row.text.trim().length > 0) {
      stage++;
    }
  }
  return { anchorOf, stageOf };
}

function findLiveTurnUsageFallbackIndex(
  messages: ChatMessage[],
  liveTurnUsage?: { clientMessageId: string; usage: LiveTurnTokenUsageSnapshot },
): number {
  if (!liveTurnUsage) return -1;
  const liveAnchor = messages.findIndex(
    (message) => message.role === "user" && message.id === liveTurnUsage.clientMessageId,
  );
  if (liveAnchor < 0) return -1;
  let liveFallbackIdx = -1;
  for (let i = liveAnchor + 1; i < messages.length && messages[i]?.role !== "user"; i++) {
    if (messages[i]?.role === "assistant") liveFallbackIdx = i;
  }
  return liveFallbackIdx;
}

function resolveMessageTokenUsage(
  absIdx: number,
  message: ChatMessage,
  liveFallbackIdx: number,
  liveTurnUsage?: { clientMessageId: string; usage: LiveTurnTokenUsageSnapshot },
): DisplayTokenUsage | undefined {
  return (
    displayCallTokenUsage(message._callUsage) ??
    tokenUsageSnapshot(message.usage) ??
    (absIdx === liveFallbackIdx && liveTurnUsage
      ? { ...liveTurnUsage.usage }
      : undefined)
  );
}

/** 面板成员资格:agent-group 且非隐藏审查员(审查卡恒单卡,按时序独立渲染)。 */
function isTeamPanelMember(m: ChatMessage | undefined): m is ChatMessage {
  return (
    !!m &&
    m._timelineRecord !== true &&
    messageKind(m) === "agent-group" &&
    m._delegateAgentId !== HIDDEN_REVIEWER_AGENT_ID
  );
}

function buildDelegateCostByAnchor(
  messages: ChatMessage[],
  anchorOf: readonly number[],
): Map<number, Record<string, string>> {
  const delegateCostByAnchor = new Map<number, Record<string, string>>();
  for (let i = 0; i < messages.length; i++) {
    const mm = messages[i];
    const delegates = mm?.role === "assistant" && Array.isArray(mm.usage?.delegates)
      ? mm.usage.delegates
      : [];
    if (delegates.length === 0) continue;
    const anchor = anchorOf[i] ?? -1;
    const rec = delegateCostByAnchor.get(anchor) ?? {};
    for (const d of delegates) {
      // 同 turn 若多条助手行都带 delegates,后者(最终答复行)胜。
      if (d && typeof d.agentId === "string" && typeof d.costCredits === "string") {
        rec[d.agentId] = d.costCredits;
      }
    }
    delegateCostByAnchor.set(anchor, rec);
  }
  return delegateCostByAnchor;
}

function indexSliceTeamBatches(
  slice: ChatMessage[],
  start: number,
  batchKeyOf: (absIdx: number) => string,
): Map<string, ChatMessage[]> {
  // Batches may interleave with other cards and physical tape pages. Collect
  // in encounter order once instead of rescanning the slice for each team.
  const batches = new Map<string, ChatMessage[]>();
  for (let i = 0; i < slice.length; i++) {
    const message = slice[i];
    if (!isTeamPanelMember(message)) continue;
    const key = batchKeyOf(start + i);
    const members = batches.get(key);
    if (members) members.push(message);
    else batches.set(key, [message]);
  }
  return batches;
}

function prepareTeams(messages: ChatMessage[], slice: ChatMessage[], start: number) {
  const { anchorOf, stageOf } = computeTurnAnchorsAndStages(messages);
  const batchKeyOf = (idx: number) =>
    `${anchorOf[idx]}:${stageOf[idx]}:${tapeRenderPageKey(messages[idx])}`;
  const costs = buildDelegateCostByAnchor(messages, anchorOf);
  return {
    batchKeyOf,
    batches: indexSliceTeamBatches(slice, start, batchKeyOf),
    costsAt: (idx: number) => costs.get(anchorOf[idx] ?? -1),
  };
}

function buildTeamLeafItem(
  members: ChatMessage[],
  sending: boolean,
  delegateCosts: Record<string, string> | undefined,
): LeafRenderItem {
  return {
    kind: "team",
    members,
    // 成本值取自别的行(助手行),不在成员 message sig 内 → 折进团队 sig(每成员 cost 拼入),
    // 否则成本后到时 TeamPanel 的 sig-only memo 会跳过重渲(见 TeamPanel 尾 memo 注释)。
    sig: members
      .map(
        (mm) =>
          `${safeMessageSignature(mm, { isLast: false, sending })}|c:${delegateCosts?.[mm._delegateAgentId ?? ""] ?? ""}|du:${tokenUsageSignature(delegateTokenUsage(mm))}`,
      )
      .join("||"),
    delegateCosts,
  };
}

function collectThinkingGroup(
  slice: ChatMessage[],
  sliceIdx: number,
  start: number,
  total: number,
  sending: boolean,
  consumedThinking: Set<number>,
): LeafRenderItem {
  const first = slice[sliceIdx]!;
  const absIdx = start + sliceIdx;
  const members: ChatMessage[] = [];
  const tapePageKey = tapeRenderPageKey(first);
  let lastAbs = absIdx;
  for (let j = sliceIdx; j < slice.length; j++) {
    const candidate = slice[j];
    if (!candidate || tapeRenderPageKey(candidate) !== tapePageKey) break;
    const kj = messageKind(candidate);
    if (kj === "thinking") {
      members.push(candidate);
      consumedThinking.add(start + j);
      lastAbs = start + j;
    } else if (kj !== "unknown") {
      break;
    }
  }
  const groupIsLast = lastAbs === total - 1;
  const sig = members
    .map((mm, k) => safeMessageSignature(mm, { isLast: groupIsLast && k === members.length - 1, sending }))
    .join("||");
  const thinkingUsage = groupedCallTokenUsage(members.map((member) => member._callUsage));
  return {
    kind: "thinking",
    members,
    sig: `${sig}|tu:${tokenUsageSignature(thinkingUsage)}`,
    isLast: groupIsLast,
    idx: absIdx,
    tokenUsage: thinkingUsage,
  };
}

/**
 * 把「队长**同一并行批次**委派的多个 agent-group」聚成一个团队项(≥2 → TeamPanel;单个
 * 退化回 AgentGroupCard),并合并连续 role=thinking 行。
 */
export function coalesceTeam(
  messages: ChatMessage[],
  start: number,
  sending: boolean,
  liveTurnUsage?: { clientMessageId: string; usage: LiveTurnTokenUsageSnapshot },
): LeafRenderItem[] {
  const total = messages.length;
  const slice = start === 0 ? messages : messages.slice(start);
  const liveFallbackIdx = findLiveTurnUsageFallbackIndex(messages, liveTurnUsage);
  let teams: ReturnType<typeof prepareTeams> | undefined;
  const items: LeafRenderItem[] = [];
  const consumedThinking = new Set<number>();

  for (let i = 0; i < slice.length; i++) {
    const m = slice[i];
    const absIdx = start + i;
    if (!m || consumedThinking.has(absIdx)) continue;
    const tokenUsage = resolveMessageTokenUsage(absIdx, m, liveFallbackIdx, liveTurnUsage);
    if (m._timelineRecord === true) {
      items.push({ kind: "single", m, isLast: absIdx === total - 1, idx: absIdx, tokenUsage });
      continue;
    }
    const kind = messageKind(m);
    if (kind === "agent-group") {
      // Most timelines have no group cards. Don't compute team-only anchors,
      // stages or costs until a row actually needs them.
      teams ??= prepareTeams(messages, slice, start);
      const costs = teams.costsAt(absIdx);
      if (isTeamPanelMember(m)) {
        const batchKey = teams.batchKeyOf(absIdx);
        const members = teams.batches.get(batchKey);
        if (!members) continue; // Already emitted at the first member's position.
        if (members.length >= 2) {
          teams.batches.delete(batchKey);
          items.push(buildTeamLeafItem(members, sending, costs));
          continue;
        }
      }
      items.push({
        kind: "single", m, isLast: absIdx === total - 1, idx: absIdx,
        delegateCost: costs?.[m._delegateAgentId ?? ""], tokenUsage,
      });
      continue;
    }
    if (kind === "thinking") {
      items.push(collectThinkingGroup(slice, i, start, total, sending, consumedThinking));
      continue;
    }
    items.push({ kind: "single", m, isLast: absIdx === total - 1, idx: absIdx, tokenUsage });
  }
  return items;
}
