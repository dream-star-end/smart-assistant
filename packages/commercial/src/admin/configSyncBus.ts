/**
 * Wave 2 — Unified Control-Plane Hot-Reload Bus (`ConfigSyncBus`).
 *
 * Replicates the production-proven `epoch + PG LISTEN/NOTIFY + rebuildGeneration`
 * pattern from `billing/modelCatalog.ts`, tailored for L1/L2 `system_settings`:
 *   - Dedicated `pg.Client` (`application_name: 'openclaude-config-sync'`) listening
 *     on `system_config_changed`.
 *   - Consistent snapshot loads inside `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`
 *     with graceful downgrade when migration `0367` (`config_sync_epoch`) is absent.
 *   - Single-flight coalescing (`inFlight` + `pendingReload`) for background triggers
 *     plus `rebuildGeneration` guard so slower older loads can never clobber newer ones.
 *   - Exponential-backoff reconnect (`1s -> 2s -> ... -> 30s`) with forced catch-up
 *     full reload on reconnection.
 *   - Low-frequency (30s) single-row PK epoch poll fallback (`SELECT epoch::text FROM
 *     config_sync_epoch WHERE id = 1`).
 *   - Fail-closed retention of the last verified snapshot on PG errors (never clears
 *     active overrides or silently reverts to defaults); malformed single rows are
 *     skipped individually without breaking healthy keys.
 *   - Emergency L0 kill switch: `OC_CONFIG_SYNC_BUS_DISABLED=1` turns `start()` into
 *     a safe no-op without opening PG connections or poll timers.
 *   - Wave 3 extension point: `onEpochAdvanced` fires asynchronously only when the
 *     committed snapshot epoch strictly advances.
 *
 * Architecture boundary: L3 `config-sync` (`scope: ["master", "egress"]`);
 * imports strictly limited to `platform-pg`, `platform-config`, `pg`, and stdlib.
 */

import { Client, type QueryResult, type QueryResultRow } from "pg";
import { loadConfig } from "../config.js";
import { configRegistry } from "../configRegistry/index.js";
import { getPool } from "../db/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

export const CONFIG_SYNC_NOTIFY_CHANNEL = "system_config_changed";
export const CONFIG_SYNC_APPLICATION_NAME = "openclaude-config-sync";
export const CONFIG_SYNC_DISABLED_ENV = "OC_CONFIG_SYNC_BUS_DISABLED";

export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;

const SELECT_EPOCH_SQL = "SELECT epoch::text AS epoch FROM config_sync_epoch WHERE id = 1";
const SELECT_SETTINGS_SQL =
  "SELECT key, value, updated_at, updated_by::text AS updated_by FROM system_settings";

// ─────────────────────────────────────────────────────────────────────────────
// Types & Structural Interfaces
// ─────────────────────────────────────────────────────────────────────────────

export interface ConfigSyncOverrideEntry {
  readonly value: unknown;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

/**
 * Minimal structural interface compatible with `ConfigRegistry` (`platform-config`),
 * avoiding hard compile-time coupling across parallel slices.
 */
export interface ConfigSyncTarget {
  applyDbSnapshot(
    overrides: ReadonlyMap<string, ConfigSyncOverrideEntry>,
    epoch: bigint,
  ): void;
}

export interface ConfigSyncSnapshot {
  readonly epoch: bigint;
  readonly overrides: ReadonlyMap<string, ConfigSyncOverrideEntry>;
  readonly loadedAt: Date;
}

export interface ConfigSyncEpochAdvancedEvent {
  readonly epoch: bigint;
  readonly changedKeys: string[];
}

export type ConfigSyncEpochListener = (
  ev: ConfigSyncEpochAdvancedEvent,
) => void | Promise<void>;

export interface ConfigSyncBusStatus {
  readonly running: boolean;
  readonly connected: boolean;
  readonly epoch: bigint;
  readonly lastReloadAt: Date | null;
  readonly reloadCount: number;
  readonly reloadFailureCount: number;
  readonly disabled: boolean;
}

export interface ConfigSyncPoolClient {
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<Row>>;
  release(err?: Error | boolean): void;
}

export interface ConfigSyncPool {
  connect(): Promise<ConfigSyncPoolClient>;
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<Row>>;
}

export interface ConfigSyncNotificationMessage {
  readonly channel: string;
  readonly payload?: string;
}

export interface ConfigSyncListenClient {
  connect(): Promise<void>;
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<Row>>;
  end(): Promise<void>;
  on(
    event: "notification",
    listener: (msg: ConfigSyncNotificationMessage) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export interface ConfigSyncBusOptions {
  /** Target receiving applied DB snapshots (e.g. `ConfigRegistry`). */
  target?: ConfigSyncTarget;
  /** PG pool for snapshot reads and epoch polling. Defaults to `getPool()`. */
  pool?: ConfigSyncPool;
  /** Connection string for the dedicated LISTEN client. Defaults to `loadConfig().DATABASE_URL`. */
  connectionString?: string;
  /** Optional factory for the dedicated LISTEN `pg.Client` (useful for unit tests). */
  createListenClient?: (opts: {
    connectionString: string;
    application_name: string;
  }) => ConfigSyncListenClient;
  /** Low-frequency PK epoch poll interval in ms (default: 30_000; 0 disables timer). */
  pollIntervalMs?: number;
  /** Initial reconnect backoff delay in ms (default: 1_000). */
  reconnectBaseMs?: number;
  /** Maximum reconnect backoff delay in ms (default: 30_000). */
  reconnectMaxMs?: number;
  /** Optional env map override for `OC_CONFIG_SYNC_BUS_DISABLED` (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional row-level validator; throwing or returning `false` skips only that row. */
  validateRow?: (key: string, value: unknown) => boolean;
  /** Error logger callback. */
  onError?: (err: unknown, context?: string) => void;
  /** Warning logger callback. */
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
}

export interface ParsedNotifyPayload {
  readonly epoch: bigint | null;
  readonly key: string | null;
}

export interface ReloadOptions {
  /**
   * Bypass single-flight waiting and launch a fresh load immediately with a higher
   * `rebuildGeneration`. Used by `syncNow()` and reconnect catch-up reloads.
   */
  force?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

interface EpochRow extends QueryResultRow {
  epoch: string | number | bigint | null;
}

interface SettingRow extends QueryResultRow {
  key: unknown;
  value: unknown;
  updated_at: unknown;
  updated_by: unknown;
}

function isUndefinedTableError(err: unknown, tableName?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const pgErr = err as { code?: unknown; message?: unknown };
  if (pgErr.code === "42P01") {
    if (!tableName) return true;
    const msg = typeof pgErr.message === "string" ? pgErr.message : "";
    return msg === "" || msg.toLowerCase().includes(tableName.toLowerCase());
  }
  if (typeof pgErr.message === "string") {
    const pattern = tableName
      ? new RegExp(`relation\\s+["']?(?:[a-z0-9_]+\\.)?${tableName}["']?\\s+does\\s+not\\s+exist`, "i")
      : /relation\s+.+\s+does\s+not\s+exist/i;
    return pattern.test(pgErr.message);
  }
  return false;
}

function parseEpochValue(raw: unknown): bigint {
  if (raw === null || raw === undefined) return 0n;
  if (typeof raw === "bigint") {
    if (raw < 0n) throw new RangeError(`negative config_sync_epoch: ${raw}`);
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new RangeError(`invalid numeric config_sync_epoch: ${String(raw)}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  throw new TypeError(`invalid config_sync_epoch value: ${String(raw)}`);
}

/**
 * Parse a `NOTIFY system_config_changed` payload.
 * Accepts JSON `{"epoch":"42","key":"..."}` or bare non-negative integer `"42"`.
 * Unparseable/empty payloads return `{ epoch: null, key: null }` so callers fall back
 * to a full reload safely.
 */
export function parseNotifyPayload(payload: string | undefined): ParsedNotifyPayload {
  if (!payload) return { epoch: null, key: null };
  const trimmed = payload.trim();
  if (!trimmed) return { epoch: null, key: null };
  if (/^\d+$/.test(trimmed)) {
    return { epoch: BigInt(trimmed), key: null };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      let epoch: bigint | null = null;
      if (typeof obj.epoch === "string" && /^\d+$/.test(obj.epoch.trim())) {
        epoch = BigInt(obj.epoch.trim());
      } else if (
        typeof obj.epoch === "number" &&
        Number.isSafeInteger(obj.epoch) &&
        obj.epoch >= 0
      ) {
        epoch = BigInt(obj.epoch);
      }
      const key =
        typeof obj.key === "string" && obj.key.trim().length > 0 ? obj.key.trim() : null;
      return { epoch, key };
    }
  } catch {
    // Malformed JSON -> fall through to full reload
  }
  return { epoch: null, key: null };
}

function canonicalValueFingerprint(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `bigint:${value.toString()}`;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalValueFingerprint(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalValueFingerprint(v)}`)
      .join(",")}}`;
  }
  return String(value);
}

function normalizeUpdatedAt(raw: unknown, fallbackIso: string): string {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? fallbackIso : raw.toISOString();
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw;
  }
  return fallbackIso;
}

function normalizeUpdatedBy(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

function buildOverridesMap(
  rows: readonly SettingRow[],
  loadedAt: Date,
  validateRow?: (key: string, value: unknown) => boolean,
  onWarn?: (message: string, details?: Record<string, unknown>) => void,
): Map<string, ConfigSyncOverrideEntry> {
  const fallbackIso = loadedAt.toISOString();
  const overrides = new Map<string, ConfigSyncOverrideEntry>();

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      onWarn?.("config_setting_invalid_row", { reason: "row_not_object" });
      continue;
    }
    if (typeof row.key !== "string" || row.key.trim().length === 0) {
      onWarn?.("config_setting_invalid_row", { reason: "invalid_key" });
      continue;
    }
    const key = row.key;
    if (row.value === undefined) {
      onWarn?.("config_setting_invalid_row", { key, reason: "undefined_value" });
      continue;
    }
    if (validateRow) {
      let ok = false;
      try {
        ok = validateRow(key, row.value);
      } catch (err) {
        onWarn?.("config_setting_invalid_row", {
          key,
          reason: "validator_threw",
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (!ok) {
        onWarn?.("config_setting_invalid_row", { key, reason: "validator_rejected" });
        continue;
      }
    }
    overrides.set(key, {
      value: row.value,
      updatedAt: normalizeUpdatedAt(row.updated_at, fallbackIso),
      updatedBy: normalizeUpdatedBy(row.updated_by),
    });
  }

  return overrides;
}

function computeChangedKeys(
  prev: ReadonlyMap<string, ConfigSyncOverrideEntry> | null,
  next: ReadonlyMap<string, ConfigSyncOverrideEntry>,
): string[] {
  const changed = new Set<string>();
  const prevMap = prev ?? new Map<string, ConfigSyncOverrideEntry>();

  for (const [key, nextEntry] of next) {
    const prevEntry = prevMap.get(key);
    if (!prevEntry) {
      changed.add(key);
      continue;
    }
    if (
      canonicalValueFingerprint(prevEntry.value) !==
        canonicalValueFingerprint(nextEntry.value) ||
      prevEntry.updatedAt !== nextEntry.updatedAt
    ) {
      changed.add(key);
    }
  }

  for (const key of prevMap.keys()) {
    if (!next.has(key)) {
      changed.add(key);
    }
  }

  return [...changed].sort();
}

async function safeRollback(client: ConfigSyncPoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Original error takes precedence
  }
}

/**
 * Load a consistent `(epoch, system_settings)` snapshot inside a single
 * `REPEATABLE READ READ ONLY` transaction.
 *
 * Downgrade-compatible: if migration `0367` (`config_sync_epoch`) has not been
 * applied yet (`42P01`), rolls back the aborted transaction and reads
 * `system_settings` alone with `epoch = 0n`.
 */
export async function loadConfigSnapshot(
  pool: ConfigSyncPool = getPool() as unknown as ConfigSyncPool,
  opts: {
    validateRow?: (key: string, value: unknown) => boolean;
    onWarn?: (message: string, details?: Record<string, unknown>) => void;
  } = {},
): Promise<ConfigSyncSnapshot> {
  const client = await pool.connect();
  try {
    let epoch = 0n;
    let settingsRows: SettingRow[];

    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const epochRes = await client.query<EpochRow>(SELECT_EPOCH_SQL);
      epoch =
        epochRes.rows.length > 0 ? parseEpochValue(epochRes.rows[0]?.epoch ?? null) : 0n;
      const settingsRes = await client.query<SettingRow>(SELECT_SETTINGS_SQL);
      settingsRows = settingsRes.rows;
      await client.query("COMMIT");
    } catch (err) {
      await safeRollback(client);
      if (!isUndefinedTableError(err, "config_sync_epoch")) {
        throw err;
      }
      opts.onWarn?.("config_sync_epoch table missing; downgrading to epoch=0 read", {
        code: (err as { code?: unknown })?.code,
      });
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const settingsRes = await client.query<SettingRow>(SELECT_SETTINGS_SQL);
        settingsRows = settingsRes.rows;
        await client.query("COMMIT");
      } catch (fallbackErr) {
        await safeRollback(client);
        throw fallbackErr;
      }
    }

    const loadedAt = new Date();
    const overrides = buildOverridesMap(
      settingsRows,
      loadedAt,
      opts.validateRow,
      opts.onWarn,
    );
    return { epoch, overrides, loadedAt };
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ConfigSyncBus
// ─────────────────────────────────────────────────────────────────────────────

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class ConfigSyncBus {
  private readonly target?: ConfigSyncTarget;
  private readonly poolOverride?: ConfigSyncPool;
  private readonly connectionStringOverride?: string;
  private readonly createListenClientFn?: ConfigSyncBusOptions["createListenClient"];
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly envOverride?: Readonly<Record<string, string | undefined>>;
  private readonly validateRow?: (key: string, value: unknown) => boolean;
  private readonly onError: (err: unknown, context?: string) => void;
  private readonly onWarn: (message: string, details?: Record<string, unknown>) => void;

  private running = false;
  private connected = false;
  private epoch = 0n;
  private snapshot: ConfigSyncSnapshot | null = null;
  private lastReloadAt: Date | null = null;
  private reloadCount = 0;
  private reloadFailureCount = 0;

  private listenClient: ConfigSyncListenClient | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  private inFlight: Promise<ConfigSyncSnapshot | null> | null = null;
  private pendingReload = false;
  private pendingDeferred: Deferred<ConfigSyncSnapshot | null> | null = null;
  private rebuildGeneration = 0;

  private readonly epochListeners = new Set<ConfigSyncEpochListener>();

  constructor(options: ConfigSyncBusOptions = {}) {
    this.target = options.target;
    this.poolOverride = options.pool;
    this.connectionStringOverride = options.connectionString;
    this.createListenClientFn = options.createListenClient;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.envOverride = options.env;
    this.validateRow = options.validateRow;
    this.onError =
      options.onError ??
      ((err, ctx) => {
        // eslint-disable-next-line no-console
        console.error(`[commercial/configSyncBus]${ctx ? ` (${ctx})` : ""}`, err);
      });
    this.onWarn =
      options.onWarn ??
      ((msg, details) => {
        // eslint-disable-next-line no-console
        console.warn("[commercial/configSyncBus]", msg, details ?? "");
      });
  }

  /** Whether the emergency L0 kill switch (`OC_CONFIG_SYNC_BUS_DISABLED=1`) is active. */
  isDisabled(): boolean {
    if (this.envOverride) {
      return this.envOverride[CONFIG_SYNC_DISABLED_ENV] === "1";
    }
    const raw = configRegistry.get<boolean | string | undefined>(CONFIG_SYNC_DISABLED_ENV);
    return raw === true || raw === "1";
  }

  /** Current status snapshot for health checks & diagnostics. */
  getStatus(): ConfigSyncBusStatus {
    return {
      running: this.running,
      connected: this.connected,
      epoch: this.epoch,
      lastReloadAt: this.lastReloadAt,
      reloadCount: this.reloadCount,
      reloadFailureCount: this.reloadFailureCount,
      disabled: this.isDisabled(),
    };
  }

  /** Latest verified snapshot (null until first successful reload). */
  getSnapshot(): ConfigSyncSnapshot | null {
    return this.snapshot;
  }

  /** Current local epoch (`0n` before any epoch bump). */
  getEpoch(): bigint {
    return this.epoch;
  }

  /**
   * Wave 3 extension point: subscribe to strict epoch advances.
   * Callbacks run asynchronously via microtask so they never block snapshot commits.
   * Returns an unsubscribe function.
   */
  onEpochAdvanced(cb: ConfigSyncEpochListener): () => void {
    this.epochListeners.add(cb);
    return () => {
      this.epochListeners.delete(cb);
    };
  }

  /**
   * Start dedicated `LISTEN system_config_changed`, run initial full snapshot load,
   * and arm the low-frequency epoch poll timer.
   * Safe no-op (with warning) when `OC_CONFIG_SYNC_BUS_DISABLED=1`.
   */
  async start(): Promise<void> {
    if (this.isDisabled()) {
      this.onWarn(
        `ConfigSyncBus disabled via ${CONFIG_SYNC_DISABLED_ENV}=1; skipping LISTEN and polling`,
      );
      return;
    }
    if (this.running) return;
    this.running = true;

    try {
      await this.connectListener(false);
    } catch (err) {
      this.onError(err, "start_listen");
      if (this.running) {
        this.scheduleReconnect();
      }
    }

    if (!this.running) return;

    try {
      await this.reload();
    } catch {
      // Fail-closed: error already logged and counted in reloadFailureCount;
      // reconnect/poll timers will converge once PG recovers.
    }

    if (!this.running) return;
    this.startPollTimer();
  }

  /** Stop LISTEN client, cancel reconnect & poll timers cleanly. */
  async stop(): Promise<void> {
    this.running = false;
    this.pendingReload = false;
    if (this.pendingDeferred) {
      this.pendingDeferred.resolve(this.snapshot);
      this.pendingDeferred = null;
    }

    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;

    const client = this.listenClient;
    this.listenClient = null;
    this.connected = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore cleanup errors on shutdown
      }
    }
  }

  /**
   * Reload snapshot from PG.
   *
   * - Default (`force: false`): single-flight coalesced (`inFlight` + `pendingReload`)
   *   so bursts of concurrent calls/NOTIFYs collapse into at most 1 active + 1 trailing
   *   load.
   * - `force: true` (used by `syncNow()` and reconnect catch-up): launches an immediate
   *   load with an incremented `rebuildGeneration` so slower in-flight loads cannot
   *   overwrite fresher state.
   */
  async reload(options: ReloadOptions = {}): Promise<ConfigSyncSnapshot | null> {
    if (this.isDisabled()) {
      return this.snapshot;
    }
    if (options.force) {
      return await this.executeLoad();
    }

    if (this.inFlight) {
      this.pendingReload = true;
      if (!this.pendingDeferred) {
        this.pendingDeferred = createDeferred<ConfigSyncSnapshot | null>();
      }
      return await this.pendingDeferred.promise;
    }

    const activePromise = this.executeLoad();
    this.inFlight = activePromise;

    try {
      return await activePromise;
    } finally {
      if (this.inFlight === activePromise) {
        this.inFlight = null;
      }
      if (this.pendingReload && !this.isDisabled()) {
        this.pendingReload = false;
        const deferred = this.pendingDeferred;
        this.pendingDeferred = null;
        this.launchTrailingReload(deferred);
      } else if (this.pendingDeferred) {
        const deferred = this.pendingDeferred;
        this.pendingDeferred = null;
        deferred.resolve(this.snapshot);
      }
    }
  }

  /**
   * Immediate forced sync for post-write read-your-writes consistency
   * (called by `systemSettings.ts` right after transaction commit).
   */
  async syncNow(): Promise<ConfigSyncSnapshot | null> {
    return await this.reload({ force: true });
  }

  /**
   * Perform one single-row PK epoch check (`SELECT epoch::text FROM config_sync_epoch WHERE id = 1`).
   * Triggers a full `reload()` only when `dbEpoch > localEpoch` (or no snapshot is loaded yet).
   * Returns `true` if a full reload was triggered, `false` otherwise.
   */
  async pollEpochOnce(): Promise<boolean> {
    if (this.isDisabled() || this.pollInFlight) return false;
    this.pollInFlight = true;
    try {
      const pool = this.getPoolInstance();
      let dbEpoch = 0n;
      try {
        const res = await pool.query<EpochRow>(SELECT_EPOCH_SQL);
        dbEpoch = res.rows.length > 0 ? parseEpochValue(res.rows[0]?.epoch ?? null) : 0n;
      } catch (err) {
        if (isUndefinedTableError(err, "config_sync_epoch")) {
          return false;
        }
        this.onError(err, "poll_epoch");
        return false;
      }

      if (this.snapshot === null || dbEpoch > this.epoch) {
        try {
          await this.reload();
        } catch {
          // Fail-closed: already logged and counted in reloadFailureCount
        }
        return true;
      }
      return false;
    } finally {
      this.pollInFlight = false;
    }
  }

  // ── Internal mechanics ────────────────────────────────────────────────

  private getPoolInstance(): ConfigSyncPool {
    return this.poolOverride ?? (getPool() as unknown as ConfigSyncPool);
  }

  private getConnectionString(): string {
    return this.connectionStringOverride ?? loadConfig().DATABASE_URL;
  }

  private scheduleReload(): void {
    if (this.isDisabled()) return;
    void this.reload().catch(() => {
      // Fail-closed: error already logged and counted in reloadFailureCount
    });
  }

  private launchTrailingReload(deferred: Deferred<ConfigSyncSnapshot | null> | null): void {
    const trailing = this.executeLoad();
    this.inFlight = trailing;

    trailing.then(
      (snap) => {
        deferred?.resolve(snap);
      },
      (err) => {
        if (deferred) {
          deferred.reject(err);
        }
      },
    );

    void trailing
      .catch(() => {
        // Error already logged in executeLoad and forwarded to deferred if present
      })
      .finally(() => {
        if (this.inFlight === trailing) {
          this.inFlight = null;
        }
        if (this.pendingReload && !this.isDisabled()) {
          this.pendingReload = false;
          const nextDeferred = this.pendingDeferred;
          this.pendingDeferred = null;
          this.launchTrailingReload(nextDeferred);
        }
      });
  }

  private async executeLoad(): Promise<ConfigSyncSnapshot | null> {
    const generation = ++this.rebuildGeneration;
    try {
      const next = await loadConfigSnapshot(this.getPoolInstance(), {
        validateRow: this.validateRow,
        onWarn: this.onWarn,
      });

      if (generation !== this.rebuildGeneration) {
        // Superseded by a newer reload; discard stale result to prevent out-of-order clobber.
        return this.snapshot;
      }

      const prevSnapshot = this.snapshot;
      const prevEpoch = this.epoch;

      // Apply to target before committing local state; if target throws, preserve old snapshot.
      this.target?.applyDbSnapshot(next.overrides, next.epoch);

      this.snapshot = next;
      this.epoch = next.epoch;
      this.lastReloadAt = next.loadedAt;
      this.reloadCount += 1;

      if (next.epoch > prevEpoch && this.epochListeners.size > 0) {
        const changedKeys = computeChangedKeys(
          prevSnapshot ? prevSnapshot.overrides : null,
          next.overrides,
        );
        this.emitEpochAdvanced({ epoch: next.epoch, changedKeys });
      }

      return next;
    } catch (err) {
      // Fail-closed: NEVER clear this.snapshot or revert to defaults on PG error.
      this.reloadFailureCount += 1;
      this.onError(err, "reload");
      throw err;
    }
  }

  private emitEpochAdvanced(ev: ConfigSyncEpochAdvancedEvent): void {
    const listeners = [...this.epochListeners];
    queueMicrotask(() => {
      for (const listener of listeners) {
        try {
          const maybePromise = listener(ev);
          if (
            maybePromise &&
            typeof (maybePromise as Promise<void>).catch === "function"
          ) {
            (maybePromise as Promise<void>).catch((err) => {
              this.onError(err, "onEpochAdvanced");
            });
          }
        } catch (err) {
          this.onError(err, "onEpochAdvanced");
        }
      }
    });
  }

  private handleNotification(msg: ConfigSyncNotificationMessage): void {
    if (!this.running || this.isDisabled()) return;
    if (msg.channel !== CONFIG_SYNC_NOTIFY_CHANNEL) return;

    const { epoch: payloadEpoch } = parseNotifyPayload(msg.payload);
    if (
      this.snapshot !== null &&
      payloadEpoch !== null &&
      payloadEpoch <= this.epoch
    ) {
      return;
    }
    this.scheduleReload();
  }

  private async connectListener(isReconnect: boolean): Promise<void> {
    const opts = {
      connectionString: this.getConnectionString(),
      application_name: CONFIG_SYNC_APPLICATION_NAME,
    };
    const client: ConfigSyncListenClient = this.createListenClientFn
      ? this.createListenClientFn(opts)
      : (new Client(opts) as unknown as ConfigSyncListenClient);

    let disconnectHandled = false;
    const onDisconnect = (reason: string, err?: unknown) => {
      if (disconnectHandled) return;
      disconnectHandled = true;
      if (this.listenClient === client) {
        this.listenClient = null;
        this.connected = false;
      }
      if (err) {
        this.onError(err, reason);
      }
      void client.end().catch(() => {});
      if (this.running && !this.isDisabled()) {
        this.scheduleReconnect();
      }
    };

    client.on("notification", (msg) => this.handleNotification(msg));
    client.on("error", (err) => onDisconnect("listen_error", err));
    client.on("end", () => onDisconnect("listen_end"));

    try {
      await client.connect();
      await client.query(`LISTEN ${CONFIG_SYNC_NOTIFY_CHANNEL}`);
    } catch (err) {
      disconnectHandled = true;
      try {
        await client.end();
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }

    if (!this.running || this.isDisabled()) {
      disconnectHandled = true;
      try {
        await client.end();
      } catch {
        // Ignore cleanup error
      }
      return;
    }

    this.listenClient = client;
    this.connected = true;
    this.reconnectAttempt = 0;

    if (isReconnect) {
      try {
        await this.reload({ force: true });
      } catch {
        // Fail-closed: error logged and counted; poll timer remains active
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.isDisabled() || this.reconnectTimer !== null) return;

    const exponent = Math.min(this.reconnectAttempt, 16);
    const delayMs = Math.min(
      this.reconnectBaseMs * Math.pow(2, exponent),
      this.reconnectMaxMs,
    );
    this.reconnectAttempt += 1;

    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || this.isDisabled()) return;
      void this.connectListener(true).catch((err) => {
        this.onError(err, "reconnect");
        if (this.running && !this.isDisabled()) {
          this.scheduleReconnect();
        }
      });
    }, delayMs);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private startPollTimer(): void {
    if (this.pollTimer !== null || this.pollIntervalMs <= 0) return;
    const timer = setInterval(() => {
      if (!this.running || this.isDisabled()) return;
      void this.pollEpochOnce();
    }, this.pollIntervalMs);
    timer.unref?.();
    this.pollTimer = timer;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Module-level Singleton
// ─────────────────────────────────────────────────────────────────────────────

let singletonBus: ConfigSyncBus | null = null;

/** Retrieve the process-wide `ConfigSyncBus` singleton (or `null` if not initialized). */
export function getConfigSyncBus(): ConfigSyncBus | null {
  return singletonBus;
}

/** Register (or clear with `null`) the process-wide `ConfigSyncBus` singleton. */
export function setConfigSyncBus(bus: ConfigSyncBus | null): void {
  singletonBus = bus;
}
