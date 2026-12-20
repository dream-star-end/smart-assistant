import type { ChatMessage } from "../model";

// The synchronous finishDispatch → clearPendingDispatch path also looks up
// the user row to recover its send attempt. Never cache across merges: rows
// can be edited in place by later frames, even at the same array length.
const batches = new WeakMap<ChatMessage[], Map<string, ChatMessage>>();

export function historyUserRow(rows: ChatMessage[], id: string): ChatMessage | undefined {
  const batch = batches.get(rows);
  return batch ? batch.get(id) : rows.find((row) => row.role === "user" && row.id === id);
}

export function withHistoryUserRows(rows: ChatMessage[], run: () => void): void {
  if (batches.has(rows)) return run();
  const users = new Map<string, ChatMessage>();
  for (const row of rows) {
    // Preserve Array.find semantics for duplicate IDs in legacy caches.
    if (row.role === "user" && !users.has(row.id)) users.set(row.id, row);
  }
  batches.set(rows, users);
  try {
    run();
  } finally {
    batches.delete(rows);
  }
}
