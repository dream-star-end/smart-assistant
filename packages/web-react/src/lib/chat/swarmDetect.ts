import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { engineUiHints } from "../engineCapabilityHints";
import type { ChatMessage } from "./model";
import { extractSwarmSnapshotFromMessage, isPreOpeningRoundtable } from "./swarmBoardEvidence";
export { extractSwarmSnapshotFromMessage, isSwarmActive } from "./swarmBoardEvidence";

export type SwarmOpenRequest = {
  snapshot: SwarmSnapshot;
  /** Specific timeline message id for turn-scoped board tracking. */
  cardId?: string;
  /** Specific wire/persisted block id for turn-scoped board tracking. */
  blockId?: string;
  focusMember?: string | null;
  focusChannel?: string | null;
  focusSeq?: number | null;
};

export type SwarmCardEntry = {
  messageId: string;
  blockId?: string;
  snapshot: SwarmSnapshot;
};

/**
 * UI-side check for Antigravity models capable of Swarm mode without
 * pulling the full Node model metadata table into the first-screen browser chunk.
 * Both local Antigravity and remote-pool (`-remote`) Antigravity routes support
 * Swarm mode (local uses CLI native swarm; remote uses container-side Swarm runtime).
 */
export function isAntigravityModelForUi(
  modelId: string | null | undefined,
  models?: readonly { id: string; engine?: string; placement?: string }[],
): boolean {
  if (!modelId) return false;
  const hit = models?.find((m) => m.id === modelId);
  if (hit?.engine) return engineUiHints(hit.engine)?.swarm === true;
  return /^antigravity-/i.test(modelId);
}

/** Find the latest SwarmCardEntry in a session's message timeline. */
export function latestSwarmCard(messages: readonly ChatMessage[]): SwarmCardEntry | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const snap = extractSwarmSnapshotFromMessage(msg);
    if (snap && msg) {
      // Don't fall through to a previous turn's board while the leader is working.
      if (isPreOpeningRoundtable(snap)) return null;
      return { messageId: msg.id, blockId: msg.blockId, snapshot: snap };
    }
  }
  return null;
}

/** Look up a specific turn's SwarmBoard card by messageId or blockId. */
export function findSwarmCardByIdentity(
  messages: readonly ChatMessage[],
  cardId?: string | null,
  blockId?: string | null,
): SwarmCardEntry | null {
  if (!cardId && !blockId) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if ((cardId && msg.id === cardId) || (blockId && msg.blockId === blockId)) {
      const snap = extractSwarmSnapshotFromMessage(msg);
      if (snap && !isPreOpeningRoundtable(snap)) return { messageId: msg.id, blockId: msg.blockId, snapshot: snap };
    }
  }
  return null;
}

/** Find the latest SwarmSnapshot in a session's message timeline. */
export function latestSwarmSnapshot(messages: readonly ChatMessage[]): SwarmSnapshot | null {
  return latestSwarmCard(messages)?.snapshot ?? null;
}
