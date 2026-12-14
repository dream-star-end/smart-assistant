/**
 * Local bridge rendezvous only. PG row locks and gateway retire, NOT this
 * process-local table, decide whether the old writer can be removed.
 */
import { isContainerStopFenced } from "./containerStopFence.js";

export interface ImagePeer {
  idle(): boolean;
  hold(): void;
  release(): void;
  replace(): void;
}

type Entry = { peers: Set<ImagePeer>; held: boolean };
const connections = new Map<number, Entry>();
const pending = new Map<number, () => void>();

export function hasGenerationClients(id: number): boolean {
  return connections.has(id);
}

// Unlike a chat socket, a browser stream or iframe cannot be rebound by
// replaying its open frame. Keep the writer until the session itself ends.
export function pinLocalPreview(id: number): () => void {
  if (isContainerStopFenced(id)) throw new Error("preview generation retiring");
  const off = registerImagePeer(id, {
    idle: () => false, hold() {}, release() {}, replace() {},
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
  connections.set(id, entry);
  return () => {
    entry.peers.delete(peer);
    if (!entry.peers.size && !entry.held && connections.get(id) === entry) {
      connections.delete(id);
      pending.delete(id);
    }
  };
}

export function atImageBoundary(id: number, resume?: () => void): void {
  pending.delete(id);
  if (!resume || !connections.has(id)) return;
  if (pending.size >= 512) pending.delete(pending.keys().next().value!);
  pending.set(id, resume);
}

export function signalImageBoundary(id: number): void {
  const resume = pending.get(id);
  if (!resume) return;
  pending.delete(id);
  // PG terminal and final stream callbacks often finish in adjacent ticks.
  setTimeout(resume, 150).unref();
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
      for (const p of peers) {
        if (!entry.peers.has(p)) continue;
        if (replace) p.replace();
        else p.release();
      }
    },
  };
}
