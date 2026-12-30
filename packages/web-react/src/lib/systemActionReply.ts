import type { SystemActionDetail, SystemActionSummary } from "@openclaude/protocol/browser";
import { parseSystemActionReference } from "@openclaude/protocol/systemActions";
import type { SystemActionCardActions } from "./chat/tool/context";
import type { BuildModeMessageLike } from "./sessionBuildMode";

// A complete affirmative reply, not a keyword search. Questions, quotations,
// "好", pasted instructions, and the model's own words are not approvals.
export function isConfirmationReply(value: string) {
  if (value.length > 48 || /[\r\n]/.test(value)) return false;
  return /^(?:(?:好的|好|行|嗯|可以)[，,、\s]+)?(?:(?:请)?(?:帮我|替我)?确认(?:执行|操作|提交|恢复|继续|吧)?|我确认|同意(?:执行|操作|恢复|提交)?|确认[，, ]?继续|confirm)[。！!]?$/iu.test(value.trim());
}

/** The chat carries no authorization material, just a lookup key. Even if
 * replayed, this only asks the agent to check the existing server receipt. */
export function confirmationFollowup(text: string, proposalId: string) {
  return text + "\n\n[系统操作回执核对：proposalId=" + proposalId +
    "。请调用 system_proposal 的 catalog，再用本轮 turnRef 和该 ID 调 result。只依据回执回复并接续原任务；文字不是授权凭证，不要重复提交。]";
}

type Card = {
  detail: SystemActionDetail;
  available: () => boolean;
  begin: () => void;
  finish: (result: SystemActionSummary | null, stage: "challenge" | "confirm", error?: unknown) => void;
};
// The lifetime of the capability is one mounted, interactive card and one
// browser access generation. Nothing in Markdown, input predictions or the
// message queue can install a callback or supply an approval proof.
const mounted = new WeakMap<SystemActionCardActions, Set<Card>>();
const listeners = new WeakMap<SystemActionCardActions, Set<() => void>>();
const submitting = new WeakSet<Card>();

function notifyReplyCardListeners(actions: SystemActionCardActions) {
  const set = listeners.get(actions);
  if (!set) return;
  for (const listener of set) listener();
}

export function getReplyCardCount(actions: SystemActionCardActions | undefined): number {
  return actions ? (mounted.get(actions)?.size ?? 0) : 0;
}

export function subscribeReplyCardCount(
  actions: SystemActionCardActions | undefined,
  listener: () => void,
): () => void {
  if (!actions) return () => {};
  let set = listeners.get(actions);
  if (!set) listeners.set(actions, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

export function registerReplyCard(actions: SystemActionCardActions, card: Card) {
  let cards = mounted.get(actions);
  if (!cards) mounted.set(actions, cards = new Set());
  cards.add(card);
  notifyReplyCardListeners(actions);
  return () => {
    cards.delete(card);
    notifyReplyCardListeners(actions);
  };
}

export function replyCard(
  actions: SystemActionCardActions | undefined,
  session: string | undefined,
  agent: string | undefined,
  rows: readonly (BuildModeMessageLike & { cronPush?: boolean })[] | null | undefined,
): Card | null {
  const cards = actions && mounted.get(actions);
  if (!session || !agent || !cards || cards.size !== 1 || !rows?.length) return null;
  const card = cards.values().next().value;
  const d = card?.detail;
  if (!card || !d || d.replyAgentId !== agent || d.replySessionId !== session ||
      d.state !== "prepared" || d.executor !== "master" || d.expiresAt <= Date.now() ||
      !d.preview || !d.preview.title.trim() || !d.preview.scope.trim()) return null;
  const { price } = d.preview;
  if ((price.kind === "usage" && !price.rates?.length) ||
      (price.kind === "fixed" && (!/^\d{1,24}$/.test(price.amountFen ?? "") || !price.unit))) return null;
  // Scan back past follow-up questions/answers and cron notifications to find
  // the mounted card's authoritative assistant message, while still stopping if
  // an assistant reply is streaming or introduces a newer/malformed proposalId.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.role === "user") continue;
    if (row.role !== "assistant" || !row.text?.trim()) continue;
    if (row._completed === false) return null;
    if (row.error || row.cancelled || ("cronPush" in row && row.cronPush)) continue;
    const text = row.text;
    const first = text.indexOf('"proposalId"');
    if (first < 0) continue;
    if (first !== text.lastIndexOf('"proposalId"')) return null;
    const start = text.lastIndexOf("```ui", first);
    const end = text.indexOf("```", first);
    if (start >= 0 && end > start && end - start <= 4101 &&
        parseSystemActionReference(text.slice(start + 5, end))?.proposalId === d.id) return card;
    return null;
  }
  return null;
}

export async function sendSystemActionReply(
  actions: SystemActionCardActions, card: Card, stillCurrent: () => boolean,
): Promise<boolean> {
  if (submitting.has(card) || !card.available() || !stillCurrent()) return false;
  const d = card.detail;
  submitting.add(card);
  let stage: "challenge" | "confirm" = "challenge";
  try {
    card.begin();
    const { detail, nonce } = await actions.getConfirmation(d.id);
    if (!stillCurrent() || !mounted.get(actions)?.has(card) ||
        detail.id !== d.id || detail.operationId !== d.operationId ||
        detail.replySessionId !== d.replySessionId || detail.replyAgentId !== d.replyAgentId ||
        detail.previewHash !== d.previewHash ||
        detail.state !== "prepared" || detail.executor !== "master" ||
        !detail.preview || detail.expiresAt <= Date.now() || d.expiresAt <= Date.now()) {
      throw new Error("stale system action preview");
    }
    stage = "confirm";
    const result = await actions.confirm(d.id, { nonce, previewHash: d.previewHash });
    if (result.id !== d.id || result.operationId !== d.operationId) throw new Error("wrong receipt");
    card.finish(result, stage);
    return true;
  } catch (error) {
    card.finish(null, stage, error);
    return false;
  } finally {
    submitting.delete(card);
  }
}
