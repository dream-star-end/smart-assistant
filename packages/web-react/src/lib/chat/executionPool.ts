import { sessionDevice } from "../sessionExecution";
import { ChatSocket, type ChatSocketDeps, type ChatSnapshot } from "./socket";
import type { StoredSession } from "../persist";

/**
 * One browser persistence/auth coordinator, one actual ChatSocketCore per
 * environment. A link owns its reconnects, controls, turn queues and cursors.
 * Selecting a different conversation never repoints a healthy transport.
 */
export class ExecutionPool {
  private readonly links = new Map<string | null, ChatSocket>();
  private readonly awake = new Set<ChatSocket>();
  private readonly listeners = new Set<() => void>();
  private readonly unsub = new Map<ChatSocket, () => void>();
  private user?: string;
  private activeId?: string;
  private started = false;
  private gate = false;
  private lane = true;
  private revision = 0;
  private meta = 0;
  private cached?: ChatSnapshot;
  private readonly cloud: ChatSocket;
  current: ChatSocket;

  constructor(private readonly deps: ChatSocketDeps) {
    this.cloud = this.current = this.create(null);
  }

  private create(device: string | null) {
    const link = new ChatSocket(this.deps);
    link.selectExecution(this.user, device);
    this.links.set(device, link);
    let last = link.getSnapshot().metaVersion;
    this.unsub.set(link, link.subscribe(() => {
      const next = link.getSnapshot().metaVersion;
      const changed = next !== last;
      last = next;
      this.publish(changed);
    }));
    return link;
  }

  private publish(meta = true) {
    this.revision++;
    if (meta) this.meta++;
    this.cached = undefined;
    for (const listen of this.listeners) listen();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ChatSnapshot => {
    if (this.cached) return this.cached;
    const active = this.current.getSnapshot();
    const result = { ...active, version: this.revision, metaVersion: this.meta };
    if (this.links.size > 1) {
      const sessions: ChatSnapshot["sessions"] = new Map();
      const pending = new Set<string>();
      const restoring = new Set<string>();
      for (const link of this.links.values()) {
        const snap = link.getSnapshot();
        for (const [id, session] of snap.sessions) {
          if (link.sessions.has(id)) sessions.set(id, session);
        }
        for (const id of snap.transportPendingSessionIds) pending.add(id);
        for (const id of snap.restoreBannerSessionIds ?? []) restoring.add(id);
      }
      result.sessions = sessions;
      result.transportPendingSessionIds = pending;
      result.restoreBannerSessionIds = restoring.size ? restoring : null;
    }
    return (this.cached = result);
  };

  private owner(id: string) {
    for (const link of this.links.values()) if (link.sessions.has(id)) return link;
    return undefined;
  }

  /** Read-only paths (including render) never create or connect a socket. */
  read(id: string) {
    if (this.links.size <= 1) return this.cloud;
    return this.owner(id) ?? this.links.get(sessionDevice(this.user, id)) ?? this.cloud;
  }

  get size() {
    let n = 0;
    for (const link of this.links.values()) n += link.sessions.size;
    return n;
  }

  *entries() {
    for (const link of this.links.values()) yield* link.sessions.entries();
  }

  private activate(link: ChatSocket) {
    if (this.awake.has(link)) return;
    this.awake.add(link);
    if (this.started) link.start();
    link.setLaneReady(this.lane);
    link.setGateReady(this.gate && this.started);
  }

  private dispose(key: string, link: ChatSocket) {
    this.unsub.get(link)?.();
    this.unsub.delete(link);
    this.awake.delete(link);
    link.disposeExecution();
    this.links.delete(key);
  }

  forSession(id: string) {
    const existing = this.owner(id);
    if (existing) return existing;
    const pin = sessionDevice(this.user, id);
    return this.links.get(pin) ?? this.create(pin);
  }

  select(user: string | undefined, id: string | undefined, device: string | null) {
    if (user !== this.user) {
      if (this.user && user) return; // wait for previous persistence owner teardown
      if (this.user) this.resetSessions();
      this.user = user;
      this.cloud.selectExecution(user, null);
    }
    const previous = id ? this.owner(id) : undefined;
    if (id && previous && previous !== this.links.get(device) && !previous.canChangeExecution(id)) return;
    const dest = this.links.get(device) ?? this.create(device);
    if (previous && previous !== dest && id) {
      const session = previous.sessions.get(id)!;
      const ensured = previous.serverSessionEnsured.has(id);
      previous.removeSession(id);
      dest.sessions.set(id, session);
      if (ensured) dest.serverSessionEnsured.add(id);
      dest.reconcileContainerForSession(session);
      dest.scheduleNotify();
      dest.subscribeSession(id);
    }
    this.activate(dest);
    if (dest === this.current && !previous) return;
    if (dest !== this.current || (previous && previous !== dest)) {
      this.current = dest;
      this.setActiveSession(this.activeId);
      // A draft may visit several devices without ever creating a session.
      // Do not leave empty transports reconnecting after a move.
      for (const [key, link] of this.links) {
        if (key !== null && link !== dest && link.sessions.size === 0 &&
            !link.controlQueue.length && !link.offlineQueue.length) this.dispose(key, link);
      }
      this.publish();
    }
  }

  loadStored(row: StoredSession) {
    const link = this.forSession(row.id);
    link.loadStored(row);
    if (!link.canChangeExecution(row.id)) this.activate(link);
  }

  setActiveSession(id: string | undefined) {
    this.activeId = id;
    const focus = id ? this.forSession(id) : this.current;
    for (const link of this.links.values()) link.setActiveSession(link === focus ? id : undefined);
  }
  getActiveSessionId() { return this.activeId; }
  consumeDirtyPersistIds() {
    return [...this.links.values()].flatMap(link => link.consumeDirtyPersistIds());
  }
  start() {
    this.started = true;
    this.awake.add(this.current);
    for (const link of this.awake) {
      link.start();
      link.setLaneReady(this.lane);
      link.setGateReady(this.gate);
    }
  }
  stop() {
    this.started = false;
    for (const link of this.awake) {
      link.setGateReady(false);
      link.stop();
    }
  }
  bumpAuthEpoch() { for (const link of this.links.values()) link.bumpAuthEpoch(); }
  setLaneReady(ready: boolean) {
    this.lane = ready;
    for (const link of this.awake) link.setLaneReady(ready);
  }
  setGateReady(ready: boolean) {
    this.gate = ready;
    for (const link of this.awake) link.setGateReady(ready);
  }
  resetSessions() {
    this.activeId = undefined;
    this.user = undefined;
    this.current = this.cloud;
    for (const [key, link] of this.links) {
      link.resetSessions();
      if (key !== null) this.dispose(key, link);
    }
    this.gate = false;
    this.cloud.setGateReady(false);
    this.cloud.selectExecution(undefined, null);
    this.cloud.scheduleNotify({ immediate: true });
  }
}
