import type { ChatMessage } from "../../lib/chat/model";

export type FindMatch = { index: number; key: string };
export type FindRole = "all" | "user" | "assistant";

/** Coalesced timeline row used to map a searchable message onto real DOM. */
export type FindRenderLookupItem = {
  key: string;
  memberKeys: readonly string[];
};

export type FindTarget = {
  renderIndex: number;
  renderKey: string;
  memberKey: string;
};

// Build while marking matching rows. Repeated Enter/Shift+Enter and alignment
// renders then resolve in constant time, even for a hit near the end.
export function indexFindHits(items: readonly FindRenderLookupItem[], keys: ReadonlySet<string>) {
  const targets = new Map<string, FindTarget>();
  const rowKeys = new Set<string>();
  if (keys.size === 0) return { targets, rowKeys };
  for (let renderIndex = 0; renderIndex < items.length; renderIndex++) {
    const { key: renderKey, memberKeys } = items[renderIndex]!;
    if (keys.has(renderKey) && !targets.has(renderKey)) {
      targets.set(renderKey, { renderIndex, renderKey, memberKey: renderKey });
    }
    for (const memberKey of memberKeys) {
      if (!keys.has(memberKey)) continue;
      // Highlight every containing row, but jump to the first one as before.
      rowKeys.add(renderKey);
      if (!targets.has(memberKey)) targets.set(memberKey, { renderIndex, renderKey, memberKey });
    }
  }
  return { targets, rowKeys };
}

/** A missing mapping cancels the jump; never guess from a raw message index. */
export function locateFindMatch(
  targets: ReadonlyMap<string, FindTarget>,
  match: FindMatch | null | undefined,
): FindTarget | null {
  if (!match || typeof match.key !== "string" || match.key.length === 0) return null;
  return targets.get(match.key) ?? null;
}

/**
 * Row key for a single ChatMessage. Same rule as MessageRenderer.renderItemKey
 * (single branch): `_timelineUnitKey ?? id`.
 */
export function timelineMessageKey(m: { _timelineUnitKey?: string; id?: string } | null | undefined): string {
  const key = m?._timelineUnitKey ?? m?.id;
  return typeof key === "string" && key.length > 0 ? key : "single-missing";
}

type MatchText = (message: ChatMessage, needle: string, word: RegExp | null) => boolean;
const matchLower: MatchText = (message, needle) => (message.text ?? "").toLowerCase().includes(needle);

/** Scoped to one open search. Limit retained folded text, never search coverage. */
export function createFindTextMatcher(): MatchText {
  const cache = new WeakMap<ChatMessage, { text: string; folded: string }>();
  let remaining = 1024 * 1024;
  return (message, needle, word) => {
    const text = message.text ?? "";
    const cached = cache.get(message);
    if (cached && cached.text === text) return cached.folded.includes(needle);
    if (cached) {
      remaining += cached.folded.length;
      cache.delete(message);
    }
    // A simple ASCII hit needs no full-body conversion. On a miss still
    // use Unicode lowercasing (e.g. İ or the Kelvin sign) and cache it.
    if (word?.test(text)) return true;
    const folded = text.toLowerCase();
    if (folded.length >= 64 && folded.length <= remaining) {
      cache.set(message, { text, folded });
      remaining -= folded.length;
    }
    return folded.includes(needle);
  };
}

export function findMatches(
  messages: readonly ChatMessage[], query: string, role: FindRole = "all", matchesText = matchLower,
): FindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  // Unicode lowercasing neither changes nor produces Han characters or ASCII
  // digits. Common Chinese queries need no folded copy of the transcript.
  const literal = /^[0-9\u3400-\u4dbf\u4e00-\u9fff]+$/.test(needle);
  // Only bounded ASCII alphanumerics can use this positive shortcut.
  const word = !literal && /^[a-z0-9]{1,64}$/.test(needle) ? new RegExp(needle, "i") : null;
  const out: FindMatch[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const m = messages[index];
    if (m.role !== "user" && m.role !== "assistant") continue;
    if (role !== "all" && m.role !== role) continue;
    if (literal ? (m.text ?? "").includes(needle) : matchesText(m, needle, word)) {
      out.push({ index, key: timelineMessageKey(m) });
    }
  }
  return out;
}

export function stepMatch(matches: readonly FindMatch[], current: number, dir: 1 | -1): number {
  if (matches.length === 0) return -1;
  if (!Number.isFinite(current) || current < 0 || current >= matches.length) {
    return dir > 0 ? 0 : matches.length - 1;
  }
  return (current + dir + matches.length) % matches.length;
}
