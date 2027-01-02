// Google Flow media bridge — hub state machine & job scheduler (OCV5-1206).
//
// Coordinates container/Studio submissions with one or more connected `flow_bridge.py` workers:
//   queued -> dispatched -> running -> succeeded | failed | cancelled
//
// Billing guarantee: admission checks spendable balance against estimated credits + open jobs,
// never holds funds upfront; atomic debit happens once inside `billing.settle()` when a job
// finishes cleanly and its uploaded media bytes pass SHA-256 + magic-number MIME checks.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { type Logger, rootLogger } from '../logging/logger.js'
import type { FlowBilling, FlowSettleResult } from './billing.js'
import {
  type FlowAllowedUids,
  type FlowAspect,
  FlowError,
  type FlowJobStatus,
  type FlowKind,
  FLOW_LIMITS,
  FLOW_OMNI_RULE,
  flowDurationCredits,
  type FlowMode,
  type FlowSourceRole,
  type FlowSubmission,
  flowMimeExt,
  isDirectFlowCliMode,
  sha256Hex,
  sniffFlowMime,
} from './protocol.js'
import { POOL_VERSION, type FlowServicePool, type Slot } from './servicePool.js'
import { verifyMusic } from './music.js'
import {
  FlowPoolUpscaleStore,
  upscalePooledAsset,
  type FlowPoolUpscaleOutput,
  type FlowPoolUpscaleRunner,
  type FlowPoolUpscaleScale,
} from './poolUpscale.js'
import type { FlowFileRecord, FlowStore } from './store.js'
import { FlowRetention, type SongReceipt } from './retention.js'
import { cleanRemote } from './retentionBrowser.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  assertFlowPoolContainerName,
  flowPoolContainerName,
} from './poolContainer.js'
import { validateSanitizedSvg } from './svgSanitize.js'

const SESSION_STALE_MS = 60_000
const DISPATCH_ACK_TIMEOUT_MS = 35_000
const HEARTBEAT_TIMEOUT_MS = 90_000
const TICK_INTERVAL_MS = 5_000
const RESULT_RETENTION_MS = 2 * 60 * 60 * 1000
const USER_RUNNING_PER_KIND = 3
const BUSY_QUARANTINE_THRESHOLD = 3
const BUSY_STRIKE_WINDOW_MS = 10 * 60_000
const BUSY_BACKOFF_BASE_MS = 15_000

export type FlowSessionCheck = 'ok' | 'superseded' | 'unknown'

export interface FlowWireSourceRef {
  idx: number
  mime: string
  bytes: number
  sha256: string
  role?: FlowSourceRole
}

export interface FlowWireJob {
  /** Server-selected capability, never read from the submitted job. */
  studio_browser?: true
  pool_slot?: Slot
  job_id: string
  job_nonce: string
  kind: FlowKind
  mode: FlowMode
  model: string
  prompt: string
  aspect: FlowAspect
  duration_sec: number | null
  embed_svg?: boolean
  max_flow_credits: number
  timeout_sec: number
  source_refs: FlowWireSourceRef[]
}

export interface FlowJobView {
  job_id: string
  kind: FlowKind
  mode: FlowMode | null
  model: string | null
  aspect: string | null
  duration_sec: number | null
  status: FlowJobStatus
  queue_position: number | null
  queue_depth: number
  error_code: string | null
  upstream_error_code: string | null
  files: Array<{
    idx: number
    mime: string
    bytes: number
    sha256: string
    name?: string
    layer_index?: number
  }>
  flow_media_ids: string[]
  flow_project_id: string | null
  flow_credits: number | null
  price_credits: number | null
  cost_credits: number | null
  debited_credits: number | null
}

export interface FlowResultBody {
  project_seal?: string
  empty_seal?: string
  job_nonce: string
  ok: boolean
  error_code?: string
  upstream_error_code?: string
  flow_credits?: number | null
  flow_media_ids?: string[]
  flow_project_id?: string | null
  files?: Array<{
    idx: number
    mime: string
    bytes: number
    sha256: string
    chunks: number
    name?: string
    layer_index?: number
  }>
}

export interface FlowOwnerApproval {
  reauthorize: () => Promise<void>
  verifyMusic: (slot: Slot) => Promise<boolean>
  recovered: () => Promise<void>
}

export interface FlowBridgeHubOptions {
  personalStudio?: boolean
  poolUid?: number
  poolContainer?: string
  servicePool?: FlowServicePool
  upscaleRunner?: FlowPoolUpscaleRunner
  verifyMusic?: (slot: Slot) => Promise<boolean>
  busyBackoffBaseMs?: number
  store: FlowStore
  billing: FlowBilling
  stateRoot: string
  allowedUids: FlowAllowedUids
  concurrency: number
  queueMax: number
  queueWaitMs: number
  userInflightMax: number
  quotas: {
    imagePerHour: number
    imagePerDay: number
    videoPerHour: number
    videoPerDay: number
  }
  orphanGraceMs: number
  logger?: Logger
}

interface BridgeSession {
  sessionId: string
  credentialId: string
  bridgeVersion: string
  hostnameHash: string | null
  maxConcurrency: number
  profiles: string[]
  lastSeenAt: number
  activeJobs: Set<string>
}

interface PollWaiter {
  sessionId: string
  resolve: (job: FlowWireJob | null) => void
  timer: ReturnType<typeof setTimeout>
}

interface LiveJob {
  epoch?: number
  pooled: boolean
  slot?: Slot
  /** One pre-submit BUSY handoff only. Never revisit the affected workspace. */
  rejectedSlot?: Slot
  id: string
  userId: string
  containerId: string | null
  spec: FlowSubmission
  estimatedFlowCredits: number
  priceCredits: bigint
  status: FlowJobStatus
  nonce: string | null
  sessionId: string | null
  credentialId: string | null
  queuedAt: number
  dispatchedAt: number | null
  startedAt: number | null
  lastHeartbeatAt: number | null
  finishedAt: number | null
  errorCode: string | null
  upstreamErrorCode: string | null
  files: FlowFileRecord[]
  filePaths: string[]
  flowMediaIds: string[]
  flowProjectId: string | null
  flowCredits: number | null
  costCredits: bigint | null
  debitedCredits: bigint | null
  /** Staged chunks: fileIdx -> Map<chunkIdx, Buffer> */
  chunks: Map<number, Map<number, Buffer>>
  waiters: Set<() => void>
}

// Only these exact pre-submit hints may cross the pooled worker boundary.
function poolPreflightCode(hint: unknown): string {
  switch (hint) {
    case 'QUOTE_UNREADABLE': return 'FLOW_POOL_QUOTE_UNREADABLE'
    case 'QUOTE_OVER_CAP': return 'FLOW_POOL_QUOTE_OVER_CAP'
    case 'QUOTE_CHANGED': return 'FLOW_POOL_QUOTE_CHANGED'
    case 'RESUME_TIMEOUT': return 'FLOW_POOL_RESUME_TIMEOUT'
    case 'CHECK_ASPECT': return 'FLOW_POOL_CHECK_ASPECT'
    case 'CHECK_DURATION': return 'FLOW_POOL_CHECK_DURATION'
    case 'CHECK_MODEL': return 'FLOW_POOL_CHECK_MODEL'
    case 'CHECK_MODE': return 'FLOW_POOL_CHECK_MODE'
    case 'CHECK_QUANTITY': return 'FLOW_POOL_CHECK_QUANTITY'
    case 'CHECK_PICKER': return 'FLOW_POOL_CHECK_PICKER'
    case 'CHECK_ATTACH': return 'FLOW_POOL_CHECK_ATTACH'
    case 'CHECK_FRAME_BINDING': return 'FLOW_POOL_CHECK_FRAME_BINDING'
    case 'CHECK_PROMPT': return 'FLOW_POOL_CHECK_PROMPT'
    case 'CHECK_SETTINGS': return 'FLOW_POOL_CHECK_SETTINGS'
    default: return 'FLOW_POOL_PREFLIGHT'
  }
}

export function deterministicFlowJobId(executionKey: string): string {
  const h = createHash('sha256').update(`oc-flow-v1:${executionKey}`).digest('hex')
  return `fj_${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export class FlowBridgeHub {
  readonly poolUid?: number
  readonly poolContainer?: string
  private readonly personalStudio: boolean
  private readonly pool?: FlowServicePool
  private readonly retention?: FlowRetention
  private readonly upscaleOrigins?: FlowPoolUpscaleStore
  private readonly upscaleRunner: FlowPoolUpscaleRunner
  private readonly verifyMusicFn: (slot: Slot) => Promise<boolean>
  private readonly busyBackoffBaseMs: number
  private readonly store: FlowStore
  private readonly billing: FlowBilling
  private readonly stateRoot: string
  private readonly allowedUids: FlowAllowedUids
  private readonly concurrency: number
  private readonly queueMax: number
  private readonly queueWaitMs: number
  private readonly userInflightMax: number
  private readonly quotas: FlowBridgeHubOptions['quotas']
  private readonly orphanGraceMs: number
  private readonly log: Logger

  private readonly sessions = new Map<string, BridgeSession>()
  private readonly credSession = new Map<string, string>()
  private readonly superseded = new Set<string>()
  private readonly pollWaiters: PollWaiter[] = []
  private readonly jobs = new Map<string, LiveJob>()
  private readonly queue: string[] = []
  private readonly admissions = new Map<string, Promise<void>>()
  private readonly draining = new Map<Slot, { sessionId: string; until: number }>()
  private waitingAdmissions = 0
  private inserting = 0
  private lastServed?: string
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private stopped = false
  // Preserve queued (never submitted) jobs during an authorized BUSY recheck.
  // This only delays failure; it grants no permission to operate a held slot.
  private busyGraceUntil = 0
  // Transient pre-submit BUSY strikes per slot: back off briefly before quarantining.
  private readonly busyStrikes = new Map<Slot, { count: number; lastAt: number; cooldownUntil: number }>()
  // Cached in-memory approval callbacks; persisted recoverOnceUntil lives on servicePool.
  private readonly recovery = new Map<Slot, { version: string; expires: number; approval: FlowOwnerApproval }>()

  constructor(opts: FlowBridgeHubOptions) {
    this.personalStudio = opts.personalStudio === true
    this.pool = opts.servicePool
    if (opts.poolUid !== undefined) flowPoolContainerName(opts.poolUid)
    this.poolUid =
      opts.poolUid ??
      (this.personalStudio &&
      this.pool &&
      opts.poolContainer === undefined &&
      this.pool.container === DEFAULT_FLOW_POOL_CONTAINER
        ? 3
        : undefined)
    this.poolContainer =
      opts.poolContainer !== undefined
        ? assertFlowPoolContainerName(opts.poolContainer)
        : opts.poolUid !== undefined
          ? flowPoolContainerName(opts.poolUid)
          : this.pool?.container
    if (this.pool) {
      const retentionContainer = this.poolContainer ?? DEFAULT_FLOW_POOL_CONTAINER
      this.retention = new FlowRetention(opts.stateRoot, (slot, target) =>
        cleanRemote(slot, target, retentionContainer),
      )
      this.upscaleOrigins = new FlowPoolUpscaleStore(opts.stateRoot)
    }
    this.upscaleRunner =
      opts.upscaleRunner ??
      ((input) =>
        upscalePooledAsset({ ...input, container: input.container ?? this.poolContainer }))
    this.verifyMusicFn = opts.verifyMusic ?? verifyMusic
    this.busyBackoffBaseMs = Math.max(0, opts.busyBackoffBaseMs ?? BUSY_BACKOFF_BASE_MS)
    this.store = opts.store
    this.billing = opts.billing
    this.stateRoot = opts.stateRoot
    this.allowedUids = opts.allowedUids
    this.concurrency = Math.max(1, opts.concurrency)
    this.queueMax = Math.max(1, opts.queueMax)
    this.queueWaitMs = Math.max(10_000, opts.queueWaitMs)
    this.userInflightMax = Math.max(1, opts.userInflightMax)
    this.quotas = opts.quotas
    this.orphanGraceMs = Math.max(0, opts.orphanGraceMs)
    this.log = (opts.logger ?? rootLogger).child({ subsys: 'flowHub' })
  }

  async start(opts?: { skipOrphanSweep?: boolean }): Promise<void> {
    await mkdir(join(this.stateRoot, 'files'), { recursive: true })
    if (!opts?.skipOrphanSweep) {
      await this.sweepOrphans()
    }
    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => {
        this.tick().catch((err) => {
          this.log.warn('flow_tick_error', { error: err instanceof Error ? err.message : String(err) })
        })
      }, TICK_INTERVAL_MS)
      this.tickTimer.unref?.()
    }
  }

  /**
   * Sweep stale rows left open by a dead master. Must only run once this slot
   * holds active leadership (via leaderBundle in blue/green deployments) so a
   * warming standby slot never kills live jobs on the active primary slot.
   */
  async sweepOrphans(): Promise<number> {
    if (this.stopped) return 0
    const ownIds = [...this.jobs.values()]
      .filter((j) => j.status === 'queued' || j.status === 'dispatched' || j.status === 'running')
      .map((j) => j.id)
    const cleaned = await this.store.failOrphans(this.orphanGraceMs, ownIds)
    if (cleaned > 0) this.log.info('flow_orphans_cleaned', { cleaned })
    return cleaned
  }

  /**
   * Start an immediate + periodic orphan sweep while this slot holds leadership.
   * Stopping clears the timer and awaits any in-flight sweep so handoff never overlaps.
   */
  startOrphanSweepLoop(intervalMs = 60_000): { stop: () => Promise<void> } {
    let active = true
    let inFlight: Promise<void> | null = null
    const run = () => {
      if (!active || this.stopped || inFlight) return
      inFlight = this.sweepOrphans()
        .then(
          () => {},
          (err) => {
            this.log.warn('flow_orphans_sweep_failed', {
              error: err instanceof Error ? err.message : String(err),
            })
          },
        )
        .finally(() => {
          inFlight = null
        })
    }
    run()
    const timer = setInterval(run, Math.max(10, intervalMs))
    timer.unref?.()
    return {
      stop: async () => {
        active = false
        clearInterval(timer)
        if (inFlight) await inFlight
      },
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.recovery.clear()
    this.busyStrikes.clear()
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    while (this.pollWaiters.length > 0) {
      const w = this.pollWaiters.shift()!
      clearTimeout(w.timer)
      w.resolve(null)
    }
    const openJobs = [...this.jobs.values()].filter(
      (j) => j.status === 'queued' || j.status === 'dispatched' || j.status === 'running',
    )
    for (const job of openJobs) {
      await this.terminateJob(job, 'failed', 'FLOW_MASTER_RESTARTED', null)
    }
  }

  isAllowed(userId: string): boolean {
    if (this.allowedUids === 'all') return true
    return this.allowedUids.has(userId)
  }

  private poolWorkerOnline(): boolean {
    for (const s of this.sessions.values()) {
      if (s.bridgeVersion === POOL_VERSION && Date.now() - s.lastSeenAt <= SESSION_STALE_MS) return true
    }
    return false
  }

  private occupiedSlots(poller?: string): Set<number> {
    const slots = new Set<number>()
    // An acknowledged cancellation takes effect at the next worker heartbeat.
    // That worker serializes its own lane until shutdown, but a distinct worker
    // or admin operation must not enter the browser during the drain interval.
    for (const [slot, drain] of this.draining) {
      if (drain.until <= Date.now()) this.draining.delete(slot)
      else if (poller !== drain.sessionId) slots.add(slot)
    }
    for (const job of this.jobs.values()) {
      if (job.slot && (job.status === 'dispatched' || job.status === 'running')) slots.add(job.slot)
    }
    return slots
  }

  poolView() {
    if (!this.pool) return null
    return { worker: this.poolWorkerOnline(), managed: this.pool.managed, allUsers: this.allowedUids === 'all',
      members: this.pool.list(this.occupiedSlots()).map(m=>({...m,retention:this.retention?.stats(m.slot)})), queued: this.queue.length }
  }

  /**
   * Read-only snapshot of active pooled slot capacity vs this user's currently open
   * pooled jobs so Media Studio can apply slot-aware backpressure before queuing excess
   * batch nodes into hub.queue (where waiting behind a single slot burns task/queue budgets).
   */
  pooledAdmission(userId: string): { pooled: boolean; activeSlots: number; userOpen: number } {
    if (!this.pool?.managed) return { pooled: false, activeSlots: 0, userOpen: 0 }
    const activeSlots = this.pool.list(new Set()).filter((m) => m.status === 'active').length
    let userOpen = 0
    for (const j of this.jobs.values()) {
      if (
        j.userId === userId &&
        j.pooled &&
        (j.status === 'queued' || j.status === 'dispatched' || j.status === 'running')
      ) {
        userOpen++
      }
    }
    return { pooled: true, activeSlots, userOpen }
  }

  // Called at dispatch, then only after the Studio blob and take both commit.
  musicDelivery(slot:Slot) {
    const epoch=this.pool?.retentionEpoch(slot)
    return async (target:SongReceipt,path:string,sha:string)=>{
      if (!epoch || !this.retention)return
      await this.retention.register({slot,epoch,target,file:{path,sha}})
        .catch(()=>this.log.warn('flow_retention_receipt_failed',{slot}))
    }
  }

  private async rememberProject(job: LiveJob, project?:string|null, seal?:string, file?:{path:string;sha:string}) {
    if (!this.retention || !job.slot || !job.epoch || !job.pooled || !project || !seal ||
        isDirectFlowCliMode(job.spec.mode) || (!file && job.spec.sources.length))return
    const target={kind:'project' as const,project,seal,count:file?1+job.spec.sources.length:0}
    await this.retention.register({slot:job.slot,epoch:job.epoch,target,file:file??null})
      .catch(()=>this.log.warn('flow_retention_receipt_failed',{slot:job.slot}))
  }

  ownerFlowState(slot: Slot) {
    if (this.stopped || !this.poolWorkerOnline() || this.occupiedSlots().has(slot)) return null
    const member = this.pool?.ownerState(slot)
    if (!member || (member.status !== 'active' && member.status !== 'review')) return null
    return { ...member, allUsers: this.allowedUids === 'all' }
  }

  private busyCooldownSlots(): Set<number> {
    const blocked = new Set<number>()
    const now = Date.now()
    for (const [slot, strike] of this.busyStrikes) {
      if (strike.cooldownUntil > now) blocked.add(slot)
      else if (now - strike.lastAt >= BUSY_STRIKE_WINDOW_MS) this.busyStrikes.delete(slot)
    }
    return blocked
  }

  async enableOwnerFlow(
    slot: Slot, version: string, music: boolean, recoverOnce: boolean, approval: FlowOwnerApproval,
  ) {
    const check = () => {
      if (this.ownerFlowState(slot)?.version !== version) throw new FlowError(409, 'FLOW_BUSY', '账号或服务状态已变化')
    }
    check()
    await approval.reauthorize()
    check()
    const recoverOnceUntil = recoverOnce ? Date.now() + 86_400_000 : undefined
    const member = await this.pool!.enableVerified(slot, version, music, approval.verifyMusic, async () => {
      await approval.reauthorize()
      check()
    }, recoverOnceUntil)
    if (this.stopped || this.pool!.ownerState(slot)?.version !== member.version) return member
    this.busyStrikes.delete(slot)
    this.recovery.delete(slot)
    if (recoverOnce && recoverOnceUntil) this.recovery.set(slot, {
      version: member.version, expires: recoverOnceUntil, approval,
    })
    this.dispatchQueued()
    return member
  }

  // Quarantine remains synchronous. Only a pre-submit BUSY may consume the opt-in
  // (either in-memory or persisted across restarts in service-pool.json).
  // Failed jobs are final; a fresh verification only permits future submissions.
  private holdSlot(slot: Slot, issue: string) {
    const grant = this.recovery.get(slot)
    this.recovery.delete(slot)
    const before = this.pool?.ownerState(slot)
    this.pool?.quarantine(slot, issue)
    this.busyGraceUntil = issue === 'FLOW_STUDIO_BROWSER_BUSY' && !this.pool?.online
      ? Date.now() + Math.min(120_000, this.queueWaitMs)
      : 0
    if (!before || before.status !== 'active' ||
        this.pool?.list(new Set()).some(s => s.slot === slot && s.musicBusy) ||
        issue !== 'FLOW_STUDIO_BROWSER_BUSY') return
    const now = Date.now()
    const inMemoryValid = Boolean(grant && grant.version === before.version && grant.expires > now)
    const persistedExpires = before.recoverOnceUntil
    const persistedValid = Boolean(persistedExpires && persistedExpires > now)
    if (!inMemoryValid && !persistedValid) return
    const expires = inMemoryValid ? grant!.expires : persistedExpires!
    const approval: FlowOwnerApproval = inMemoryValid
      ? grant!.approval
      : {
          reauthorize: async () => {},
          verifyMusic: this.verifyMusicFn,
          recovered: async () => {},
        }
    const held = this.pool?.ownerState(slot)
    if (!held || held.status !== 'review') return
    return async () => {
      await this.enableOwnerFlow(slot, held.version, before.music, false, {
        ...approval,
        reauthorize: async () => {
          await approval.reauthorize()
          if (Date.now() >= expires) throw new FlowError(409, 'FLOW_BUSY', '一次性授权已到期')
        },
      })
      await approval.recovered()
    }
  }

  async configureMusic(slot: Slot, active: boolean, verify: (slot: Slot) => Promise<boolean>) {
    if (!this.pool) throw new FlowError(404, 'FLOW_DISABLED', '服务池未启用')
    this.recovery.delete(slot)
    await this.pool.configureMusic(slot, active, verify)
    return this.poolView()
  }

  musicReady() {
    return this.pool?.managed ? !this.stopped && this.pool.musicOnline : undefined
  }

  async withMusic<T>(uid: string, run: (slot: Slot) => Promise<T>) {
    if (!this.isAllowed(uid) || !this.pool || !this.musicReady()) throw new FlowError(503, 'FLOW_MUSIC_OFF', '音乐订阅不可用')
    return this.pool.withMusic(run)
  }

  poolUpscaleOnline(): boolean {
    return Boolean(this.pool?.managed && !this.stopped && this.pool.online)
  }

  async upscalePooled(
    userId: string,
    flowJobId: string,
    scale: FlowPoolUpscaleScale,
    signal: AbortSignal,
  ): Promise<FlowPoolUpscaleOutput> {
    if (!this.isAllowed(userId) || !this.pool?.managed || this.stopped || !this.upscaleOrigins) {
      throw new FlowError(503, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 服务池超分不可用')
    }
    const rec = await this.upscaleOrigins.lookup(userId, flowJobId)
    if (!rec) {
      throw new FlowError(404, 'FLOW_UPSCALE_EXPIRED', '原 Flow 项目已过期或无权访问')
    }
    const occupied = this.occupiedSlots()
    const release = this.pool.claimUpscale(rec.slot, rec.epoch, occupied)
    if (!release) {
      const row = this.pool.list(occupied).find((m) => m.slot === rec.slot)
      if (row?.status === 'active' && row.checkedAt === rec.epoch && (occupied.has(rec.slot) || row.busy)) {
        throw new FlowError(409, 'FLOW_UPSCALE_BUSY', 'Flow 服务账号正忙，请稍后重试', true)
      }
      throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 服务账号当前不可用于超分')
    }
    try {
      const out = await this.upscaleRunner({
        slot: rec.slot,
        project: rec.project,
        ...(rec.seal ? { seal: rec.seal } : {}),
        count: rec.count,
        kind: rec.kind,
        scale,
        ...(rec.mediaId ? { mediaId: rec.mediaId } : {}),
        maxFlowCredits: 0,
        ...(this.poolContainer && this.poolContainer !== DEFAULT_FLOW_POOL_CONTAINER
          ? { container: this.poolContainer }
          : {}),
        signal,
      })
      return {
        ...out,
        ...(rec.kind === 'video' && rec.durationSec ? { durationMs: rec.durationSec * 1000 } : {}),
      }
    } finally {
      release()
      this.dispatchQueued()
    }
  }

  async configurePool(slot: Slot, active: boolean) {
    if (!this.pool) throw new FlowError(404, 'FLOW_DISABLED', '服务池未启用')
    if (active && !this.poolWorkerOnline()) throw new FlowError(503, 'FLOW_POOL_OFFLINE', '生成服务尚未连接')
    if (active && this.occupiedSlots().has(slot)) throw new FlowError(409, 'FLOW_BUSY', '等待当前任务完成')
    this.recovery.delete(slot)
    this.busyStrikes.delete(slot)
    await this.pool.configure(slot, active)
    this.dispatchQueued()
    return this.poolView()
  }

  private get poolOnly(): boolean {
    return Boolean(this.pool && !this.personalStudio)
  }

  private usesStudioBrowser(userId: string): boolean {
    return this.pool?.managed === true || (this.personalStudio && userId === '3')
  }

  studioBrowserOnline(userId: string): boolean {
    if (!this.usesStudioBrowser(userId) || !this.isAllowed(userId)) return false
    for (const s of this.sessions.values()) {
      if (['1.1-studio', POOL_VERSION].includes(s.bridgeVersion) && Date.now() - s.lastSeenAt <= SESSION_STALE_MS) return true
    }
    return false
  }

  private hasAnyActiveSession(): boolean {
    const now = Date.now()
    for (const s of this.sessions.values()) {
      if (now - s.lastSeenAt <= SESSION_STALE_MS) return true
    }
    return false
  }

  bridgeOnline(): boolean {
    if (this.pool?.managed || this.poolOnly) return Boolean(this.pool?.online) && this.poolWorkerOnline()
    return this.hasAnyActiveSession()
  }

  activeJobCount(): number {
    let n = 0
    for (const j of this.jobs.values()) {
      if (j.status === 'queued' || j.status === 'dispatched' || j.status === 'running') n++
    }
    return n
  }

  pricingSummary() {
    const { flowCreditsPerSec, additionalFlowRate } = FLOW_OMNI_RULE
    const omni = (seconds: number) =>
      flowDurationCredits(seconds, flowCreditsPerSec, additionalFlowRate) * this.billing.pricing.multiplier
    return {
      credit_multiplier: this.billing.pricing.multiplier,
      image_price_credits: this.billing.pricing.imagePriceCredits,
      max_video_flow_credits: this.billing.pricing.maxVideoFlowCredits,
      video_examples: {
        'omni-1.2-flash_per_sec_credits': omni(1),
        'omni-1.2-flash_5s_credits': omni(5),
        'omni-1.2-flash_10s_credits': omni(10),
        'omni-1.2-flash_15s_credits': omni(15),
        'veo-lite_clip_max_credits': 10 * this.billing.pricing.multiplier,
      },
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge-facing lifecycle
  // ---------------------------------------------------------------------------

  async hello(input: {
    credentialId: string
    bridgeVersion: string
    hostnameHash: string | null
    maxConcurrency?: number
    profiles?: string[]
  }): Promise<{
    session_id: string
    poll_hold_sec: number
    heartbeat_sec: number
    max_concurrency: number
    pool_parallel?: true
    limits: typeof FLOW_LIMITS
  }> {
    const prev = this.credSession.get(input.credentialId)
    if (prev && this.sessions.has(prev)) {
      this.sessions.delete(prev)
      this.superseded.add(prev)
      if (this.superseded.size > 256) {
        const first = this.superseded.values().next().value
        if (first) this.superseded.delete(first)
      }
      this.cancelWaitersForSession(prev)
    }
    const sessionId = `fbs_${randomBytes(16).toString('hex')}`
    const maxConcurrency = Math.max(
      1,
      Math.min(this.concurrency, Math.floor(input.maxConcurrency ?? 1)),
    )
    this.sessions.set(sessionId, {
      sessionId,
      credentialId: input.credentialId,
      bridgeVersion: input.bridgeVersion,
      hostnameHash: input.hostnameHash,
      maxConcurrency,
      profiles: input.profiles ?? [],
      lastSeenAt: Date.now(),
      activeJobs: new Set(),
    })
    this.credSession.set(input.credentialId, sessionId)
    await this.store.touchCredential(input.credentialId, input.bridgeVersion, input.hostnameHash)
    this.log.info('flow_bridge_hello', {
      credentialId: input.credentialId,
      sessionId,
      bridgeVersion: input.bridgeVersion,
      maxConcurrency,
    })
    return {
      session_id: sessionId,
      poll_hold_sec: FLOW_LIMITS.poll_hold_sec,
      heartbeat_sec: FLOW_LIMITS.heartbeat_sec,
      max_concurrency: maxConcurrency,
      // An upgraded worker stays serial against a legacy master. Profiles
      // rotate credentials for the CLI; only numbered pool slots scale out.
      ...(this.pool && input.bridgeVersion === POOL_VERSION ? { pool_parallel: true as const } : {}),
      limits: FLOW_LIMITS,
    }
  }

  checkSession(sessionId: string, credentialId?: string): FlowSessionCheck {
    if (this.superseded.has(sessionId)) return 'superseded'
    const sess = this.sessions.get(sessionId)
    if (!sess) return 'unknown'
    if (credentialId && sess.credentialId !== credentialId) return 'unknown'
    sess.lastSeenAt = Date.now()
    return 'ok'
  }

  private nextQueuedForSession(sess: BridgeSession): FlowWireJob | null {
    if (this.stopped || !this.queue.length || sess.activeJobs.size >= sess.maxConcurrency) return null
    // Selection and the dispatched transition are synchronous across all
    // sessions. Unacknowledged jobs already occupy a slot and a user permit.
    const active: LiveJob[] = []
    for (const j of this.jobs.values()) {
      if (j.status === 'dispatched' || j.status === 'running') active.push(j)
    }
    if (active.length >= this.concurrency) return null
    const occupied = this.occupiedSlots(sess.sessionId)
    const singleLaneBusy = sess.bridgeVersion === POOL_VERSION &&
      active.some(j => !j.slot && j.sessionId === sess.sessionId)
    // Round-robin tenants, preserving FIFO within each eligible queue. A
    // single-window pool shouldn't drain a whole batch before serving others.
    if (this.pool?.managed && this.lastServed && this.queue.length > 1) {
      const served = (id: string) => Number(this.jobs.get(id)?.userId === this.lastServed)
      this.queue.sort((a, b) => served(a) - served(b))
    }
    // A reconnect to a legacy worker must not move an owner's pending job to a
    // different Google session. Once managed, never spill back to a private slot.
    for (let i = 0; i < this.queue.length; ) {
      const id = this.queue[i]!
      const pending = this.jobs.get(id)
      if (pending?.status === 'queued') {
        const running = active.filter(j => j.userId === pending.userId && j.spec.kind === pending.spec.kind)
        if (running.length >= USER_RUNNING_PER_KIND) {
          i++
          continue
        }
        const directCli = isDirectFlowCliMode(pending.spec.mode)
        if (!directCli && (this.pool?.managed || this.poolOnly)) pending.pooled = true
        if (!pending.pooled && singleLaneBusy) { i++; continue }
        if (!directCli) {
          if (pending.pooled) {
            const blocked = new Set(occupied)
            for (const s of this.busyCooldownSlots()) blocked.add(s)
            if (pending.rejectedSlot) blocked.add(pending.rejectedSlot)
            const slot = sess.bridgeVersion === POOL_VERSION ? this.pool?.pick(blocked) : undefined
            if (!slot) { i++; continue }
            pending.slot = slot
            pending.epoch = this.pool?.retentionEpoch(slot)
          } else if (this.usesStudioBrowser(pending.userId) &&
                     (!['1.1-studio', POOL_VERSION].includes(sess.bridgeVersion) ||
                      active.some(j => !j.slot && j.userId === pending.userId && !isDirectFlowCliMode(j.spec.mode)))) {
            i++
            continue
          }
        }
      }
      this.queue.splice(i, 1)
      const job = this.jobs.get(id)
      if (!job || job.status !== 'queued') continue
      const nonce = randomBytes(16).toString('hex')
      job.status = 'dispatched'
      this.lastServed = job.userId
      job.nonce = nonce
      job.sessionId = sess.sessionId
      job.credentialId = sess.credentialId
      job.dispatchedAt = Date.now()
      sess.activeJobs.add(job.id)
      void this.store.markDispatched(job.id, sess.credentialId).catch((err) => {
        this.log.warn('flow_mark_dispatched_failed', {
          jobId: job.id,
          error: err instanceof Error ? err.message : String(err),
        })
      })
      this.notifyWaiters(job)
      return this.toWireJob(job, nonce)
    }
    return null
  }

  private toWireJob(job: LiveJob, nonce: string): FlowWireJob {
    const directCli = isDirectFlowCliMode(job.spec.mode)
    return {
      job_id: job.id,
      job_nonce: nonce,
      ...(!directCli && (job.slot || this.usesStudioBrowser(job.userId))
        ? { studio_browser: true as const }
        : {}),
      ...(!directCli && job.slot ? { pool_slot: job.slot } : {}),
      kind: job.spec.kind,
      mode: job.spec.mode,
      model: job.spec.model,
      prompt: job.spec.prompt,
      aspect: job.spec.aspect,
      duration_sec: job.spec.durationSec,
      ...(job.spec.mode === 'svg' ? { embed_svg: job.spec.embedSvg ?? true } : {}),
      max_flow_credits:
        job.spec.kind === 'video'
          ? this.billing.pricing.maxVideoFlowCredits > 0
            ? Math.min(this.billing.pricing.maxVideoFlowCredits, Math.max(1, job.estimatedFlowCredits))
            : Math.max(1, job.estimatedFlowCredits)
          : 0,
      timeout_sec: job.spec.timeoutSec,
      source_refs: job.spec.sources.map((s, idx) => ({
        idx,
        mime: s.mime,
        bytes: s.bytes.length,
        sha256: s.sha256,
        ...(s.role ? { role: s.role } : {}),
      })),
    }
  }

  async poll(sessionId: string, holdMs: number, signal?: AbortSignal): Promise<FlowWireJob | null> {
    const sess = this.sessions.get(sessionId)
    if (!sess) throw new FlowError(400, 'SESSION_UNKNOWN', 'unknown bridge session')
    sess.lastSeenAt = Date.now()

    const immediate = this.nextQueuedForSession(sess)
    if (immediate) return immediate
    if (holdMs <= 0 || this.stopped) return null

    return new Promise<FlowWireJob | null>((resolve) => {
      const cleanup = () => {
        const idx = this.pollWaiters.indexOf(waiter)
        if (idx >= 0) this.pollWaiters.splice(idx, 1)
        clearTimeout(waiter.timer)
      }
      const waiter: PollWaiter = {
        sessionId,
        resolve: (job) => {
          cleanup()
          resolve(job)
        },
        timer: setTimeout(() => {
          cleanup()
          resolve(null)
        }, holdMs),
      }
      if (signal) {
        if (signal.aborted) {
          clearTimeout(waiter.timer)
          resolve(null)
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            cleanup()
            resolve(null)
          },
          { once: true },
        )
      }
      this.pollWaiters.push(waiter)
    })
  }

  undeliverable(jobId: string, nonce: string): void {
    const job = this.jobs.get(jobId)
    if (!job || job.nonce !== nonce || job.status !== 'dispatched') return
    if (job.sessionId) this.sessions.get(job.sessionId)?.activeJobs.delete(job.id)
    job.status = 'queued'
    job.nonce = null
    job.sessionId = null
    job.dispatchedAt = null
    this.queue.unshift(job.id)
    this.dispatchQueued()
  }

  private cancelWaitersForSession(sessionId: string): void {
    for (let i = this.pollWaiters.length - 1; i >= 0; i--) {
      if (this.pollWaiters[i].sessionId === sessionId) {
        const w = this.pollWaiters.splice(i, 1)[0]
        clearTimeout(w.timer)
        w.resolve(null)
      }
    }
  }

  private dispatchQueued(): void {
    if (this.queue.length === 0 || this.pollWaiters.length === 0) return
    for (let i = 0; i < this.pollWaiters.length; ) {
      const w = this.pollWaiters[i]
      const sess = this.sessions.get(w.sessionId)
      if (!sess) {
        this.pollWaiters.splice(i, 1)
        clearTimeout(w.timer)
        w.resolve(null)
        continue
      }
      const next = this.nextQueuedForSession(sess)
      if (next) {
        w.resolve(next)
      } else {
        i++
      }
      if (this.queue.length === 0) break
    }
  }

  requireAssignment(jobId: string, nonce: string, sessionId: string): LiveJob {
    const job = this.jobs.get(jobId)
    if (!job || job.nonce !== nonce || job.sessionId !== sessionId) {
      throw new FlowError(410, 'JOB_GONE', 'job is no longer assigned to this bridge session')
    }
    if (job.status !== 'dispatched' && job.status !== 'running') {
      throw new FlowError(410, 'JOB_GONE', `job already finished (${job.status})`)
    }
    return job
  }

  sourceFor(jobId: string, nonce: string, sessionId: string, idx: number) {
    const job = this.requireAssignment(jobId, nonce, sessionId)
    const src = job.spec.sources[idx]
    if (!src) throw new FlowError(404, 'SOURCE_NOT_FOUND', `source ${idx} not found`)
    return src
  }

  async heartbeat(jobId: string, nonce: string, sessionId: string): Promise<{ cancel: boolean }> {
    const job = this.jobs.get(jobId)
    if (!job || job.nonce !== nonce || job.sessionId !== sessionId) {
      return { cancel: true }
    }
    const sess = this.sessions.get(sessionId)
    if (sess) sess.lastSeenAt = Date.now()

    if (job.status === 'cancelled') return { cancel: true }
    if (job.status !== 'dispatched' && job.status !== 'running') return { cancel: true }

    job.lastHeartbeatAt = Date.now()
    if (job.status === 'dispatched') {
      // The worker acknowledges only after it owns the physical slot.
      if (job.slot) this.draining.delete(job.slot)
      job.status = 'running'
      job.startedAt = Date.now()
      if (job.credentialId) {
        await this.store.markRunning(job.id, job.credentialId)
      }
      this.notifyWaiters(job)
    }
    return { cancel: false }
  }

  async putChunk(
    jobId: string,
    nonce: string,
    sessionId: string,
    fileIdx: number,
    chunkIdx: number,
    data: Buffer,
    expectedSha256: string,
  ): Promise<void> {
    const job = this.requireAssignment(jobId, nonce, sessionId)
    if (fileIdx < 0 || fileIdx >= FLOW_LIMITS.max_result_files) {
      throw new FlowError(400, 'FLOW_INVALID_CHUNK', 'file index out of range')
    }
    if (chunkIdx < 0 || chunkIdx > 128) {
      throw new FlowError(400, 'FLOW_INVALID_CHUNK', 'chunk index out of range')
    }
    if (data.length === 0 || data.length > FLOW_LIMITS.chunk_max_bytes) {
      throw new FlowError(400, 'FLOW_INVALID_CHUNK', 'chunk size out of range')
    }
    const actualSha = sha256Hex(data)
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw new FlowError(400, 'FLOW_CHUNK_CORRUPT', 'chunk sha256 mismatch')
    }
    let fileChunks = job.chunks.get(fileIdx)
    if (!fileChunks) {
      fileChunks = new Map()
      job.chunks.set(fileIdx, fileChunks)
    }
    fileChunks.set(chunkIdx, data)
    job.lastHeartbeatAt = Date.now()
  }

  async result(jobId: string, sessionId: string, body: FlowResultBody): Promise<void> {
    const job = this.requireAssignment(jobId, body.job_nonce, sessionId)
    const sess = this.sessions.get(sessionId)
    if (sess) sess.lastSeenAt = Date.now()

    const project = body.flow_project_id
    const rawMediaId = body.flow_media_ids?.[0]
    const seal = body.ok===true ? body.project_seal : undefined
    const empty = body.ok===false && body.error_code==='FLOW_STUDIO_BROWSER_SETUP' ? body.empty_seal : undefined
    let restore: (() => Promise<void>) | undefined
    if (job.slot) {
      const setupHint = body.upstream_error_code
      // Never expose service project identifiers or upstream diagnostics to a tenant.
      body = { ...body, flow_project_id: null, flow_media_ids: [], upstream_error_code: undefined }
      if (!body.ok) {
        const issue = body.error_code ?? ''
        if (issue === 'FLOW_STUDIO_BROWSER_BUSY') {
          const now = Date.now()
          const prev = this.busyStrikes.get(job.slot)
          const count = prev && now - prev.lastAt < BUSY_STRIKE_WINDOW_MS ? prev.count + 1 : 1
          if (count < BUSY_QUARANTINE_THRESHOLD) {
            const cooldownMs = this.busyBackoffBaseMs * count
            this.busyStrikes.set(job.slot, { count, lastAt: now, cooldownUntil: now + cooldownMs })
            this.log.warn('flow_pool_busy_backoff', { slot: job.slot, count, cooldownMs })
          } else {
            this.busyStrikes.delete(job.slot)
            try { restore = this.holdSlot(job.slot, issue) }
            catch { this.log.error('flow_pool_state_write_failed', { slot: job.slot }) }
          }
        } else if (issue === 'FLOW_STUDIO_BROWSER_LOGIN' || issue === 'FLOW_STUDIO_BROWSER_UNCERTAIN' ||
            issue === 'FLOW_CLI_EXIT_46') {
          this.busyStrikes.delete(job.slot)
          try { restore = this.holdSlot(job.slot, issue) }
          catch { this.log.error('flow_pool_state_write_failed', { slot: job.slot }) }
        }
        // BUSY is reported only before the paid click. A known clean *different*
        // account can take the original job, without a second billable identity.
        // Never switch accounts for SETUP, policy gates or ambiguous submissions.
        if (issue === 'FLOW_STUDIO_BROWSER_BUSY' && !job.rejectedSlot && !this.stopped &&
            job.chunks.size === 0 && Date.now() - job.queuedAt < this.queueWaitMs &&
            this.pool?.list(this.occupiedSlots()).some(m => m.slot !== job.slot && m.status === 'active')) {
          const rejected = job.slot
          job.rejectedSlot = rejected
          delete job.slot
          delete job.epoch
          sess?.activeJobs.delete(job.id)
          job.status = 'queued'
          job.nonce = job.sessionId = job.credentialId = null
          job.dispatchedAt = job.startedAt = job.lastHeartbeatAt = null
          this.queue.unshift(job.id)
          this.notifyWaiters(job)
          this.dispatchQueued()
          this.log.info('flow_pool_busy_handoff', { slot: rejected })
          if (restore) void restore().catch(() => this.log.warn('flow_busy_recheck_held', { slot: rejected }))
          return
        }
        // Only sanitized categories can reach the canvas. SETUP is a failed
        // pre-submit check, not evidence of an expired service account.
        switch (issue) {
          case 'FLOW_STUDIO_BROWSER_SETUP': body.error_code = poolPreflightCode(setupHint); break
          case 'FLOW_STUDIO_BROWSER_LOGIN': body.error_code = 'FLOW_POOL_LOGIN'; break
          case 'FLOW_STUDIO_BROWSER_BUSY': body.error_code = 'FLOW_POOL_BUSY'; break
          case 'FLOW_CLI_EXIT_46': body.error_code = 'FLOW_POOL_CONSENT'; break
          case 'FLOW_STUDIO_BROWSER_UNCERTAIN': body.error_code = 'FLOW_POOL_UNCERTAIN'; break
          default: body.error_code = 'FLOW_POOL_UNAVAILABLE'
        }
      }
    }
    if (!body.ok) {
      const code = (body.error_code ?? 'FLOW_FAILED').trim() || 'FLOW_FAILED'
      const upstream = body.upstream_error_code?.trim() || null
      await this.terminateJob(job, 'failed', code, upstream)
      if(empty)await this.rememberProject(job,project,empty)
      if (restore) void restore().catch(() => this.log.warn('flow_busy_recheck_held', { slot: job.slot }))
      return
    }

    const declared = body.files ?? []
    if (declared.length === 0 || declared.length > FLOW_LIMITS.max_result_files) {
      await this.terminateJob(job, 'failed', 'FLOW_RESULT_INVALID', 'missing result files')
      return
    }

    // Reassemble uploaded chunks, verify SHA-256 and magic-number MIME, write to stateRoot.
    const writtenPaths: string[] = []
    const records: FlowFileRecord[] = []
    const jobDir = join(this.stateRoot, 'files', job.id)
    await mkdir(jobDir, { recursive: true })

    try {
      for (const spec of declared) {
        const chunkMap = job.chunks.get(spec.idx)
        if (!chunkMap || chunkMap.size !== spec.chunks) {
          throw new FlowError(400, 'FLOW_RESULT_INCOMPLETE', `missing chunks for file ${spec.idx}`)
        }
        const parts: Buffer[] = []
        let total = 0
        for (let c = 0; c < spec.chunks; c++) {
          const buf = chunkMap.get(c)
          if (!buf) {
            throw new FlowError(400, 'FLOW_RESULT_INCOMPLETE', `missing chunk ${c} for file ${spec.idx}`)
          }
          total += buf.length
          if (total > FLOW_LIMITS.result_max_bytes) {
            throw new FlowError(400, 'FLOW_RESULT_TOO_LARGE', 'result file exceeds max size')
          }
          parts.push(buf)
        }
        const full = Buffer.concat(parts, total)
        if (full.length !== spec.bytes || sha256Hex(full) !== spec.sha256.toLowerCase()) {
          throw new FlowError(400, 'FLOW_RESULT_CORRUPT', `file ${spec.idx} checksum mismatch`)
        }
        const detectedMime = sniffFlowMime(full)
        if (!detectedMime) {
          throw new FlowError(400, 'FLOW_RESULT_CORRUPT', `file ${spec.idx} unrecognized media format`)
        }
        if (job.spec.kind === 'image' && !detectedMime.startsWith('image/')) {
          throw new FlowError(400, 'FLOW_RESULT_CORRUPT', `expected image, got ${detectedMime}`)
        }
        if (job.spec.kind === 'video' && !detectedMime.startsWith('video/')) {
          throw new FlowError(400, 'FLOW_RESULT_CORRUPT', `expected video, got ${detectedMime}`)
        }
        if (detectedMime === 'image/svg+xml') {
          if (job.spec.kind !== 'image' || job.spec.mode !== 'svg') {
            throw new FlowError(400, 'FLOW_RESULT_CORRUPT', 'SVG output is only allowed for svg mode')
          }
          const check = validateSanitizedSvg(full)
          if (!check.ok) {
            throw new FlowError(400, 'FLOW_RESULT_CORRUPT', `unsafe SVG output: ${check.reason}`)
          }
        }
        const ext = flowMimeExt(detectedMime)
        const tmpPath = join(jobDir, `file_${spec.idx}.${ext}.tmp`)
        const finalPath = join(jobDir, `file_${spec.idx}.${ext}`)
        const fh = await open(tmpPath, 'w', 0o600)
        try {
          await fh.writeFile(full)
          await fh.sync()
        } finally {
          await fh.close()
        }
        await rename(tmpPath, finalPath)
        writtenPaths.push(finalPath)
        const cleanName =
          typeof spec.name === 'string'
            ? spec.name
                .replace(/\\/g, '/')
                .split('/')
                .pop()
                ?.replace(/[^A-Za-z0-9._-]+/g, '_')
                .replace(/^[._]+|[._]+$/g, '')
                .slice(0, 128) || undefined
            : undefined
        const cleanLayerIdx =
          typeof spec.layer_index === 'number' &&
          Number.isInteger(spec.layer_index) &&
          spec.layer_index >= 0 &&
          spec.layer_index < FLOW_LIMITS.max_result_files
            ? spec.layer_index
            : undefined
        records.push({
          mime: detectedMime,
          bytes: full.length,
          sha256: spec.sha256.toLowerCase(),
          ...(cleanName ? { name: cleanName } : {}),
          ...(cleanLayerIdx !== undefined ? { layer_index: cleanLayerIdx } : {}),
        })
      }
    } catch (err) {
      await rm(jobDir, { recursive: true, force: true }).catch((rmErr) => {
        this.log.warn('flow_cleanup_failed', {
          jobId: job.id,
          error: rmErr instanceof Error ? rmErr.message : String(rmErr),
        })
      })
      const code = err instanceof FlowError ? err.code : 'FLOW_RESULT_CORRUPT'
      await this.terminateJob(job, 'failed', code, err instanceof Error ? err.message : String(err))
      if (err instanceof FlowError) throw err
      return
    }

    // Atomic settlement: marks DB row `succeeded` + debits 1 Flow credit = 10 platform credits (or 10/image).
    let settled: FlowSettleResult
    try {
      settled = await this.billing.settle({
        jobId: job.id,
        userId: job.userId,
        kind: job.spec.kind,
        mode: job.spec.mode,
        model: job.spec.model,
        durationSec: job.spec.durationSec,
        reportedFlowCredits: body.flow_credits ?? null,
        estimatedFlowCredits: job.estimatedFlowCredits,
        files: records,
        flowMediaIds: body.flow_media_ids ?? [],
        flowProjectId: body.flow_project_id ?? null,
      })
    } catch (err) {
      // Reconcile committed billing state before touching paid output files.
      // Only delete staged media when DB proves the job was NOT charged/committed.
      const outcome = await this.billing.outcome(job.id).catch(() => null)
      if (outcome?.charged) {
        settled = {
          flowCredits: body.flow_credits ?? job.estimatedFlowCredits,
          costCredits: outcome.costCredits ?? 0n,
          debitedCredits: outcome.debitedCredits,
          ledgerId: null,
          clamped: false,
        }
      } else {
        if (outcome && !outcome.charged) {
          await rm(jobDir, { recursive: true, force: true }).catch((rmErr) => {
            this.log.warn('flow_cleanup_failed', {
              jobId: job.id,
              error: rmErr instanceof Error ? rmErr.message : String(rmErr),
            })
          })
        } else {
          this.log.warn('flow_settle_outcome_unknown_files_preserved', {
            jobId: job.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        const code = err instanceof FlowError ? err.code : 'FLOW_SETTLE_FAILED'
        const detail = err instanceof Error ? err.message : String(err)
        const releaseInMemory = () => {
          if (job.sessionId) this.sessions.get(job.sessionId)?.activeJobs.delete(job.id)
          job.status = 'failed'
          job.errorCode = code
          job.upstreamErrorCode = detail
          job.finishedAt = Date.now()
          job.chunks.clear()
          this.notifyWaiters(job)
          this.dispatchQueued()
        }
        if (outcome && !outcome.charged) {
          try {
            await this.terminateJob(job, 'failed', code, detail)
          } catch {
            releaseInMemory()
          }
        } else {
          releaseInMemory()
        }
        throw err
      }
    }

    if (job.sessionId) this.sessions.get(job.sessionId)?.activeJobs.delete(job.id)
    if (job.slot) this.busyStrikes.delete(job.slot)
    job.status = 'succeeded'
    job.files = records
    job.filePaths = writtenPaths
    job.flowMediaIds = body.flow_media_ids ?? []
    job.flowProjectId = body.flow_project_id ?? null
    job.flowCredits = settled.flowCredits
    job.costCredits = settled.costCredits
    job.debitedCredits = settled.debitedCredits
    job.finishedAt = Date.now()
    job.chunks.clear()
    if (
      this.upscaleOrigins &&
      records.length === 1 &&
      writtenPaths[0] &&
      records[0] &&
      job.slot &&
      job.epoch &&
      job.pooled &&
      project &&
      !isDirectFlowCliMode(job.spec.mode) &&
      (seal || rawMediaId)
    ) {
      await this.upscaleOrigins.record({
        jobId: job.id,
        userId: job.userId,
        slot: job.slot,
        epoch: job.epoch,
        kind: job.spec.kind,
        project,
        ...(seal ? { seal } : {}),
        count: 1 + job.spec.sources.length,
        ...(rawMediaId ? { mediaId: rawMediaId } : {}),
        durationSec: job.spec.durationSec,
      }).catch((err) =>
        this.log.warn('flow_upscale_origin_record_failed', {
          jobId: job.id,
          slot: job.slot,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
    }
    this.notifyWaiters(job)
    this.dispatchQueued()
    if (records.length===1 && writtenPaths[0] && records[0] && seal) {
      await this.rememberProject(job,project,seal,{path:writtenPaths[0],sha:records[0].sha256})
    }
  }

  // ---------------------------------------------------------------------------
  // Container / Media Studio-facing lifecycle
  // ---------------------------------------------------------------------------

  async submit(
    userId: string,
    containerId: string | null,
    spec: FlowSubmission,
    opts?: { jobId?: string },
  ): Promise<string> {
    if (!this.isAllowed(userId)) {
      throw new FlowError(403, 'FLOW_NOT_ENABLED', 'Google Flow is not enabled for this account')
    }
    // Serialize the short read/check/insert only, not generation. Concurrent
    // requests from the same tenant must see one another's open credit, quota
    // and deterministic job ID; unrelated users need not wait for their I/O.
    const previous = this.admissions.get(userId)
    // Each waiting caller can hold several large source images.
    if (previous && this.waitingAdmissions >= this.queueMax) {
      throw new FlowError(429, 'FLOW_BUSY', 'Google Flow queue is full; retry shortly', true)
    }
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    this.admissions.set(userId, current)
    try {
      if (previous) {
        this.waitingAdmissions++
        await previous // the gate only resolves, including on admission failure
        this.waitingAdmissions--
      }
      return await this.admit(userId, containerId, spec, opts)
    } finally {
      if (this.admissions.get(userId) === current) this.admissions.delete(userId)
      release()
    }
  }

  private async admit(
    userId: string,
    containerId: string | null,
    spec: FlowSubmission,
    opts?: { jobId?: string },
  ): Promise<string> {
    if (this.stopped) throw new FlowError(503, 'FLOW_BRIDGE_OFFLINE', 'Google Flow bridge is offline', true)
    const directCli = isDirectFlowCliMode(spec.mode)
    if (!directCli && this.poolOnly && !this.pool?.managed) {
      throw new FlowError(
        503,
        'FLOW_POOL_PAUSED',
        'Google Flow 服务池尚未启用任何账号，请在后台「服务池 → Google Flow」接入并启用服务账号',
      )
    }
    const pooled = !directCli && this.pool?.managed === true
    if (pooled && !this.bridgeOnline()) {
      throw new FlowError(503, 'FLOW_POOL_UNAVAILABLE', 'Google Flow 暂不可用，请联系管理员')
    }
    if (directCli ? !this.hasAnyActiveSession() : !this.bridgeOnline()) {
      throw new FlowError(503, 'FLOW_BRIDGE_OFFLINE', 'Google Flow bridge is offline', true)
    }

    // Idempotent return when deterministic jobId already exists for this user.
    if (opts?.jobId) {
      const existing = this.jobs.get(opts.jobId)
      if (existing && existing.userId === userId) return existing.id
      const fromDb = await this.store.findJob(userId, opts.jobId)
      if (fromDb) return fromDb.id
    }

    if (!directCli && !pooled && this.usesStudioBrowser(userId) && !this.studioBrowserOnline(userId)) {
      throw new FlowError(503, 'FLOW_STUDIO_BROWSER_OFFLINE', 'Studio browser worker is offline')
    }
    const quote = this.billing.quote({
      kind: spec.kind,
      model: spec.model,
      durationSec: spec.durationSec,
    })
    if (
      spec.kind === 'video' &&
      this.billing.pricing.maxVideoFlowCredits > 0 &&
      quote.estimatedFlowCredits > this.billing.pricing.maxVideoFlowCredits
    ) {
      throw new FlowError(
        400,
        'FLOW_QUOTE_EXCEEDS_CAP',
        `estimated Flow credits (${quote.estimatedFlowCredits}) exceeds limit (${this.billing.pricing.maxVideoFlowCredits})`,
      )
    }

    // Per-user inflight cap + site queue cap.
    let userInflight = 0
    for (const j of this.jobs.values()) {
      if (
        j.userId === userId &&
        (j.status === 'queued' || j.status === 'dispatched' || j.status === 'running')
      ) {
        userInflight++
      }
    }
    if (userInflight >= this.userInflightMax) {
      throw new FlowError(429, 'FLOW_BUSY', 'too many in-flight Flow jobs for this account', true)
    }
    if (this.queue.length >= this.queueMax) {
      throw new FlowError(429, 'FLOW_BUSY', 'Google Flow queue is full; retry shortly', true)
    }

    // Per-user hourly/daily quota check (0 = unlimited).
    const hourCap = spec.kind === 'image' ? this.quotas.imagePerHour : this.quotas.videoPerHour
    const dayCap = spec.kind === 'image' ? this.quotas.imagePerDay : this.quotas.videoPerDay
    if (hourCap > 0 || dayCap > 0) {
      const recent = await this.store.countRecent(userId, spec.kind)
      if (hourCap > 0 && recent.hour >= hourCap) {
        throw new FlowError(429, 'FLOW_QUOTA_HOURLY', `hourly Flow ${spec.kind} quota reached (${hourCap})`, true)
      }
      if (dayCap > 0 && recent.day >= dayCap) {
        throw new FlowError(429, 'FLOW_QUOTA_DAILY', `daily Flow ${spec.kind} quota reached (${dayCap})`, false)
      }
    }

    // Spendable balance check (this quote + open jobs). Nothing is held upfront.
    const open = await this.store.openCredits(userId)
    await this.billing.ensureBalance(userId, open + quote.estimatedPlatformCredits)

    const id = opts?.jobId ?? `fj_${randomUUID()}`
    // Other users may have filled the site queue while quota/balance was
    // checked. Reserve this position before yielding to the insert.
    if (this.queue.length + this.inserting >= this.queueMax) {
      throw new FlowError(429, 'FLOW_BUSY', 'Google Flow queue is full; retry shortly', true)
    }
    this.inserting++
    try {
      await this.store.insertJob({
        id,
        userId,
        containerId,
        sessionKey: spec.sessionKey ?? null,
        kind: spec.kind,
        mode: spec.mode,
        model: spec.model,
        aspect: spec.aspect,
        durationSec: spec.durationSec,
        promptSha256: sha256Hex(spec.prompt),
        sourceCount: spec.sources.length,
        priceCredits: quote.estimatedPlatformCredits,
      })
    } finally {
      this.inserting--
    }

    const live: LiveJob = {
      pooled,
      id,
      userId,
      containerId,
      spec,
      estimatedFlowCredits: quote.estimatedFlowCredits,
      priceCredits: quote.estimatedPlatformCredits,
      status: 'queued',
      nonce: null,
      sessionId: null,
      credentialId: null,
      queuedAt: Date.now(),
      dispatchedAt: null,
      startedAt: null,
      lastHeartbeatAt: null,
      finishedAt: null,
      errorCode: null,
      upstreamErrorCode: null,
      files: [],
      filePaths: [],
      flowMediaIds: [],
      flowProjectId: null,
      flowCredits: null,
      costCredits: null,
      debitedCredits: null,
      chunks: new Map(),
      waiters: new Set(),
    }
    this.jobs.set(id, live)
    if (this.stopped) {
      await this.terminateJob(live, 'failed', 'FLOW_MASTER_RESTARTED', null)
      return id
    }
    this.queue.push(id)
    this.dispatchQueued()
    return id
  }

  async view(userId: string, jobId: string, waitMs: number): Promise<FlowJobView | null> {
    const live = this.jobs.get(jobId)
    if (live) {
      if (live.userId !== userId) return null
      if (
        waitMs > 0 &&
        (live.status === 'queued' || live.status === 'dispatched' || live.status === 'running')
      ) {
        const startStatus = live.status
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            live.waiters.delete(onChange)
            resolve()
          }
          const onChange = () => {
            if (live.status !== startStatus) done()
          }
          const timer = setTimeout(done, waitMs)
          live.waiters.add(onChange)
        })
      }
      return this.toJobView(live)
    }

    const fromDb = await this.store.findJob(userId, jobId)
    if (!fromDb) return null
    return {
      job_id: fromDb.id,
      kind: fromDb.kind,
      mode: fromDb.mode,
      model: fromDb.model,
      aspect: fromDb.aspect,
      duration_sec: fromDb.durationSec,
      status: fromDb.status,
      queue_position: null,
      queue_depth: this.queue.length,
      error_code: fromDb.errorCode,
      upstream_error_code: fromDb.upstreamErrorCode,
      files: (fromDb.files ?? []).map((f, idx) => ({ idx, ...f })),
      flow_media_ids: fromDb.flowMediaIds ?? [],
      flow_project_id: fromDb.flowProjectId,
      flow_credits: fromDb.flowCredits,
      price_credits: fromDb.priceCredits !== null ? Number(fromDb.priceCredits) : null,
      cost_credits: fromDb.costCredits !== null ? Number(fromDb.costCredits) : null,
      debited_credits: fromDb.debitedCredits !== null ? Number(fromDb.debitedCredits) : null,
    }
  }

  async cancel(userId: string, jobId: string): Promise<FlowJobView | null> {
    const live = this.jobs.get(jobId)
    if (!live || live.userId !== userId) return null
    if (live.status === 'queued' || live.status === 'dispatched' || live.status === 'running') {
      await this.terminateJob(live, 'cancelled', 'FLOW_CANCELLED', null)
    }
    return this.toJobView(live)
  }

  async fileFor(
    userId: string,
    jobId: string,
    idx: number,
  ): Promise<{ path: string; file: FlowFileRecord } | null> {
    const live = this.jobs.get(jobId)
    if (live) {
      if (live.userId !== userId || live.status !== 'succeeded') return null
      const file = live.files[idx]
      const filePath = live.filePaths[idx]
      if (!file || !filePath) return null
      return { path: filePath, file }
    }
    const fromDb = await this.store.findJob(userId, jobId)
    if (!fromDb || fromDb.status !== 'succeeded' || !fromDb.files?.[idx]) return null
    const file = fromDb.files[idx]
    const ext = flowMimeExt(file.mime)
    const filePath = join(this.stateRoot, 'files', jobId, `file_${idx}.${ext}`)
    try {
      await stat(filePath)
      return { path: filePath, file }
    } catch {
      return null
    }
  }

  private toJobView(job: LiveJob): FlowJobView {
    const qPos = job.status === 'queued' ? this.queue.indexOf(job.id) + 1 : null
    return {
      job_id: job.id,
      kind: job.spec.kind,
      mode: job.spec.mode,
      model: job.spec.model,
      aspect: job.spec.aspect,
      duration_sec: job.spec.durationSec,
      status: job.status,
      queue_position: qPos && qPos > 0 ? qPos : null,
      queue_depth: this.queue.length,
      error_code: job.errorCode,
      upstream_error_code: job.upstreamErrorCode,
      files: job.files.map((f, idx) => ({ idx, ...f })),
      flow_media_ids: job.flowMediaIds,
      flow_project_id: job.flowProjectId,
      flow_credits: job.flowCredits,
      price_credits: Number(job.priceCredits),
      cost_credits: job.costCredits !== null ? Number(job.costCredits) : null,
      debited_credits: job.debitedCredits !== null ? Number(job.debitedCredits) : null,
    }
  }

  private notifyWaiters(job: LiveJob): void {
    // Terminal metadata lives for two hours. Keep counts for delivery/cleanup
    // receipts but drop source buffers and prompts, without mutating a shared
    // submission. A pre-submit handoff is still queued and needs its inputs.
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
      job.spec = {
        ...job.spec,
        prompt: '',
        sources: job.spec.sources.map(source => ({ ...source, bytes: Buffer.alloc(0) })),
      }
    }
    for (const fn of [...job.waiters]) fn()
  }

  private async terminateJob(
    job: LiveJob,
    status: 'failed' | 'cancelled',
    errorCode: string,
    upstreamErrorCode: string | null,
  ): Promise<void> {
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') return
    if (job.status === 'running' && job.slot && job.sessionId &&
        (status === 'cancelled' || errorCode === 'FLOW_BRIDGE_LOST' || errorCode === 'FLOW_TIMEOUT')) {
      this.draining.set(job.slot, { sessionId: job.sessionId, until: Date.now() + HEARTBEAT_TIMEOUT_MS })
    }
    const qIdx = this.queue.indexOf(job.id)
    if (qIdx >= 0) this.queue.splice(qIdx, 1)
    if (job.sessionId) this.sessions.get(job.sessionId)?.activeJobs.delete(job.id)
    job.status = status
    job.errorCode = errorCode
    job.upstreamErrorCode = upstreamErrorCode
    job.finishedAt = Date.now()
    job.chunks.clear()
    await this.store.finishJob(job.id, {
      status,
      errorCode,
      upstreamErrorCode,
      files: null,
      flowMediaIds: null,
      flowProjectId: null,
      flowCredits: null,
    })
    this.notifyWaiters(job)
    this.dispatchQueued()
  }

  async tick(): Promise<void> {
    const now = Date.now()

    for (const [sid, sess] of this.sessions) {
      if (now - sess.lastSeenAt > SESSION_STALE_MS) {
        this.sessions.delete(sid)
        this.cancelWaitersForSession(sid)
      }
    }

    for (const job of this.jobs.values()) {
      if (job.status === 'queued' && job.pooled && !this.pool?.online && now >= this.busyGraceUntil) {
        await this.terminateJob(job, 'failed', 'FLOW_POOL_UNAVAILABLE', null)
      } else if (job.status === 'queued' && now - job.queuedAt > this.queueWaitMs) {
        await this.terminateJob(job, 'failed', 'FLOW_BUSY', 'queue wait timeout exceeded')
      } else if (
        job.status === 'dispatched' &&
        job.dispatchedAt &&
        now - job.dispatchedAt > DISPATCH_ACK_TIMEOUT_MS
      ) {
        if (job.sessionId) this.sessions.get(job.sessionId)?.activeJobs.delete(job.id)
        job.status = 'queued'
        job.nonce = null
        job.sessionId = null
        job.dispatchedAt = null
        this.queue.unshift(job.id)
      } else if (job.status === 'running') {
        const last = job.lastHeartbeatAt ?? job.startedAt ?? now
        if (now - last > HEARTBEAT_TIMEOUT_MS) {
          await this.terminateJob(job, 'failed', 'FLOW_BRIDGE_LOST', 'bridge heartbeat lost')
        } else if (job.startedAt && now - job.startedAt > (job.spec.timeoutSec + 60) * 1000) {
          await this.terminateJob(job, 'failed', 'FLOW_TIMEOUT', 'job execution timed out')
        }
      } else if (
        (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') &&
        job.finishedAt &&
        now - job.finishedAt > RESULT_RETENTION_MS
      ) {
        this.jobs.delete(job.id)
      }
    }

    this.dispatchQueued()
    const pool=this.pool
    if (pool?.managed && !this.stopped && this.retention && this.poolWorkerOnline()) {
      void this.retention.tick(r=>{
        if (this.stopped || this.queue.length || !this.poolWorkerOnline())return 'skip'
        const row=pool.list(this.occupiedSlots()).find(m=>m.slot===r.slot)
        if (!row || row.checkedAt!==r.epoch)return 'hold'
        return row.status!=='active' || row.busy || row.musicBusy ||
          (r.target.kind==='music' && !row.music) ? 'skip' : 'ready'
      },r=>pool.claimCleanup(r.slot,r.epoch),now)
        .catch(()=>this.log.warn('flow_retention_unavailable',{}))
    }
  }
}
