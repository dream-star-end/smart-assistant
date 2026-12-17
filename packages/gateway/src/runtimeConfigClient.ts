/**
 * OCV5-1155 Wave 3 — Container-side L2 runtime config client (`gateway-master-client`, L2).
 *
 * Pulls non-secret L2 features and runtime knobs from Master `GET /internal/v3/runtime-config`
 * using the container's existing identity bearer (`OPENCLAUDE_V3_MASTER_BASE_URL` +
 * `OPENCLAUDE_V3_CONTAINER_TOKEN`, via `resolveConnectorEndpoint()`).
 *
 * Key invariants:
 * - Zero `commercial` imports (strict container boundary).
 * - Non-blocking `start()` + 15,000ms ± 20% jittered polling (12s–18s anti-thundering-herd).
 * - Conditional pull with `If-None-Match` + `?since_epoch=<epoch>`: HTTP 304 fast-returns with
 *   zero JSON parsing.
 * - Strict `schema_version === 1` validation + atomic in-memory swap + atomic `0600` LKG write
 *   to `$OPENCLAUDE_HOME/runtime-config-lkg.json`.
 * - Master outage / 5xx / timeout (3s): keeps current memory snapshot; cold start reads LKG
 *   first and otherwise transparently falls back to `process.env` + safe defaults.
 * - `refreshNow()`: single-flight + 1s debounce coalescing for Master invalidation push
 *   (`POST /internal/v3/runtime-config-invalidate`).
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  RUNTIME_CONFIG_PATH,
  RUNTIME_CONFIG_SCHEMA_VERSION,
  SERVER_FEATURE_ENV,
  isEnvFlagOn,
  readServerFeatures,
  type OptionalServerFeatureKey,
  type RuntimeConfigWirePayload,
  type ServerFeatureKey,
  type ServerFeatures,
} from '@openclaude/protocol'
import type { request as undiciRequest } from 'undici'

import { applyGatewayLogLevel, createLogger } from './logger.js'
import { resolveConnectorEndpoint } from './ocConnectorsClient.js'

const configLog = createLogger({ module: 'runtimeConfig' })

export { RUNTIME_CONFIG_PATH, RUNTIME_CONFIG_SCHEMA_VERSION }

export const DEFAULT_RUNTIME_CONFIG_POLL_INTERVAL_MS = 15_000
export const DEFAULT_RUNTIME_CONFIG_JITTER_RATIO = 0.2
export const DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS = 3_000
export const DEFAULT_RUNTIME_CONFIG_REFRESH_DEBOUNCE_MS = 1_000
const MAX_BODY_BYTES = 512 * 1024

const CORE_FEATURE_KEYS = Object.keys(SERVER_FEATURE_ENV) as ServerFeatureKey[]
const OPTIONAL_FEATURE_KEYS: readonly OptionalServerFeatureKey[] = ['taskboard', 'filecardSniff']

export type RuntimeConfigChangeListener = (snapshot: RuntimeConfigWirePayload) => void

export interface RuntimeConfigClientDeps {
  env?: NodeJS.ProcessEnv
  fetcher?: typeof undiciRequest
  now?: () => number
  random?: () => number
  /** Override LKG file path (tests). Default: `$OPENCLAUDE_HOME/runtime-config-lkg.json`. */
  lkgPath?: string
  /** Base polling interval in ms (default 15,000ms). */
  pollIntervalMs?: number
  /** Random jitter ratio ±ratio around pollIntervalMs (default 0.2 => 12s–18s). */
  jitterRatio?: number
  /** Single HTTP pull timeout in ms (default 3,000ms). */
  timeoutMs?: number
  /** Debounce coalescing window for `refreshNow()` in ms (default 1,000ms). */
  refreshDebounceMs?: number
  /** When true, sync `OPENCLAUDE_LOG_LEVEL` / `log_level` changes into `gatewayLogLevel`. */
  syncLogLevel?: boolean
  log?: (event: string, fields: Record<string, unknown>) => void
}

function defaultLkgPath(env: NodeJS.ProcessEnv): string {
  const home = env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  return join(home, 'runtime-config-lkg.json')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function syntheticEtag(payload: RuntimeConfigWirePayload): string {
  const shortRev = payload.revision ? payload.revision.slice(0, 8) : '0'
  return `"rc-v${payload.schema_version}-${payload.config_epoch}-${shortRev}"`
}

function extractHeaderString(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | null {
  if (!headers) return null
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim()
  }
  return null
}

/**
 * Strictly validate an untrusted JSON value against `RuntimeConfigWirePayload` (schema_version = 1).
 * Returns null if malformed or incompatible.
 */
export function parseRuntimeConfigPayload(raw: unknown): RuntimeConfigWirePayload | null {
  if (!isPlainRecord(raw)) return null
  if (raw.schema_version !== RUNTIME_CONFIG_SCHEMA_VERSION) return null
  if (typeof raw.config_epoch !== 'string' || !/^\d+$/.test(raw.config_epoch)) return null
  if (typeof raw.revision !== 'string') return null
  if (typeof raw.issued_at !== 'string') return null
  if (!isPlainRecord(raw.features)) return null
  if (!isPlainRecord(raw.runtime)) return null

  const features: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw.features)) {
    if (typeof v !== 'boolean') return null
    features[k] = v
  }
  const runtime: Record<string, unknown> = { ...raw.runtime }

  return {
    schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
    config_epoch: raw.config_epoch,
    revision: raw.revision,
    issued_at: raw.issued_at,
    features: Object.freeze(features),
    runtime: Object.freeze(runtime),
  }
}

function hasPayloadChanged(
  prev: RuntimeConfigWirePayload | null,
  next: RuntimeConfigWirePayload,
): boolean {
  if (!prev) return true
  if (prev.config_epoch !== next.config_epoch || prev.revision !== next.revision) return true
  return (
    JSON.stringify(prev.features) !== JSON.stringify(next.features) ||
    JSON.stringify(prev.runtime) !== JSON.stringify(next.runtime)
  )
}

async function readBoundedBodyText(
  body: { text: () => Promise<string>; [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array> },
  maxBytes: number,
): Promise<string> {
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        throw new Error(`runtime config body exceeded ${maxBytes} bytes`)
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const text = await body.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`runtime config body exceeded ${maxBytes} bytes`)
  }
  return text
}

async function drainBodyQuietly(body: unknown): Promise<void> {
  if (!body || typeof body !== 'object') return
  const b = body as { dump?: () => Promise<void>; text?: () => Promise<string> }
  try {
    if (typeof b.dump === 'function') {
      await b.dump()
    } else if (typeof b.text === 'function') {
      await b.text()
    }
  } catch {
    // ignore body drain errors on 304 / non-200
  }
}

function parseBoolString(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

/** Compute a deterministic ETag for a `/api/features` payload when no Master ETag is cached. */
export function computeFeaturesEtag(features: ServerFeatures, epoch: string): string {
  const digest = createHash('sha256')
    .update(`${epoch}:${JSON.stringify(features)}`)
    .digest('hex')
    .slice(0, 12)
  return `"features-${epoch}-${digest}"`
}

export class RuntimeConfigClient {
  private snapshot: RuntimeConfigWirePayload | null = null
  private etag = ''
  private lkgLoaded = false
  private started = false
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private inflightPull: Promise<RuntimeConfigWirePayload | null> | null = null

  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingRefreshPromise: Promise<RuntimeConfigWirePayload | null> | null = null
  private resolvePendingRefresh: ((value: RuntimeConfigWirePayload | null) => void) | null = null

  private readonly listeners = new Set<RuntimeConfigChangeListener>()

  private readonly env: NodeJS.ProcessEnv
  private readonly customFetcher: typeof undiciRequest | undefined
  private readonly random: () => number
  private readonly explicitLkgPath: string | undefined
  private readonly pollIntervalMs: number
  private readonly jitterRatio: number
  private readonly timeoutMs: number
  private readonly refreshDebounceMs: number
  private readonly syncLogLevel: boolean
  private readonly log: (event: string, fields: Record<string, unknown>) => void

  constructor(deps: RuntimeConfigClientDeps = {}) {
    this.env = deps.env ?? process.env
    this.customFetcher = deps.fetcher
    this.random = deps.random ?? Math.random
    this.explicitLkgPath = deps.lkgPath
    this.pollIntervalMs = Math.max(
      1,
      deps.pollIntervalMs ?? DEFAULT_RUNTIME_CONFIG_POLL_INTERVAL_MS,
    )
    this.jitterRatio = Math.min(
      0.9,
      Math.max(0, deps.jitterRatio ?? DEFAULT_RUNTIME_CONFIG_JITTER_RATIO),
    )
    this.timeoutMs = Math.max(1, deps.timeoutMs ?? DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS)
    this.refreshDebounceMs = Math.max(
      0,
      deps.refreshDebounceMs ?? DEFAULT_RUNTIME_CONFIG_REFRESH_DEBOUNCE_MS,
    )
    this.syncLogLevel = deps.syncLogLevel ?? false
    this.log = deps.log ?? ((event, fields) => configLog.warn(event, fields))
  }

  private resolveLkgPath(): string {
    return this.explicitLkgPath ?? defaultLkgPath(this.env)
  }

  private resolveEndpoint(): { masterBaseUrl: string; containerToken: string } | null {
    try {
      return resolveConnectorEndpoint(this.env)
    } catch {
      return null
    }
  }

  /** True when Master endpoint and container bearer token are available. */
  get configured(): boolean {
    return this.resolveEndpoint() !== null
  }

  /**
   * Compute next jittered poll interval (`pollIntervalMs * (1 ± jitterRatio)`).
   * With defaults: 15,000ms ± 20% = 12,000ms..18,000ms.
   */
  computeNextPollDelayMs(): number {
    const r = Math.min(1, Math.max(0, this.random()))
    const factor = 1 - this.jitterRatio + r * (2 * this.jitterRatio)
    return Math.max(1, Math.round(this.pollIntervalMs * factor))
  }

  /**
   * Start background runtime config sync:
   * - Loads LKG synchronously (if configured or explicit LKG path provided).
   * - Kicks off a non-blocking initial pull and schedules jittered polling.
   * - No-op when unconfigured (standalone/local dev mode).
   */
  start(): void {
    if (this.started) return
    this.started = true
    if (this.configured || this.explicitLkgPath) {
      this.loadLkgOnce()
    }
    if (!this.configured) return
    void this.pullOnce().finally(() => {
      if (this.started) this.scheduleNextPoll()
    })
  }

  /** Stop polling and cancel any pending debounce timer cleanly. */
  stop(): void {
    this.started = false
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.resolvePendingRefresh) {
      const resolve = this.resolvePendingRefresh
      this.resolvePendingRefresh = null
      this.pendingRefreshPromise = null
      resolve(this.snapshot)
    }
  }

  private scheduleNextPoll(): void {
    if (!this.started || !this.configured) return
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    const delayMs = this.computeNextPollDelayMs()
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      if (!this.started) return
      void this.pullOnce().finally(() => {
        if (this.started) this.scheduleNextPoll()
      })
    }, delayMs)
    this.pollTimer.unref?.()
  }

  /**
   * Perform a single conditional pull against Master `GET /internal/v3/runtime-config`.
   * Single-flight: concurrent calls share one HTTP round trip. Never throws.
   */
  async pullOnce(): Promise<RuntimeConfigWirePayload | null> {
    if (this.configured || this.explicitLkgPath) {
      this.loadLkgOnce()
    }
    const endpoint = this.resolveEndpoint()
    if (!endpoint) return this.snapshot
    if (this.inflightPull) return this.inflightPull

    const run = this.executePull(endpoint).finally(() => {
      if (this.inflightPull === run) {
        this.inflightPull = null
      }
    })
    this.inflightPull = run
    return run
  }

  /**
   * Single-flight + 1s debounce coalesced refresh for Master invalidation pushes
   * (`POST /internal/v3/runtime-config-invalidate`). Multiple calls within the
   * debounce window share a single Master fetch.
   */
  refreshNow(): Promise<RuntimeConfigWirePayload | null> {
    if (this.configured || this.explicitLkgPath) {
      this.loadLkgOnce()
    }
    if (!this.configured) return Promise.resolve(this.snapshot)
    if (this.refreshDebounceMs === 0) {
      return this.pullOnce()
    }
    if (this.pendingRefreshPromise) {
      return this.pendingRefreshPromise
    }

    this.pendingRefreshPromise = new Promise<RuntimeConfigWirePayload | null>((resolve) => {
      this.resolvePendingRefresh = resolve
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null
        const done = this.resolvePendingRefresh
        this.resolvePendingRefresh = null
        this.pendingRefreshPromise = null

        void (async () => {
          // Wait for any pre-existing pull so we fetch post-invalidation state.
          if (this.inflightPull) {
            await this.inflightPull.catch(() => null)
          }
          const result = await this.pullOnce()
          done?.(result)
        })()
      }, this.refreshDebounceMs)
    })
    return this.pendingRefreshPromise
  }

  private async executePull(endpoint: {
    masterBaseUrl: string
    containerToken: string
  }): Promise<RuntimeConfigWirePayload | null> {
    const base = endpoint.masterBaseUrl.replace(/\/+$/, '')
    const query = this.snapshot
      ? `?since_epoch=${encodeURIComponent(this.snapshot.config_epoch)}`
      : ''
    const url = `${base}${RUNTIME_CONFIG_PATH}${query}`

    const headers: Record<string, string> = {
      authorization: `Bearer ${endpoint.containerToken}`,
    }
    if (this.snapshot && this.etag) {
      headers['if-none-match'] = this.etag
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()

    try {
      const fetcher = this.customFetcher ?? (await import('undici')).request
      const res = await fetcher(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })

      if (res.statusCode === 304) {
        await drainBodyQuietly(res.body)
        const respEtag = extractHeaderString(
          res.headers as Record<string, string | string[] | undefined>,
          'etag',
        )
        if (respEtag) this.etag = respEtag
        return this.snapshot
      }

      if (res.statusCode !== 200) {
        await drainBodyQuietly(res.body)
        this.log('runtime_config_pull_http_error', {
          statusCode: res.statusCode,
          epoch: this.getEpoch(),
        })
        return this.snapshot
      }

      const text = await readBoundedBodyText(res.body, MAX_BODY_BYTES)
      const parsedJson = JSON.parse(text) as unknown
      const payload = parseRuntimeConfigPayload(parsedJson)
      if (!payload) {
        this.log('runtime_config_pull_invalid_payload', { epoch: this.getEpoch() })
        return this.snapshot
      }

      const respEtag =
        extractHeaderString(res.headers as Record<string, string | string[] | undefined>, 'etag') ??
        syntheticEtag(payload)

      const prev = this.snapshot
      const changed = hasPayloadChanged(prev, payload)
      this.snapshot = payload
      this.etag = respEtag
      this.persistLkg(payload)

      if (changed) {
        this.applyBuiltInReactions(payload)
        this.notifyListeners(payload)
      }
      return payload
    } catch (err) {
      this.log('runtime_config_pull_failed', {
        epoch: this.getEpoch(),
        err: err instanceof Error ? err.message : String(err),
      })
      return this.snapshot
    } finally {
      clearTimeout(timer)
    }
  }

  private ensureLkgLoadedIfEligible(): void {
    if (!this.lkgLoaded && (this.configured || this.explicitLkgPath)) {
      this.loadLkgOnce()
    }
  }

  private loadLkgOnce(): void {
    if (this.lkgLoaded) return
    this.lkgLoaded = true
    try {
      const raw = readFileSync(this.resolveLkgPath(), 'utf8')
      const payload = parseRuntimeConfigPayload(JSON.parse(raw) as unknown)
      if (!payload) return
      if (!this.snapshot) {
        this.snapshot = payload
        this.etag = syntheticEtag(payload)
        this.applyBuiltInReactions(payload)
      }
    } catch {
      // Missing or corrupted LKG is ignored; fallback to process.env + defaults.
    }
  }

  private persistLkg(payload: RuntimeConfigWirePayload): void {
    const lkgPath = this.resolveLkgPath()
    try {
      mkdirSync(dirname(lkgPath), { recursive: true })
      const tmp = `${lkgPath}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
      renameSync(tmp, lkgPath)
    } catch (err) {
      this.log('runtime_config_lkg_persist_failed', {
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private applyBuiltInReactions(payload: RuntimeConfigWirePayload): void {
    if (!this.syncLogLevel) return
    const rawLevel =
      payload.runtime.OPENCLAUDE_LOG_LEVEL ?? payload.runtime.log_level
    if (typeof rawLevel === 'string') {
      try {
        applyGatewayLogLevel(rawLevel)
      } catch {
        // fail-open: never allow invalid level value to disrupt config updates
      }
    }
  }

  private notifyListeners(payload: RuntimeConfigWirePayload): void {
    for (const cb of this.listeners) {
      try {
        cb(payload)
      } catch {
        // fail-open: subscriber errors must not block other listeners
      }
    }
  }

  // ── Synchronous hot-read API ─────────────────────────────────────────────

  /** Subscribe to committed runtime config snapshot updates. Returns an unsubscribe fn. */
  onChange(cb: RuntimeConfigChangeListener): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  /**
   * Merge live Master `features` with `readServerFeatures(env)` fallback.
   * Preserves core 4 keys and includes optional `taskboard` / `filecardSniff` when provided.
   */
  getServerFeatures(): ServerFeatures {
    this.ensureLkgLoadedIfEligible()
    const envFeatures = readServerFeatures(this.env)
    const snap = this.snapshot
    if (!snap) return envFeatures

    const out: Record<string, boolean> = {}
    for (const key of CORE_FEATURE_KEYS) {
      const fromSnap = snap.features[key]
      out[key] = typeof fromSnap === 'boolean' ? fromSnap : envFeatures[key]
    }
    for (const optKey of OPTIONAL_FEATURE_KEYS) {
      const fromSnap = snap.features[optKey]
      if (typeof fromSnap === 'boolean') {
        out[optKey] = fromSnap
      }
    }
    return out as ServerFeatures
  }

  /** Return the raw value from the latest Master `runtime` snapshot if present, else `undefined`. */
  getRuntimeValue(key: string): unknown {
    this.ensureLkgLoadedIfEligible()
    const runtime = this.snapshot?.runtime
    if (!runtime || !Object.prototype.hasOwnProperty.call(runtime, key)) {
      return undefined
    }
    return runtime[key]
  }

  /**
   * Synchronously read a boolean runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeBoolean(key: string, fallback: boolean): boolean {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'boolean') return hot
    if (typeof hot === 'number') return hot !== 0
    if (typeof hot === 'string') {
      const parsed = parseBoolString(hot)
      if (parsed !== undefined) return parsed
    }

    const rawEnv = this.env[key]
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
      const parsed = parseBoolString(rawEnv)
      if (parsed !== undefined) return parsed
      return isEnvFlagOn(rawEnv)
    }
    return fallback
  }

  /**
   * Synchronously read a finite numeric runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeNumber(key: string, fallback: number): number {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'number' && Number.isFinite(hot)) return hot
    if (typeof hot === 'string' && hot.trim() !== '') {
      const n = Number(hot.trim())
      if (Number.isFinite(n)) return n
    }

    const rawEnv = this.env[key]
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
      const n = Number(rawEnv.trim())
      if (Number.isFinite(n)) return n
    }
    return fallback
  }

  /**
   * Synchronously read a string runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeString(key: string, fallback: string): string {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'string') return hot
    if (typeof hot === 'number' || typeof hot === 'boolean') return String(hot)

    const rawEnv = this.env[key]
    if (typeof rawEnv === 'string') return rawEnv
    return fallback
  }

  /** Non-secret launch facts are local, never overridden by a master snapshot. */
  getLaunchSetting(key:
    | 'OPENCLAUDE_HOME' | 'OPENCLAUDE_ACTION_POLICY_PATH' | 'OPENCLAUDE_PLATFORM_PROMPTS_DIR'
    | 'OC_USER_ID' | 'OC_CONTAINER_ID' | 'CLAUDE_CONFIG_DIR' | 'OC_SELFHOST_ENGINE_LOCAL_TURNS'
    | 'OC_USER_TZ'
  ): string | undefined {
    return this.env[key]
  }

  getEpoch(): string {
    this.ensureLkgLoadedIfEligible()
    return this.snapshot?.config_epoch ?? '0'
  }

  getRevision(): string {
    this.ensureLkgLoadedIfEligible()
    return this.snapshot?.revision ?? ''
  }

  getEtag(): string {
    this.ensureLkgLoadedIfEligible()
    return this.etag
  }

  getSnapshot(): RuntimeConfigWirePayload | null {
    this.ensureLkgLoadedIfEligible()
    return this.snapshot
  }

  /** Test seam: apply an in-memory snapshot directly without disk/network I/O. */
  _applySnapshotForTests(payload: RuntimeConfigWirePayload | null, etag?: string): void {
    const prev = this.snapshot
    this.snapshot = payload
    this.etag = payload ? (etag ?? syntheticEtag(payload)) : ''
    this.lkgLoaded = true
    if (payload && hasPayloadChanged(prev, payload)) {
      this.applyBuiltInReactions(payload)
      this.notifyListeners(payload)
    }
  }

  /** Test seam: stop timers and clear in-memory state (does not delete LKG file). */
  _resetForTests(): void {
    this.stop()
    this.snapshot = null
    this.etag = ''
    this.lkgLoaded = false
    this.inflightPull = null
    this.listeners.clear()
  }
}

/** Process-wide default runtime config client singleton. */
export const runtimeConfigClient = new RuntimeConfigClient({ syncLogLevel: true })
