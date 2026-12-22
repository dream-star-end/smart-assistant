import { Client } from "pg";

/**
 * Shared control-plane PostgreSQL LISTEN hub (OCV5-1145 1.3).
 *
 * Consolidates per-cache dedicated LISTEN connections (pricing, modelCatalog, ...)
 * onto a single `pg.Client` per connectionString, with:
 *   - serialized connect (concurrent subscribers share 1 connection)
 *   - exponential backoff reconnect on unexpected disconnect / error
 *   - `onReconnect` full-refresh callback so caches never stay stale after missed NOTIFY
 *   - ref-counted graceful close (when the last subscriber unsubscribes, the client ends)
 */

export const PG_LISTEN_HUB_APPLICATION_NAME = "openclaude-commercial-listen";
export const DEFAULT_RECONNECT_BASE_MS = 500;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;

const SAFE_PG_CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

export interface PgListenClientLike {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<unknown>;
  on(
    event: "notification",
    listener: (msg: { channel: string; payload?: string | null }) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export interface PgListenHubOptions {
  connectionString: string;
  applicationName?: string;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  createClient?: (connectionString: string, applicationName: string) => PgListenClientLike;
  onDispose?: () => void;
}

export interface PgListenSubscriptionOptions {
  channel: string;
  onNotification: (payload: string | undefined) => void;
  onReconnect?: () => void;
  onError?: (err: unknown) => void;
}

export interface PgListenSubscriptionHandle {
  unsubscribe(): Promise<void>;
}

interface SubscriptionRecord {
  readonly id: number;
  readonly channel: string;
  readonly onNotification: (payload: string | undefined) => void;
  readonly onReconnect?: () => void;
  readonly onError?: (err: unknown) => void;
}

/**
 * Emergency fallback switch: set COMMERCIAL_PG_LISTEN_HUB_DISABLED=1 to revert
 * pricing/modelCatalog to dedicated per-cache LISTEN clients.
 */
export function isSharedPgListenHubDisabled(
  envValue: string | undefined = process.env.COMMERCIAL_PG_LISTEN_HUB_DISABLED,
): boolean {
  return envValue === "1";
}

function assertValidChannel(channel: string): void {
  if (!SAFE_PG_CHANNEL_RE.test(channel)) {
    throw new Error(`[pgListenHub] invalid LISTEN channel name: ${channel}`);
  }
}

export class PgListenHub {
  private readonly connectionString: string;
  private readonly applicationName: string;
  private readonly baseReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly createClientFn: (cs: string, appName: string) => PgListenClientLike;
  private readonly onDispose?: () => void;

  private client: PgListenClientLike | null = null;
  private listenedChannels = new Set<string>();
  private connectInFlight: Promise<PgListenClientLike> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private closing = false;
  private nextSubId = 1;

  private readonly byChannel = new Map<string, Set<SubscriptionRecord>>();
  private readonly allSubs = new Set<SubscriptionRecord>();

  constructor(opts: PgListenHubOptions) {
    this.connectionString = opts.connectionString;
    this.applicationName = opts.applicationName ?? PG_LISTEN_HUB_APPLICATION_NAME;
    this.baseReconnectMs = Math.max(10, opts.baseReconnectMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.maxReconnectMs = Math.max(this.baseReconnectMs, opts.maxReconnectMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.createClientFn =
      opts.createClient ??
      ((cs, appName) => new Client({ connectionString: cs, application_name: appName }));
    this.onDispose = opts.onDispose;
  }

  subscriberCount(): number {
    return this.allSubs.size;
  }

  activeChannels(): string[] {
    return [...this.byChannel.keys()].sort();
  }

  isConnected(): boolean {
    return this.client !== null;
  }

  private notifyAllErrors(err: unknown): void {
    const notified = new Set<(e: unknown) => void>();
    for (const sub of this.allSubs) {
      if (sub.onError && !notified.has(sub.onError)) {
        notified.add(sub.onError);
        try {
          sub.onError(err);
        } catch {
          /* isolate callback error */
        }
      }
    }
  }

  private notifyAllReconnect(): void {
    const notified = new Set<() => void>();
    for (const sub of this.allSubs) {
      if (sub.onReconnect && !notified.has(sub.onReconnect)) {
        notified.add(sub.onReconnect);
        try {
          sub.onReconnect();
        } catch (err) {
          this.notifyAllErrors(err);
        }
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async openClient(isReconnect: boolean): Promise<PgListenClientLike> {
    const c = this.createClientFn(this.connectionString, this.applicationName);
    let lostHandled = false;
    const handleLoss = (err?: Error) => {
      if (err) this.notifyAllErrors(err);
      if (lostHandled) return;
      lostHandled = true;
      if (this.client === c) {
        this.client = null;
        this.listenedChannels.clear();
      }
      if (!this.closing && this.allSubs.size > 0) {
        this.scheduleReconnect();
      }
    };

    c.on("notification", (msg) => {
      const subs = this.byChannel.get(msg.channel);
      if (!subs) return;
      const payload = msg.payload ?? undefined;
      for (const sub of [...subs]) {
        try {
          sub.onNotification(payload);
        } catch (err) {
          this.notifyAllErrors(err);
        }
      }
    });
    c.on("error", (err) => handleLoss(err));
    c.on("end", () => handleLoss());

    this.listenedChannels.clear();
    try {
      await c.connect();
      const listened = new Set<string>();
      while (!this.closing && this.allSubs.size > 0) {
        const missing = [...this.byChannel.keys()].filter((ch) => !listened.has(ch));
        if (missing.length === 0) break;
        for (const channel of missing) {
          if (!this.byChannel.has(channel)) continue;
          await c.query(`LISTEN ${channel}`);
          listened.add(channel);
        }
      }
      if (this.closing || this.allSubs.size === 0) {
        lostHandled = true;
        try {
          await c.end();
        } catch {
          /* ignore */
        }
        return c;
      }
      this.client = c;
      this.listenedChannels = listened;
      this.reconnectAttempt = 0;
    } catch (err) {
      lostHandled = true;
      try {
        await c.end();
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    }

    if (isReconnect) {
      this.notifyAllReconnect();
    }
    return c;
  }

  private async ensureConnected(): Promise<PgListenClientLike> {
    const c = this.client
      ? this.client
      : await (this.connectInFlight ??= this.openClient(false).finally(() => {
          this.connectInFlight = null;
        }));
    if (this.client === c) {
      for (const channel of [...this.byChannel.keys()]) {
        if (this.client !== c) break;
        if (!this.listenedChannels.has(channel)) {
          await c.query(`LISTEN ${channel}`);
          if (this.client === c && this.byChannel.has(channel)) {
            this.listenedChannels.add(channel);
          }
        }
      }
    }
    return c;
  }

  private scheduleReconnect(): void {
    if (this.closing || this.allSubs.size === 0 || this.reconnectTimer !== null) return;
    const delay = Math.min(
      this.maxReconnectMs,
      this.baseReconnectMs * 2 ** Math.min(this.reconnectAttempt, 16),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing || this.allSubs.size === 0 || this.client !== null) return;
      void this.attemptReconnect();
    }, delay);
    if (typeof this.reconnectTimer.unref === "function") {
      this.reconnectTimer.unref();
    }
  }

  private async attemptReconnect(): Promise<void> {
    if (this.closing || this.allSubs.size === 0 || this.client !== null) return;
    if (this.connectInFlight) return;
    try {
      this.connectInFlight = this.openClient(true).finally(() => {
        this.connectInFlight = null;
      });
      await this.connectInFlight;
    } catch (err) {
      this.notifyAllErrors(err);
      if (!this.closing && this.allSubs.size > 0) {
        this.scheduleReconnect();
      }
    }
  }

  async subscribeChannel(opts: PgListenSubscriptionOptions): Promise<PgListenSubscriptionHandle> {
    assertValidChannel(opts.channel);
    this.closing = false;
    const record: SubscriptionRecord = {
      id: this.nextSubId++,
      channel: opts.channel,
      onNotification: opts.onNotification,
      onReconnect: opts.onReconnect,
      onError: opts.onError,
    };

    let channelSet = this.byChannel.get(opts.channel);
    if (!channelSet) {
      channelSet = new Set();
      this.byChannel.set(opts.channel, channelSet);
    }
    channelSet.add(record);
    this.allSubs.add(record);

    try {
      const c = await this.ensureConnected();
      if (this.client === c && !this.listenedChannels.has(opts.channel)) {
        await c.query(`LISTEN ${opts.channel}`);
        if (this.client === c && this.byChannel.has(opts.channel)) {
          this.listenedChannels.add(opts.channel);
        }
      }
    } catch (err) {
      this.removeRecord(record);
      if (this.allSubs.size === 0) {
        await this.teardownClient();
      }
      throw err;
    }

    let unsubscribed = false;
    return {
      unsubscribe: async () => {
        if (unsubscribed) return;
        unsubscribed = true;
        const channelEmptied = this.removeRecord(record);
        if (this.allSubs.size === 0) {
          await this.close();
          return;
        }
        if (channelEmptied && this.client) {
          this.listenedChannels.delete(opts.channel);
          try {
            await this.client.query(`UNLISTEN ${opts.channel}`);
          } catch {
            /* ignore */
          }
        }
      },
    };
  }

  private removeRecord(record: SubscriptionRecord): boolean {
    this.allSubs.delete(record);
    const set = this.byChannel.get(record.channel);
    if (!set) return false;
    set.delete(record);
    if (set.size === 0) {
      this.byChannel.delete(record.channel);
      return true;
    }
    return false;
  }

  private async teardownClient(): Promise<void> {
    this.clearReconnectTimer();
    const pending = this.connectInFlight;
    const c = this.client;
    this.client = null;
    this.listenedChannels.clear();
    if (c) {
      try {
        await c.end();
      } catch {
        /* ignore */
      }
    }
    if (pending) {
      try {
        const opened = await pending;
        if (opened && opened !== c) {
          await opened.end();
        }
      } catch {
        /* ignore */
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.allSubs.clear();
    this.byChannel.clear();
    await this.teardownClient();
    this.onDispose?.();
  }
}

const sharedHubs = new Map<string, PgListenHub>();

export function getSharedPgListenHub(connectionString: string): PgListenHub {
  let hub = sharedHubs.get(connectionString);
  if (!hub) {
    hub = new PgListenHub({
      connectionString,
      onDispose: () => {
        if (sharedHubs.get(connectionString) === hub) {
          sharedHubs.delete(connectionString);
        }
      },
    });
    sharedHubs.set(connectionString, hub);
  }
  return hub;
}

export async function closeAllSharedPgListenHubs(): Promise<void> {
  const hubs = [...sharedHubs.values()];
  sharedHubs.clear();
  await Promise.all(hubs.map((h) => h.close()));
}
