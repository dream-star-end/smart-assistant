/**
 * Local bridge rendezvous only. PG row locks and gateway retire, NOT this
 * process-local table, decide whether the old writer can be removed.
 */
import { createLimitRegistry } from "@openclaude/kernel";
import { isContainerStopFenced } from "./containerStopFence.js";

export interface ImagePeer {
  idle(): boolean;
  // Advisory only. The outbox keeps unstarted messages, not this process.
  yieldTurns?(waitMs: number): void;
  preview?: boolean;
  hold(): void;
  release(): void;
  replace(): void;
}

type Entry = { peers: Set<ImagePeer>; held: boolean };
const connections = new Map<number, Entry>();
interface Writer {
  resume: () => void | Promise<void>;
  edge: symbol;
  retryUntil: number;
  timer?: ReturnType<typeof setTimeout>;
  due?: number;
  until: number;
  next: number;
  expires: number;
  followUpMs?: number;
  waitingForPeer?: symbol;
  ending?: string;
  busyUntil?: number;
  checking: boolean;
  retries: number;
  reservation?: {
    gate: NonNullable<ReturnType<typeof holdImagePeers>>;
    timer: ReturnType<typeof setTimeout>;
  };
}
const pending = new Map<number, Writer>();
// The browser keeps its queued work and is never placed in "awaiting ACK".
// A long task or stuck permission dialog must not freeze other sessions.
const limits = createLimitRegistry();
const domain = "commercial.runtime_handoff";
function budget(name: string, value: number, rationale: string) {
  const id = domain + "." + name;
  limits.register({ id, domain, owner: "commercial-supervisor", tier: "L2_budget",
    unit: "ms", value, onHit: "backpressure", rationale });
  return limits.resolve(id);
}
const YIELD_MS = budget("yield_ms", 8_000, "Let the waiting writer drain before another client outbox wave; stay below the wire ceiling.");
export const BROWSER_HOLD_MS = budget("browser_hold_ms", 45_000, "Bound transfer of an already held browser transport to a replacement gateway.");
export const BROWSER_YIELD_MS = YIELD_MS;
const QUIET_MS = budget("quiet_ms", 2_000, "Guarantee a send opportunity even if another terminal edge arrives.");
const INTENT_TTL_MS = budget("intent_ttl_ms", 120_000, "Forget a stale handoff intent without renewed evidence for two supervisor sweeps.");
const RESERVE_MS = budget("reserve_ms", 1_500, "Bound early peer hold before the confirmed two-phase transfer takes ownership.");
export const IMAGE_VERIFY_BURST_MS = budget("verify_burst_ms", 1_500, "Coalesce only overlapping verification denials, never readiness.");

function publish(id: number, waitMs: number) {
  for (const p of connections.get(id)?.peers ?? []) p.yieldTurns?.(waitMs);
}

export function writerWaitMs(id: number): number {
  const entry = pending.get(id);
  if (!entry || entry.expires <= Date.now()) return 0;
  return Math.max(0, entry.until - Date.now());
}

// Any new terminal or reservation invalidates an older PG observation, even
// if no browser yield was sent (quiet period, live preview, previous hold).
export function imageBoundaryEdge(id: number): symbol | undefined {
  return pending.get(id)?.edge;
}

export function withdrawImageYield(id: number, edge: symbol | undefined, reader?: string): void {
  const w = pending.get(id);
  if (!w || w.edge !== edge) return;
  // A single row can be the final itself, still visible before COMMIT.
  // Only a positively identified *other* reader can waive the reservation.
  // This is a hint for input latency, not authority to retire the writer.
  if (reader !== undefined && (!w.ending || reader === w.ending)) return;
  if (w.ending) w.busyUntil = Date.now() + RESERVE_MS;
  if (connections.get(id)?.held || !writerWaitMs(id)) return;
  w.until = 0;
  w.next = Math.min(w.next, Date.now() + QUIET_MS);
  publish(id, 0);
}

function yieldNextBatch(id: number, w: Writer) {
  const now = Date.now();
  if (now < w.next || connections.get(id)?.held) return;
  // An iframe/browser can have a genuine, indefinitely long lifetime. It
  // already blocks retirement, so applying producer backpressure cannot help.
  for (const peer of connections.get(id)?.peers ?? []) if (peer.preview) return;
  w.until = now + YIELD_MS;
  w.next = w.until + QUIET_MS;
  w.retries = 0;
  publish(id, YIELD_MS);
}

// Only the actual bounded peer hold, not a long-lived stale-generation
// intent, disqualifies this carrier for a *new* outbox delivery.
export function imageTransferHeld(id: number): boolean {
  return connections.get(id)?.held === true;
}

export function hasGenerationClients(id: number): boolean {
  return connections.has(id);
}

// Unlike a chat socket, a browser stream or iframe cannot be rebound by
// replaying its open frame. Keep the writer until the session itself ends.
export function pinLocalPreview(id: number): () => void {
  if (isContainerStopFenced(id)) throw new Error("preview generation retiring");
  const off = registerImagePeer(id, {
    preview: true, idle: () => false, hold() {}, release() {}, replace() {},
  });
  if (!off) throw new Error("preview generation changing");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    signalImageBoundary(id);
    off();
  };
}

export function registerImagePeer(id: number, peer: ImagePeer): (() => void) | null {
  const entry = connections.get(id) ?? { peers: new Set<ImagePeer>(), held: false };
  if (entry.held) return null;
  entry.peers.add(peer);
  if (peer.preview && writerWaitMs(id)) {
    pending.get(id)!.until = 0;
    publish(id, 0);
  }
  connections.set(id, entry);
  return () => {
    entry.peers.delete(peer);
    if (!entry.peers.size && !entry.held && connections.get(id) === entry) {
      connections.delete(id);
      // Headless work can outlive the last browser socket.
      signalImageBoundary(id);
    }
  };
}

export function atImageBoundary(id: number, resume?: Writer["resume"]): void {
  const w = pending.get(id);
  if (!resume) {
    if (w) {
      cancelImageReservation(id);
      clearTimeout(w.timer);
      pending.delete(id);
      if (w.until > Date.now() && !connections.get(id)?.held) publish(id, 0);
    }
    return;
  }
  if (w) {
    w.resume = resume;
    w.expires = Date.now() + INTENT_TTL_MS;
    return;
  }
  if (pending.size >= 512) atImageBoundary(pending.keys().next().value!);
  pending.set(id, { resume, edge: Symbol(), until: 0, retryUntil: 0, next: 0, expires: Date.now() + INTENT_TTL_MS,
    checking: false, retries: 0 });
}

export function signalImageBoundary(id: number, delayMs = 100): void {
  const w = pending.get(id);
  if (!w) return;
  if (Date.now() >= w.expires) return atImageBoundary(id);
  // Never consume the only wake-up on a stale PG observation. In particular
  // terminal CAS may still be in its enclosing transaction when the stream
  // closes. Coalesce bursts, retaining a trailing edge during an async check.
  if (w.checking) {
    w.followUpMs = Math.min(w.followUpMs ?? delayMs, delayMs);
    return;
  }
  const due = Date.now() + delayMs;
  if (w.timer) {
    if (w.due !== undefined && w.due <= due) return;
    clearTimeout(w.timer);
  }
  w.due = due;
  w.timer = setTimeout(async () => {
    delete w.timer;
    delete w.due;
    if (pending.get(id) !== w) return;
    if (Date.now() >= w.expires) return atImageBoundary(id);
    w.checking = true;
    try { await w.resume(); }
    finally {
      w.checking = false;
      if (pending.get(id) === w && w.followUpMs !== undefined) {
        const wait = w.followUpMs;
        delete w.followUpMs;
        signalImageBoundary(id, wait);
      } else if (pending.get(id) === w && w.retries < 4) {
        // Only follow an actual terminal edge, not every busy container.
        // The last PG commit can land after 0.4 + 0.8 + 1.6 s. Use a final
        // check at 6 s only inside the existing yield, never extend it.
        const retry = 400 * 2 ** w.retries;
        const end = w.retries === 3 ? Math.min(w.retryUntil, w.until) : w.retryUntil;
        if (Date.now() + retry < end) {
          w.retries++;
          signalImageBoundary(id, retry);
        }
      }
    }
  }, delayMs);
  w.timer.unref();
}

// Synchronous to get ahead of the next prompt pump, never an authority
// for retiring the container. A rolled-back CAS can only cost one short yield.
export function noteImageTurnEnd(id: number, source: "turn" | "headless" = "turn", dispatchId?: string): void {
  const w = pending.get(id);
  if (!w) return;
  if (Date.now() >= w.expires) return atImageBoundary(id);
  w.edge = Symbol();
  delete w.busyUntil;
  w.ending = dispatchId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(dispatchId)
    ? dispatchId.toLowerCase() : undefined;
  // PG may still see multiple unfinished transactions. A short browser
  // yield can be withdrawn without losing the last asynchronous CAS edge.
  w.retryUntil = Date.now() + YIELD_MS;
  w.retries = 0;
  // A child or pre-send cancellation has no browser final to outrun.
  // Keep its recheck and invalidate stale observations without pausing
  // a parent that may still run for hours.
  if (source === "turn") yieldNextBatch(id, w);
  signalImageBoundary(id, 0);
}

// A ready old tab (including legacy clients) can send between stream
// completion and our async PG/endpoint recheck. Reserve that idle boundary
// synchronously, BEFORE admission. A reservation is not permission to retire.
// Only handoff can take it; after that the ordinary two-phase fence owns it.
export function reserveImageBoundary(id: number, isBusinessTurn: () => boolean): void {
  const w = pending.get(id);
  if (!w || w.reservation || w.expires <= Date.now() || (w.busyUntil ?? 0) > Date.now() || !isBusinessTurn()) return;
  const gate = holdImagePeers(id);
  if (!gate) return;
  w.edge = Symbol();
  const timer = setTimeout(() => cancelImageReservation(id), RESERVE_MS);
  timer.unref();
  w.reservation = { gate, timer };
  signalImageBoundary(id, 0);
}

function takeReservation(id: number) {
  const w = pending.get(id);
  if (!w?.reservation) return null;
  const { timer, gate } = w.reservation;
  clearTimeout(timer);
  delete w.reservation;
  return gate;
}

export function cancelImageReservation(id: number) {
  takeReservation(id)?.finish(false);
}

export function claimImagePeers(id: number) {
  const gate = takeReservation(id) ?? holdImagePeers(id);
  const w = pending.get(id);
  if (gate?.idle()) {
    if (w) w.waitingForPeer = undefined;
    return gate;
  }
  // PG was idle, but an asynchronous bridge cleanup may outlast the
  // terminal checks. Remember just this edge, not a transferable permit.
  if (w && (gate || !connections.get(id)?.held)) w.waitingForPeer = w.edge;
  gate?.finish(false);
  return null;
}

// A late lease, settlement or pong can be the last blocker without emitting
// another final. Only wake the existing writer; all admission checks rerun.
export function signalIdleImagePeer(id: number | undefined): void {
  if (!id) return;
  const w = pending.get(id);
  if (!w || w.waitingForPeer !== w.edge) return;
  const entry = connections.get(id);
  if (!entry || entry.held) return;
  for (const peer of entry.peers) if (!peer.idle()) return;
  w.waitingForPeer = undefined;
  signalImageBoundary(id, 0);
}

export function holdImagePeers(id: number) {
  const entry = connections.get(id) ?? { peers: new Set<ImagePeer>(), held: false };
  const peers = [...entry.peers];
  if (entry.held || peers.some(p => !p.idle())) return null;
  connections.set(id, entry);
  entry.held = true;
  for (const peer of peers) peer.hold();
  let done = false;
  return {
    idle: () => !done && peers.every(p => p.idle()),
    finish(replace: boolean) {
      if (done) return;
      done = true;
      entry.held = false;
      if (!entry.peers.size) connections.delete(id);
      const w = pending.get(id);
      if (w && !replace) w.until = 0;
      for (const p of peers) {
        if (!entry.peers.has(p)) continue;
        if (replace) p.replace();
        else { p.release(); p.yieldTurns?.(0); }
      }
    },
  };
}
