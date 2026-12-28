import type { RenderItem } from "./types";

type MountedAnswer = {
  scope: string;
  owner: string;
  reactKey: string;
  text?: string;
  unit?: string;
};

/** Keep only mounted local answers and their first exact server replacement.
 * This is a React identity, never a lookup key for history, search or geometry.
 * A canonical row mounted from scratch always uses its own unit key. */
export function mountedAnswers(
  items: readonly RenderItem[],
  scope: string | undefined,
  previous: ReadonlyMap<string, MountedAnswer>,
): Map<string, MountedAnswer> {
  const next = new Map<string, MountedAnswer>();
  if (!scope) return next;
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== "single" || item.m.role !== "assistant") continue;
    const m = item.m;
    const id = m.id;
    if (!id || typeof id !== "string") continue;
    if (seen.has(id)) {
      next.delete(id);
      continue;
    }
    seen.add(id);
    const owner = m._clientMessageId;
    if (!owner || typeof owner !== "string" || m._payloadDeferred || m._errorCode || m._genPlaceholder) continue;
    const unit = m._timelineUnitKey;
    if (!unit && !m._timelineRecord && m._source !== "server" && typeof m.text === "string") {
      next.set(id, { scope, owner, reactKey: JSON.stringify([scope, owner, id]), text: m.text });
      continue;
    }
    const prev = previous.get(id);
    if (!unit || !prev || prev.scope !== scope || prev.owner !== owner || m._source !== "server" || !m._timelineRecord) continue;
    if (prev.unit ? prev.unit === unit : prev.text && prev.text === m.text) {
      next.set(id, { scope, owner, reactKey: prev.reactKey, unit });
    }
  }
  return next;
}
