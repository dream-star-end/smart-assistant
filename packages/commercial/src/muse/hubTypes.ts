// Shared types, state contracts, and pure helpers for MuseBridgeHub.

import { type Hash, createHash } from 'node:crypto'

import type { Logger } from '../logging/logger.js'
import type { MuseBilling } from './billing.js'
import type { BoxCliExecFn, MuseVideoBackend } from './boxExecVideo.js'
import type { MuseDurability, MuseDurableState, MuseFence } from './durable.js'
import {
  MIME_EXT,
  type MuseAllowlist,
  type MuseError,
  type MuseJobSpec,
  type MuseKind,
  bridgeFetchesSources,
  sniffMime,
} from './protocol.js'
import type { MuseJobStatus, MuseStore } from './store.js'

export interface MuseFileView {
  idx: number
  filename: string
  mime: string
  bytes: number
  sha256: string
}

export type Outcome =
  | {
      ok: true
      files: MuseFileView[]
      snapshotId: string | null
      artifactIds: string[]
      chargedCredits: bigint | null
    }
  | {
      ok: false
      status: 'failed' | 'cancelled'
      code: string
      message: string
      retryable: boolean
      upstreamCode: string | null
    }

export interface UploadState {
  chunks: number
  bytes: number
  hash: Hash
  lastChunkSha: string | null
}

export interface HubJob {
  durable?: MuseDurableState
  leaseOwner: string
  leaseUntil: number
  checkpoint: Promise<void> | null
  checkpointCount: number

  id: string
  userId: string
  containerId: string | null
  spec: MuseJobSpec
  state: 'queued' | 'dispatched' | 'running' | 'done'
  nonce: string
  /** Current queue entry time, and accumulated queue time across attempts (includes backoff). */
  queuedAt: number
  queuedMs: number
  dispatchedAt: number
  lastBeatAt: number
  deadlineAt: number
  dispatchCount: number
  retryCount: number
  retryAt: number
  retryTimer: NodeJS.Timeout | null
  credentialId: string | null
  bridgeSessionId: string | null
  bridgeVersion: string | null
  /** Credits this job will cost on success (0n when not billed); held against the balance check. */
  price: bigint
  /** The success is being recorded and charged; only result() may finish the job meanwhile. */
  settling: boolean
  uploads: Map<number, UploadState>
  uploadBusy: boolean
  outcome: Outcome | null
  finishedAt: number
  waiters: Set<() => void>
  /** Decoded source images, built on the first by-reference dispatch; dropped at finish. */
  sources: MuseSource[] | null
  /** Size of the last poll response that carried this job (logged when it is never acked). */
  claimResponseBytes: number
  /** OCV5-750: which transport owns this job. A box-exec job never goes back to hatch. */
  via: 'hatch' | 'box-exec'
  /** Set once a job moved hatch → box-exec (it never moves back). */
  movedToBox?: boolean
  /** Sticky: a hatch bridge acked this job once, so it may be generating there. Never moves to
   * the Box relay afterwards, even after requeue/restore resets its state (Gemini r3 NEW-1). */
  hatchAcked?: boolean
  /** Aborts the in-flight box-exec CLI calls (cancel, timeout, lost lease, stop). */
  abort?: AbortController
}

/** A source image as a bridge >= 0.5 downloads it. */
export interface MuseSource {
  data: Buffer
  sha256: string
  mime: string
}

export interface MuseJobView {
  job_id: string
  kind: MuseKind
  status: MuseJobStatus
  delivery?: 'conversation'
  background?: boolean
  retry_count?: number
  queue_position?: number
  queue_length?: number
  error?: { code: string; message: string; retryable: boolean; upstream_error_code: string | null }
  files?: MuseFileView[]
  snapshot_id?: string | null
  charged_credits?: string
}

export interface MuseSessionJobView {
  id: string
  kind: MuseKind
  status: MuseJobStatus
  promptPreview: string
  queuePosition?: number
  queueLength?: number
  queuedAt: number
  startedAt?: number
  errorCode?: string | null
}

/** What the bridge receives from /poll. */
export interface MuseWireJob {
  id: string
  nonce: string
  kind: MuseKind
  prompt: string
  orientation: string | null
  aspect_ratio: string | null
  image_format: string | null
  timeout_secs: number
  /** Inline sources, for bridges older than 0.5 (null when there are none or they go by reference). */
  source_images: Array<{ base64: string }> | null
  /** Bridges >= 0.5: download each with GET /jobs/:id/sources/:n after the ack. */
  source_refs?: Array<{ n: number; bytes: number; sha256: string; mime: string }>
  resume_snapshot_id: string | null
  deadline_at: string
}

export interface MuseRateLimits {
  imagePerHour: number
  imagePerDay: number
  videoPerHour: number
  videoPerDay: number
}

export interface MuseBridgeHubOptions {
  durability?: MuseDurability
  store: MuseStore
  stateRoot: string
  allowedUids: MuseAllowlist
  rate: MuseRateLimits
  cliTimeoutSec: Readonly<Record<MuseKind, number>>
  /** Commercial credential-scoped workers; default keeps the single-bridge contract. */
  multiBridge?: boolean
  /** Per-bridge execution cap, additionally bounded by the site cap. */
  perBridgeConcurrency?: number
  /** Jobs running at once across this hub. Default 1. */
  concurrency?: number
  /** Jobs waiting across all accounts. Default QUEUE_MAX. */
  queueMax?: number
  /** Longest wait in the queue, per kind. Default QUEUE_WAIT_MS for both. */
  queueWaitMs?: Readonly<Record<MuseKind, number>>
  /** Per account: queued + running jobs. Default: no cap. */
  userInflightMax?: number
  /** Per account: running jobs. Default: no cap beyond `concurrency`. */
  userRunningMax?: number
  /** Whole-site jobs per day, per kind. Missing kind = no cap. */
  globalPerDay?: Readonly<Partial<Record<MuseKind, number>>>
  /** Per-job credits. Absent = not billed (personal edition). */
  billing?: MuseBilling
  /** Open rows from another process are closed only once older than this. 0 = at start. */
  orphanGraceMs?: number
  /** Additional attempts after the initial failure. Defaults to MUSE_RETRY_MAX. */
  retryMax?: number
  retryIntervalMs?: number
  now?: () => number
  logger?: Logger
  /** OCV5-750 video backend; default 'hatch'. `$stateRoot/video-backend` overrides it live. */
  videoBackend?: MuseVideoBackend
  /** Resolves a per-job Box Exec transport for muse-exec-cli; absent = box path not wired. */
  fallbackHatch?: boolean
  boxExecRunner?: () => Promise<BoxCliExecFn>
  boxExecPollMs?: number
  /** Backoff sleep for retried read-only relay calls (tests pass an instant one). */
  boxExecRetrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface Session {
  id: string
  credentialId: string
  version: string | null
  lastSeen: number
}

export interface PollWaiter {
  sessionId: string
  resolve: (job: HubJob | null) => void
  timer: NodeJS.Timeout
}

export type SessionCheck = 'ok' | 'superseded' | 'unknown'

export interface MuseHubMutableState {
  stopped: boolean
  pumping: boolean
  lastOrphanSweep: number
  durableTickRunning: boolean
  deliveryTick: Promise<void> | null
  lastDurableTick: number
  reservedTotal: number
  reservedBox: number
  nonDurableSubmitting: number
}

export interface MuseHubContext {
  readonly durability: MuseDurability | undefined
  readonly owner: string
  readonly store: MuseStore
  readonly root: string
  readonly rate: MuseRateLimits
  readonly cliTimeoutSec: Readonly<Record<MuseKind, number>>
  readonly concurrency: number
  readonly perBridgeConcurrency: number
  readonly orphanGraceMs: number
  readonly retryIntervalMs: number
  readonly queueMax: number
  readonly queueWaitMs: Readonly<Record<MuseKind, number>>
  readonly userInflightMax: number
  readonly userRunningMax: number
  readonly globalPerDay: Readonly<Partial<Record<MuseKind, number>>>
  readonly billing: MuseBilling | undefined
  readonly retryMax: number
  readonly now: () => number
  readonly log: Logger
  readonly multiBridge: boolean
  readonly fallbackHatch: boolean
  readonly boxExecRunner?: () => Promise<BoxCliExecFn>
  readonly boxExecPollMs: number
  readonly boxExecRetrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>

  readonly state: MuseHubMutableState
  readonly sessions: Map<string, Session>
  readonly waiters: PollWaiter[]
  readonly active: Map<string, HubJob>
  readonly queue: HubJob[]
  readonly jobs: Map<string, HubJob>
  readonly persisted: Map<string, Promise<void>>
  readonly reserved: Map<string, number>
  readonly reservedByUser: Map<string, { count: number; credits: bigint }>
  readonly boxExecPending: HubJob[]
  readonly boxExecInflight: Set<HubJob>

  isAllowed(userId: string): boolean
  bridgeOnline(): boolean
  sessionOnline(session: Session): boolean
  getVideoBackend(): MuseVideoBackend
  fence(job: HubJob): MuseFence | undefined
  viewOf(job: HubJob): MuseJobView
  wake(job: HubJob): void
  wakeQueued(): void
  pump(): void
  pumpBoxExec(): void
  checkpoint(job: HubJob): void
  finish(job: HubJob, outcome: Outcome, force?: boolean): void
  requeue(job: HubJob, reason?: string, outcome?: Outcome): void
  forget(job: HubJob): void
  cancel(userId: string, jobId: string): MuseJobView | null
  requireActive(jobId: string, nonce: string): HubJob
  requireRunning(jobId: string, nonce: string): HubJob
  removeWaiter(w: PollWaiter): boolean
  dropWaiter(w: PollWaiter): void
  sweepOrphans(): Promise<void>
  durableTick(): Promise<void>
  settleSuccess(
    job: HubJob,
    files: MuseFileView[],
    snapshot: string | null,
    artifactIds: string[],
  ): Promise<void>
}

/**
 * Deterministic Muse job id for an idempotent caller (media studio, OCV5-591): a UUIDv5-shaped id
 * derived from a stable execution key, so a retried submission maps to the same job.
 */
export function deterministicMuseJobId(executionKey: string): string {
  const h = createHash('sha1').update('oc-studio-muse\0').update(executionKey).digest()
  h[6] = (h[6]! & 0x0f) | 0x50
  h[8] = (h[8]! & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString('hex')
  return `mj_${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`
}

export function museFileName(kind: MuseKind, jobId: string, idx: number, mime: string): string {
  return `muse-${kind}-${jobId.slice(3, 11)}-${idx + 1}.${MIME_EXT[mime]}`
}

export function fail(code: string, message: string, retryable = false): Outcome {
  return { ok: false, status: 'failed', code, message, retryable, upstreamCode: null }
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

export function canFallbackBoxExecToHatch(input: {
  /** The submit call was started (it may have reached the relay even without a reply). */
  submitAttempted: boolean
  /** The relay answered submit with a job id: it is generating, whatever fails afterwards. */
  relaySubmitted: boolean
  museErr: MuseError | null
  message: string
}): boolean {
  // Status/fetch failures after an accepted submit (relay restart, egress/guard change mid-poll)
  // must never re-run the job on hatch: Muse is already generating it (Gemini r2 NEW-1).
  if (input.relaySubmitted) return false
  if (input.submitAttempted) {
    // The submit call left. Only failures proven to precede the relay may fall back: the CLI's
    // own "relay unreachable" answer (connect/send failed, nothing was queued) or a transport
    // guard failure (raised before the Exec request is sent).
    return (
      input.museErr?.code === 'MUSE_BRIDGE_OFFLINE' ||
      /BOX_EXEC_ACCOUNT_GUARD_FAILED|BOX_EGRESS_CHANGED/.test(input.message)
    )
  }
  // BOX_EXEC_INCOMPLETE / TIMEOUT / AFTER_EXIT can happen after the remote
  // already accepted submit (missing terminal frame). Falling back would
  // double-generate. Only treat clearly pre-submit reachability failures
  // as hatch-fallback candidates.
  if (/BOX_EXEC_INCOMPLETE|BOX_EXEC_TIMEOUT|BOX_EXEC_AFTER_EXIT/.test(input.message)) {
    return false
  }
  if (input.museErr?.code === 'MUSE_BRIDGE_OFFLINE') return true
  return /relay is down|not wired|ECONNREFUSED|BOX_EXEC_ACCOUNT_GUARD_FAILED|BOX_EGRESS_CHANGED/.test(
    input.message,
  )
}

/** The job's source images, decoded once (submissions were validated as png/jpeg/webp). */
export function decodeJobSources(job: HubJob): MuseSource[] {
  if (!job.sources) {
    job.sources = (job.spec.source_images ?? []).map((b64) => {
      const data = Buffer.from(b64, 'base64')
      return {
        data,
        sha256: createHash('sha256').update(data).digest('hex'),
        mime: sniffMime(data.subarray(0, 16)) ?? 'application/octet-stream',
      }
    })
  }
  return job.sources
}

export function buildJobView(job: HubJob, queue: HubJob[], boxExecPending: HubJob[]): MuseJobView {
  const base = {
    job_id: job.id,
    kind: job.spec.kind,
    retry_count: job.retryCount,
    ...(job.durable
      ? { delivery: 'conversation' as const, background: job.durable.background }
      : {}),
  }
  if (job.state === 'queued' || job.state === 'dispatched') {
    const list = job.via === 'box-exec' ? boxExecPending : queue
    const pos = list.indexOf(job)
    return {
      ...base,
      status: 'queued',
      queue_position: pos < 0 ? 0 : pos + 1,
      queue_length: list.length,
    }
  }
  if (job.state === 'running') return { ...base, status: 'running' }
  const o = job.outcome!
  if (o.ok) {
    return {
      ...base,
      status: 'succeeded',
      files: o.files,
      snapshot_id: o.snapshotId,
      ...(o.chargedCredits !== null ? { charged_credits: o.chargedCredits.toString() } : {}),
    }
  }
  return {
    ...base,
    status: o.status,
    error: {
      code: o.code,
      message: o.message,
      retryable: o.retryable,
      upstream_error_code: o.upstreamCode,
    },
  }
}

export function buildWireJob(
  job: HubJob,
  cliTimeoutSec: Readonly<Record<MuseKind, number>>,
): MuseWireJob {
  const s = job.spec
  const byRef = Boolean(s.source_images?.length) && bridgeFetchesSources(job.bridgeVersion)
  const w: MuseWireJob = {
    id: job.id,
    nonce: job.nonce,
    kind: s.kind,
    prompt: s.prompt,
    orientation: s.orientation ?? null,
    aspect_ratio: s.aspect_ratio ?? null,
    image_format: s.kind === 'image' ? (s.image_format ?? null) : null,
    timeout_secs: cliTimeoutSec[s.kind],
    source_images:
      s.source_images?.length && !byRef ? s.source_images.map((b) => ({ base64: b })) : null,
    ...(byRef
      ? {
          source_refs: decodeJobSources(job).map((src, n) => ({
            n,
            bytes: src.data.length,
            sha256: src.sha256,
            mime: src.mime,
          })),
        }
      : {}),
    resume_snapshot_id: s.resume_snapshot_id ?? null,
    deadline_at: new Date(job.deadlineAt).toISOString(),
  }
  job.claimResponseBytes = Buffer.byteLength(JSON.stringify({ job: w }))
  return w
}

export function countRunningForUser(
  active: Map<string, HubJob>,
  boxExecInflight: Set<HubJob>,
  userId: string,
): number {
  let n = 0
  for (const job of active.values()) if (job.userId === userId) n += 1
  for (const job of boxExecInflight) if (job.userId === userId) n += 1
  return n
}

export function countBoxLoad(boxExecPending: HubJob[], boxExecInflight: Set<HubJob>): number {
  return boxExecPending.length + boxExecInflight.size
}
