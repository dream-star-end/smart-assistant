// A wake hint has no authority. The callback must re-check ownership, leadership,
// the durable outbox and the normal exclusive session gate. Losing this cache
// only defers work until the next host reconciliation.
const pending = new Map<string, { scope: string; expires: number; run: () => Promise<void> }>();

export function rememberBusyRelease(id: string, scope: string, run: () => Promise<void>) {
  if (pending.size >= 256) pending.delete(pending.keys().next().value!);
  pending.set(id, { scope, expires: Date.now() + 180_000, run });
}

export function forgetBusyRelease(id: string) {
  pending.delete(id);
}

export function signalReleaseIdle(user: string, session: string) {
  if (!pending.size) return;
  for (const [id, hint] of pending) {
    if (hint.expires <= Date.now()) { pending.delete(id); continue; }
    if (hint.scope !== user + ":" + session) continue;
    pending.delete(id);
    // Let the original transport release its session claim first.
    setTimeout(() => { void hint.run().catch(() => {}); }, 1500).unref();
  }
}
