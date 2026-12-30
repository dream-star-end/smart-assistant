import {
  EXPERIENCE_BUDGET_WIRE,
  parseExperienceBudgetReport,
  type ExperienceBudgetReport,
} from "@openclaude/protocol";
import type { ContainerIdentity } from "../crypto/containerVerifier.js";

type Sample = {
  containerId: number;
  seenAt: number;
  ambiguousUntil: number;
  report: ExperienceBudgetReport | null;
};

// Process-local evidence only. Never used to resolve policy, project L2, infer a
// session's consumption or modify settings. A cold/replaced process starts empty.
const samples = new Map<bigint, Sample>();
const { freshnessMs, maxObservers } = EXPERIENCE_BUDGET_WIRE;

/** Only called after container verification and authoritative admin lookup. */
export function recordExperienceBudgetObservation(
  { userId, containerId }: Pick<ContainerIdentity, "userId" | "containerId">,
  header: unknown,
  nowMs: number,
): void {
  if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(containerId) || containerId < 1) return;
  const uid = BigInt(userId);
  const previous = samples.get(uid);
  // Re-ordered handoffs can't identify the user's actual session. Suppress evidence
  // until the last observation from any *other* container is outside the window.
  const ambiguousUntil = previous && previous.containerId !== containerId
    ? previous.seenAt + freshnessMs
    : previous?.ambiguousUntil ?? 0;
  samples.delete(uid);
  for (const [key, item] of samples) {
    if (samples.size < maxObservers && nowMs - item.seenAt < freshnessMs) break;
    samples.delete(key);
  }
  samples.set(uid, {
    containerId,
    seenAt: nowMs,
    ambiguousUntil,
    report: parseExperienceBudgetReport(header),
  });
}

export function readExperienceBudgetObservation(
  uid: bigint,
  nowMs = Date.now(),
): (ExperienceBudgetReport & { readonly observedAt: string }) | null {
  const sample = samples.get(uid);
  if (!sample) return null;
  if (nowMs < sample.seenAt || nowMs - sample.seenAt >= freshnessMs) {
    samples.delete(uid);
    return null;
  }
  if (!sample.report || nowMs < sample.ambiguousUntil) return null;
  return { ...sample.report, observedAt: new Date(sample.seenAt).toISOString() };
}
