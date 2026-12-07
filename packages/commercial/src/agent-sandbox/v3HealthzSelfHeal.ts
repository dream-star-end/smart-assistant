/**
 * OCV5-1050 P1-3 — Running-container `/healthz` continuous-unready self-heal state machine.
 *
 * Prevents a Docker-`running` but main-thread-frozen container from looping forever on
 * `ContainerUnreadyError(5, "starting")`. Distinguishes:
 *   1. Cold-start grace (`coldStartGraceMs`, default 90s): newly provisioned or never-ready
 *      containers are never prematurely torn down during boot.
 *   2. Running freeze (`unreadyDurationMs`, default 75s + `minConsecutiveFailures`, default 3):
 *      sustained consecutive readiness failures past grace trip controlled teardown + rebuild.
 *   3. Transient blips / isolated failures: healthy probe or stale inter-failure gap
 *      (`resetGapMs`) resets the failure streak so normal jitter never causes false kills.
 *   4. Concurrency & thrashing protection: per-container in-flight guard + per-user cooldown
 *      (`cooldownMs`, default 120s) prevent duplicate teardown or rapid destroy/recreate storms.
 *
 * Pure in-memory state (bounded maps, injected clock). Zero I/O, zero `process.env`.
 */

export const DEFAULT_HEALTHZ_SELF_HEAL_COLD_START_GRACE_MS = 90_000;
export const DEFAULT_HEALTHZ_SELF_HEAL_UNREADY_DURATION_MS = 75_000;
export const DEFAULT_HEALTHZ_SELF_HEAL_MIN_FAILURES = 3;
export const DEFAULT_HEALTHZ_SELF_HEAL_COOLDOWN_MS = 120_000;
export const DEFAULT_HEALTHZ_SELF_HEAL_RESET_GAP_MS = 150_000;

const MAX_TRACKED_CONTAINERS = 4_096;
const MAX_TRACKED_COOLDOWNS = 4_096;

export interface V3HealthzSelfHealConfig {
  /** Whether continuous-unready self-heal is enabled (default true). */
  enabled?: boolean;
  /** Minimum uptime before a never-ready container may be self-healed (default 90s). */
  coldStartGraceMs?: number;
  /** Minimum continuous unready window before triggering self-heal (default 75s). */
  unreadyDurationMs?: number;
  /** Minimum consecutive failed readiness rounds before triggering self-heal (default 3). */
  minConsecutiveFailures?: number;
  /** Per-uid minimum interval between consecutive self-heal rebuilds (default 120s). */
  cooldownMs?: number;
  /** Max inter-failure gap before resetting a stale failure streak (default max(150s, 2*unreadyDurationMs)). */
  resetGapMs?: number;
}

export interface V3HealthzSelfHealEvent {
  readonly uid: number;
  readonly containerId: number;
  readonly dockerContainerId: string;
  readonly hostId: string | null;
  readonly consecutiveFailures: number;
  readonly unreadyElapsedMs: number;
  readonly sinceStartedMs: number;
  readonly everReady: boolean;
}

export interface RecordUnreadyInput {
  readonly containerId: number;
  readonly dockerContainerId: string;
  readonly probeStartedAtMs: number;
  readonly nowMs: number;
}

export type RecordUnreadyDecision =
  | {
      readonly action: "retry";
      readonly reason: "disabled" | "cold_start_grace" | "below_threshold";
      readonly consecutiveFailures: number;
      readonly unreadyElapsedMs: number;
      readonly sinceStartedMs: number;
      readonly coldStartRemainingMs: number;
      readonly everReady: boolean;
    }
  | {
      readonly action: "self_heal";
      readonly consecutiveFailures: number;
      readonly unreadyElapsedMs: number;
      readonly sinceStartedMs: number;
      readonly everReady: boolean;
    };

export type BeginSelfHealResult =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: "in_flight" }
  | { readonly ok: false; readonly reason: "cooldown"; readonly cooldownRemainingMs: number };

interface TrackedContainerHealth {
  dockerContainerId: string;
  startedAtMs: number;
  everReady: boolean;
  lastHealthyAtMs: number | null;
  firstUnreadyAtMs: number | null;
  lastUnreadyAtMs: number | null;
  consecutiveFailures: number;
}

function clampNonNegInt(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.floor(raw));
}

function clampPosInt(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.floor(raw));
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class V3HealthzSelfHealTracker {
  readonly enabled: boolean;
  readonly coldStartGraceMs: number;
  readonly unreadyDurationMs: number;
  readonly minConsecutiveFailures: number;
  readonly cooldownMs: number;
  readonly resetGapMs: number;

  private readonly byContainer = new Map<number, TrackedContainerHealth>();
  private readonly inFlightContainerIds = new Set<number>();
  private readonly inFlightUids = new Set<number>();
  private readonly lastSelfHealAtByUid = new Map<number, number>();

  constructor(config: V3HealthzSelfHealConfig = {}) {
    this.enabled = config.enabled !== false;
    this.coldStartGraceMs = clampNonNegInt(
      config.coldStartGraceMs,
      DEFAULT_HEALTHZ_SELF_HEAL_COLD_START_GRACE_MS,
    );
    this.unreadyDurationMs = clampNonNegInt(
      config.unreadyDurationMs,
      DEFAULT_HEALTHZ_SELF_HEAL_UNREADY_DURATION_MS,
    );
    this.minConsecutiveFailures = clampPosInt(
      config.minConsecutiveFailures,
      DEFAULT_HEALTHZ_SELF_HEAL_MIN_FAILURES,
    );
    this.cooldownMs = clampNonNegInt(
      config.cooldownMs,
      DEFAULT_HEALTHZ_SELF_HEAL_COOLDOWN_MS,
    );
    const defaultResetGap = Math.max(
      DEFAULT_HEALTHZ_SELF_HEAL_RESET_GAP_MS,
      this.unreadyDurationMs * 2,
    );
    this.resetGapMs = clampNonNegInt(config.resetGapMs, defaultResetGap);
  }

  recordProvisioned(containerId: number, dockerContainerId: string, nowMs: number): void {
    setBounded(
      this.byContainer,
      containerId,
      {
        dockerContainerId,
        startedAtMs: nowMs,
        everReady: false,
        lastHealthyAtMs: null,
        firstUnreadyAtMs: null,
        lastUnreadyAtMs: null,
        consecutiveFailures: 0,
      },
      MAX_TRACKED_CONTAINERS,
    );
  }

  recordHealthy(containerId: number, dockerContainerId: string, nowMs: number): void {
    const existing = this.byContainer.get(containerId);
    const startedAtMs =
      existing && existing.dockerContainerId === dockerContainerId ? existing.startedAtMs : nowMs;
    setBounded(
      this.byContainer,
      containerId,
      {
        dockerContainerId,
        startedAtMs,
        everReady: true,
        lastHealthyAtMs: nowMs,
        firstUnreadyAtMs: null,
        lastUnreadyAtMs: null,
        consecutiveFailures: 0,
      },
      MAX_TRACKED_CONTAINERS,
    );
  }

  recordUnready(input: RecordUnreadyInput): RecordUnreadyDecision {
    const nowMs = input.nowMs;
    const probeStartMs = Math.min(input.probeStartedAtMs, nowMs);
    const existing = this.byContainer.get(input.containerId);
    let rec: TrackedContainerHealth;
    if (!existing || existing.dockerContainerId !== input.dockerContainerId) {
      rec = {
        dockerContainerId: input.dockerContainerId,
        startedAtMs: probeStartMs,
        everReady: false,
        lastHealthyAtMs: null,
        firstUnreadyAtMs: probeStartMs,
        lastUnreadyAtMs: nowMs,
        consecutiveFailures: 1,
      };
    } else {
      const gapSinceLastFailure =
        existing.lastUnreadyAtMs !== null ? probeStartMs - existing.lastUnreadyAtMs : null;
      const staleGap = gapSinceLastFailure !== null && gapSinceLastFailure > this.resetGapMs;
      if (existing.firstUnreadyAtMs === null || staleGap) {
        rec = {
          ...existing,
          firstUnreadyAtMs: probeStartMs,
          lastUnreadyAtMs: nowMs,
          consecutiveFailures: 1,
        };
      } else {
        rec = {
          ...existing,
          lastUnreadyAtMs: nowMs,
          consecutiveFailures: existing.consecutiveFailures + 1,
        };
      }
    }
    setBounded(this.byContainer, input.containerId, rec, MAX_TRACKED_CONTAINERS);

    const sinceStartedMs = Math.max(0, nowMs - rec.startedAtMs);
    const unreadyElapsedMs = Math.max(0, nowMs - (rec.firstUnreadyAtMs ?? probeStartMs));
    const coldStartRemainingMs = rec.everReady
      ? 0
      : Math.max(0, this.coldStartGraceMs - sinceStartedMs);

    if (!this.enabled) {
      return {
        action: "retry",
        reason: "disabled",
        consecutiveFailures: rec.consecutiveFailures,
        unreadyElapsedMs,
        sinceStartedMs,
        coldStartRemainingMs,
        everReady: rec.everReady,
      };
    }

    if (!rec.everReady && coldStartRemainingMs > 0) {
      return {
        action: "retry",
        reason: "cold_start_grace",
        consecutiveFailures: rec.consecutiveFailures,
        unreadyElapsedMs,
        sinceStartedMs,
        coldStartRemainingMs,
        everReady: false,
      };
    }

    if (
      rec.consecutiveFailures >= this.minConsecutiveFailures &&
      unreadyElapsedMs >= this.unreadyDurationMs
    ) {
      return {
        action: "self_heal",
        consecutiveFailures: rec.consecutiveFailures,
        unreadyElapsedMs,
        sinceStartedMs,
        everReady: rec.everReady,
      };
    }

    return {
      action: "retry",
      reason: "below_threshold",
      consecutiveFailures: rec.consecutiveFailures,
      unreadyElapsedMs,
      sinceStartedMs,
      coldStartRemainingMs: 0,
      everReady: rec.everReady,
    };
  }

  isUidSelfHealInFlight(uid: number): boolean {
    return this.inFlightUids.has(uid);
  }

  tryBeginSelfHeal(uid: number, containerId: number, nowMs: number): BeginSelfHealResult {
    if (this.inFlightContainerIds.has(containerId) || this.inFlightUids.has(uid)) {
      return { ok: false, reason: "in_flight" };
    }
    if (this.cooldownMs > 0) {
      const lastAt = this.lastSelfHealAtByUid.get(uid);
      if (lastAt !== undefined) {
        const elapsed = Math.max(0, nowMs - lastAt);
        if (elapsed < this.cooldownMs) {
          return { ok: false, reason: "cooldown", cooldownRemainingMs: this.cooldownMs - elapsed };
        }
      }
    }
    this.inFlightContainerIds.add(containerId);
    this.inFlightUids.add(uid);
    setBounded(this.lastSelfHealAtByUid, uid, nowMs, MAX_TRACKED_COOLDOWNS);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.inFlightContainerIds.delete(containerId);
        this.inFlightUids.delete(uid);
      },
    };
  }

  clearContainer(containerId: number): void {
    this.byContainer.delete(containerId);
  }
}
