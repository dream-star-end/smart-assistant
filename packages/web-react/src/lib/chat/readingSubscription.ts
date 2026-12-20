import type { ChatMessage, ChatSession } from "./model";

export type ReadingProbe = {
  id: string;
  reading: () => boolean;
  onIdle: (listener: () => void) => () => void;
};

type Snapshot = {
  metaVersion: number;
  sessions: ReadonlyMap<string, Pick<ChatSession, "messages" | "_sendingInFlight">>;
};

/** Only coalesce repeated body deltas on an already mounted assistant.
 * Structural updates, including new tools/permissions, bypass this path. */
export function isStreamingAppend(prev: ChatMessage[], next: ChatMessage[]): boolean {
  // completedAt is a block timestamp even on intermediate WS frames.
  // The caller checks the actual turn sending flag on every render.
  const last = prev.length - 1;
  const a = prev[last];
  const b = next[last];
  if (prev.length !== next.length || !a || !b || a.role !== "assistant" || b.role !== "assistant" ||
    a.id !== b.id || b._errorCode || b._completed || b.usage || b.status === "error" ||
    !a.text || !b.text || b.text.length <= a.text.length || !b.text.startsWith(a.text)) return false;
  // An earlier whitespace-only delta can already have mounted this row.
  // Don't coalesce the first readable text behind the gesture timeout.
  if (!/\S/.test(a.text) && /\S/.test(b.text)) return false;
  // Only the text and transport stamps may change. Don't swallow e.g.
  // an error, action or completion appended together with the last text.
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (field === "text" || field === "completedAt" || field === "_appliedFrameSeqs" || field === "ts") continue;
    const key = field as keyof ChatMessage;
    if (a[key] !== b[key]) return false;
  }
  for (let i = 0; i < last; i++) if (prev[i] !== next[i]) return false;
  return true;
}

/** Coalesce React invalidations only. The socket, immediate persistence,
 * other subscribers and getSnapshot always see the latest frame. */
export function subscribeWhileReading(
  socket: { subscribe: (cb: () => void) => () => void; getSnapshot: () => Snapshot },
  probe: { current: ReadingProbe | null },
  notify: () => void,
) {
  // sessions is a reused Map; retain the immutable slice, not the Map.
  let previous = probe.current;
  let meta = socket.getSnapshot().metaVersion;
  let rows = previous ? socket.getSnapshot().sessions.get(previous.id)?.messages : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    detach?.();
    detach = undefined;
  };
  const flush = () => {
    cancel();
    notify();
  };
  const unsubscribe = socket.subscribe(() => {
    const reader = probe.current;
    const snap = socket.getSnapshot();
    const session = reader && snap.sessions.get(reader.id);
    const batch = reader && reader === previous && meta === snap.metaVersion &&
      session?._sendingInFlight && reader.reading() && rows && isStreamingAppend(rows, session.messages);
    previous = reader;
    meta = snap.metaVersion;
    rows = session?.messages;
    if (!batch) {
      flush();
    } else if (timer === undefined) {
      detach = reader.onIdle(flush);
      // Bound a continuous gesture, without restarting the timer per token.
      timer = setTimeout(flush, 450);
    }
  });
  return () => {
    cancel();
    unsubscribe();
  };
}
