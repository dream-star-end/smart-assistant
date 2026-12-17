/**
 * Process-level single-slot standby prewarm pool for UID-local `RemoteToolHost` (`--standby`).
 * Lives in `rt-exec-env` (rank 0): 100% async FS, zero `syncIo`, zero `emptyCatch`, zero `R3-env`.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { isDesktopExecEnvEnabled } from './desktopNodeToolHost.js'
import type { Cc5HostProfile } from './remoteToolCatalog.js'
import {
  DEFAULT_TOOLHOST_SUPERVISOR_PATH,
  type PreboundStandbyToolHost,
  RemoteToolHost,
  type RemoteToolHostOptions,
  buildToolHostChildEnv,
  computeStandbyEnvOverrides,
  observeSupervisorExit,
  verifyStoppedProofFileAsync,
} from './remoteToolHost.js'
import { privateDirAsync, syncDirAsync } from './remoteToolPrimitives.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.remote_tool_host_pool', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const STANDBY_READY_METHOD = 'openclaude/standby_ready'
const DEFAULT_READY_TIMEOUT_MS = reg('gateway.remote_tool_host_pool.default_ready_timeout_ms', 60_000, 'ms', 'Standby tool host prewarm readiness wait timeout')
const DEFAULT_CLAIM_WAIT_MS = 15_000
const DEFAULT_STOP_TIMEOUT_MS = reg('gateway.remote_tool_host_pool.default_stop_timeout_ms', 4_000, 'ms', 'Graceful stop wait timeout before SIGKILL on standby tool host')
const MAX_READY_LINE_BYTES = reg('gateway.remote_tool_host_pool.max_ready_line_bytes', 64 * 1024, 'bytes', 'Maximum standby_ready NDJSON handshake line size', 'L0_physical')
const MAX_STANDBY_ENV_OVERRIDE_KEYS = reg('gateway.remote_tool_host_pool.max_standby_env_override_keys', 128, 'keys', 'Maximum sanitized env override keys accepted on standby claim', 'L1_protocol')

const STANDBY_CREDENTIAL_ENV_RE =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|COOKIE|SESSION_TOKEN|BEARER|CREDENTIAL)(?:$|_)|^(?:ANTHROPIC|CLAUDE_CODE_OAUTH|OPENAI|GEMINI|GOOGLE|GROK|XAI|DEEPSEEK|OPENCLAUDE_V3_CONTAINER_TOKEN|OPENCLAUDE_TOOL_BROKER_|OC_TOOL_BROKER_)/i

export interface StandbyPrewarmOptions {
  readonly maxInputBytes?: number
  readonly maxResultBytes?: number
  readonly supervisorPath?: string
}

export interface StandbyRemoteToolHostPoolOptions {
  readonly disabled?: boolean
  readonly readyTimeoutMs?: number
  readonly claimWaitMs?: number
  readonly supervisorPath?: string
  readonly spawnProcess?: typeof spawn
  readonly replenishDelayMs?: number
}

export interface ClaimToolHostInput {
  readonly executionRoot: string
  readonly driverId: string
  readonly profile: Cc5HostProfile
  readonly env: NodeJS.ProcessEnv
  readonly onPermission?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>
  readonly options?: RemoteToolHostOptions
  readonly baseEnvForReplenish?: NodeJS.ProcessEnv
}

export interface ClaimedToolHost {
  readonly host: RemoteToolHost
  readonly root: string
  readonly lifecycleId: string
  readonly fromStandby: boolean
}

export function buildStandbyBaseEnv(
  baseEnv: NodeJS.ProcessEnv = {},
  options?: StandbyPrewarmOptions,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (STANDBY_CREDENTIAL_ENV_RE.test(key)) continue
    sanitized[key] = value
  }
  return buildToolHostChildEnv({
    ...sanitized,
    IS_SANDBOX: '1',
    CLAUDE_CODE_DISABLE_CRON: '1',
    ...(options?.maxInputBytes !== undefined
      ? { OC_CC5_TOOL_INPUT_MAX_BYTES: String(options.maxInputBytes) }
      : {}),
    ...(options?.maxResultBytes !== undefined
      ? { OC_CC5_TOOL_RESULT_MAX_BYTES: String(options.maxResultBytes) }
      : {}),
  })
}

function buildEffectiveTargetEnv(
  environment: NodeJS.ProcessEnv | undefined,
  options: RemoteToolHostOptions | undefined,
): NodeJS.ProcessEnv {
  const base = environment ?? {}
  if (options?.maxInputBytes === undefined && options?.maxResultBytes === undefined) {
    return buildToolHostChildEnv(base)
  }
  return buildToolHostChildEnv({
    ...base,
    ...(options.maxInputBytes !== undefined
      ? { OC_CC5_TOOL_INPUT_MAX_BYTES: String(options.maxInputBytes) }
      : {}),
    ...(options.maxResultBytes !== undefined
      ? { OC_CC5_TOOL_RESULT_MAX_BYTES: String(options.maxResultBytes) }
      : {}),
  })
}

interface StandbySlot {
  readonly executionRoot: string
  readonly supervisorPath: string
  readonly root: string
  readonly lifecycleId: string
  readonly standbyEnv: NodeJS.ProcessEnv
  state: 'warming' | 'ready' | 'failed' | 'disposed'
  claimed: boolean
  child?: ChildProcessWithoutNullStreams
  exited?: PreboundStandbyToolHost['exited']
  leftoverStdout: string
  detachIdleWatchers?: () => void
  readonly readyPromise: Promise<boolean>
}

async function stopUnclaimedSlot(slot: StandbySlot): Promise<void> {
  slot.detachIdleWatchers?.()
  slot.detachIdleWatchers = undefined
  slot.state = 'disposed'
  const child = slot.child
  const exited = slot.exited
  if (child && exited) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const status = await Promise.race([
      exited,
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        timer = setTimeout(() => resolve({ code: null, signal: 'SIGKILL' }), DEFAULT_STOP_TIMEOUT_MS)
        timer.unref?.()
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (status.code === 0 && !status.signal) {
      // best-effort: stopped-proof verification on cleanup is advisory before rm
      await verifyStoppedProofFileAsync(slot.root, slot.lifecycleId, child.pid).catch(() => {})
    } else if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }
  // best-effort: standby slot directory may already be removed during cleanup
  await rm(slot.root, { recursive: true, force: true }).catch(() => {})
}

export class StandbyRemoteToolHostPool {
  private readonly disabled: boolean
  private readonly readyTimeoutMs: number
  private readonly claimWaitMs: number
  private readonly defaultSupervisorPath: string
  private readonly spawnProcess: typeof spawn
  private readonly replenishDelayMs: number
  private slot?: StandbySlot
  private disposed = false
  private replenishTimer?: ReturnType<typeof setTimeout>
  private readonly inFlightStops = new Set<Promise<void>>()

  constructor(options: StandbyRemoteToolHostPoolOptions = {}) {
    this.disabled = options.disabled === true
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.claimWaitMs = options.claimWaitMs ?? DEFAULT_CLAIM_WAIT_MS
    this.defaultSupervisorPath = options.supervisorPath ?? DEFAULT_TOOLHOST_SUPERVISOR_PATH
    this.spawnProcess = options.spawnProcess ?? spawn
    this.replenishDelayMs = options.replenishDelayMs ?? 0
  }

  getState(): 'disabled' | 'disposed' | 'empty' | 'warming' | 'ready' {
    if (this.disabled) return 'disabled'
    if (this.disposed) return 'disposed'
    if (!this.slot) return 'empty'
    if (this.slot.state === 'ready' && this.isSlotChildAlive(this.slot)) return 'ready'
    if (this.slot.state === 'warming') return 'warming'
    return 'empty'
  }

  hasReadyStandby(): boolean {
    return this.getState() === 'ready'
  }

  private isSlotReady(slot: StandbySlot): boolean {
    return slot.state === 'ready' && this.isSlotChildAlive(slot)
  }

  private isSlotChildAlive(slot: StandbySlot): boolean {
    return Boolean(slot.child && slot.child.exitCode === null && slot.child.signalCode === null)
  }

  private trackStop(promise: Promise<void>): Promise<void> {
    this.inFlightStops.add(promise)
    void promise.finally(() => {
      this.inFlightStops.delete(promise)
    })
    return promise
  }

  prewarm(
    executionRoot: string,
    baseEnv: NodeJS.ProcessEnv,
    options?: StandbyPrewarmOptions,
  ): Promise<boolean> {
    if (this.disabled || this.disposed || isDesktopExecEnvEnabled(baseEnv)) {
      return Promise.resolve(false)
    }
    const supervisorPath = options?.supervisorPath ?? this.defaultSupervisorPath
    const existing = this.slot
    if (
      existing &&
      !existing.claimed &&
      existing.executionRoot === executionRoot &&
      existing.supervisorPath === supervisorPath &&
      (existing.state === 'warming' || (existing.state === 'ready' && this.isSlotChildAlive(existing)))
    ) {
      return existing.readyPromise
    }
    if (existing && !existing.claimed) {
      this.slot = undefined
      void this.trackStop(stopUnclaimedSlot(existing))
    }

    const lifecycleId = randomUUID()
    const root = join(executionRoot, `remotev4-standby-${lifecycleId}`)
    const standbyEnv = buildStandbyBaseEnv(baseEnv, options)

    let resolveReady!: (ready: boolean) => void
    const readyPromise = new Promise<boolean>((resolve) => {
      resolveReady = resolve
    })
    const slot: StandbySlot = {
      executionRoot,
      supervisorPath,
      root,
      lifecycleId,
      standbyEnv,
      state: 'warming',
      claimed: false,
      leftoverStdout: '',
      readyPromise,
    }
    this.slot = slot

    void this.bootStandbySlot(slot).then(
      (ok) => resolveReady(ok),
      (err) => {
        void err
        resolveReady(false)
      },
    )
    return readyPromise
  }

  private async bootStandbySlot(slot: StandbySlot): Promise<boolean> {
    try {
      await privateDirAsync(slot.executionRoot)
      await privateDirAsync(slot.root)
      await syncDirAsync(slot.executionRoot)
      if (this.disposed || this.slot !== slot || slot.claimed) {
        await stopUnclaimedSlot(slot)
        return false
      }
      const child = this.spawnProcess(
        '/usr/bin/python3',
        [
          '-I',
          '-B',
          slot.supervisorPath,
          process.execPath,
          join(slot.root, 'stopped.json'),
          slot.lifecycleId,
          '--standby',
        ],
        {
          env: slot.standbyEnv,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        },
      )
      slot.child = child
      slot.exited = observeSupervisorExit(child, slot.lifecycleId)
      child.stderr.resume()
      if (this.disposed || this.slot !== slot || slot.claimed) {
        await stopUnclaimedSlot(slot)
        return false
      }
      const readyOk = await this.waitForStandbyReady(slot, child)
      if (!readyOk || this.disposed || this.slot !== slot || slot.claimed || !this.isSlotChildAlive(slot)) {
        if (!slot.claimed) {
          if (this.slot === slot) this.slot = undefined
          await stopUnclaimedSlot(slot)
        }
        return false
      }
      slot.state = 'ready'
      const onIdleDeath = () => {
        if (slot.claimed) return
        slot.state = 'failed'
        if (this.slot === slot) this.slot = undefined
        void this.trackStop(stopUnclaimedSlot(slot))
      }
      child.once('exit', onIdleDeath)
      child.once('error', onIdleDeath)
      child.stdin.on('error', onIdleDeath)
      slot.detachIdleWatchers = () => {
        child.removeListener('exit', onIdleDeath)
        child.removeListener('error', onIdleDeath)
        child.stdin.removeListener('error', onIdleDeath)
      }
      return true
    } catch (err) {
      console.warn('[remoteToolHostPool] standby slot boot failed:', err)
      slot.state = 'failed'
      if (this.slot === slot) this.slot = undefined
      await stopUnclaimedSlot(slot)
      return false
    }
  }

  private waitForStandbyReady(
    slot: StandbySlot,
    child: ChildProcessWithoutNullStreams,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stdout.removeListener('data', onData)
        child.removeListener('exit', onFail)
        child.removeListener('error', onFail)
        child.stdin.removeListener('error', onFail)
        if (ok) {
          child.stdout.pause()
        }
        resolve(ok)
      }
      const onFail = (): void => finish(false)
      const onData = (chunk: Buffer): void => {
        try {
          buffer += decoder.write(chunk)
          if (Buffer.byteLength(buffer) > MAX_READY_LINE_BYTES) {
            finish(false)
            return
          }
          const newlineIndex = buffer.indexOf('\n')
          if (newlineIndex < 0) return
          const line = buffer.slice(0, newlineIndex)
          slot.leftoverStdout = buffer.slice(newlineIndex + 1)
          const parsed = JSON.parse(line) as Record<string, unknown>
          const valid = parsed.jsonrpc === '2.0' && parsed.method === STANDBY_READY_METHOD
          finish(valid)
        } catch {
          // best-effort: malformed standby ready line aborts standby slot cleanly
          finish(false)
        }
      }
      const timer = setTimeout(() => finish(false), this.readyTimeoutMs)
      timer.unref?.()
      child.stdout.on('data', onData)
      child.once('exit', onFail)
      child.once('error', onFail)
      child.stdin.on('error', onFail)
    })
  }

  private async tryTakeSlot(
    executionRoot: string,
    supervisorPath: string,
  ): Promise<StandbySlot | undefined> {
    if (this.disabled || this.disposed) return undefined
    const current = this.slot
    if (
      !current ||
      current.claimed ||
      current.executionRoot !== executionRoot ||
      current.supervisorPath !== supervisorPath
    ) {
      return undefined
    }
    if (current.state === 'ready') {
      if (!this.isSlotChildAlive(current)) {
        this.slot = undefined
        void this.trackStop(stopUnclaimedSlot(current))
        return undefined
      }
      current.claimed = true
      current.detachIdleWatchers?.()
      current.detachIdleWatchers = undefined
      this.slot = undefined
      return current
    }
    if (current.state === 'warming' && this.claimWaitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const ready = await Promise.race([
        current.readyPromise,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.claimWaitMs)
          timer.unref?.()
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer)
      })
      if (
        ready &&
        !this.disposed &&
        this.slot === current &&
        !current.claimed &&
        this.isSlotReady(current)
      ) {
        current.claimed = true
        current.detachIdleWatchers?.()
        current.detachIdleWatchers = undefined
        this.slot = undefined
        return current
      }
    }
    return undefined
  }

  private scheduleReplenish(
    executionRoot: string,
    baseEnv: NodeJS.ProcessEnv,
    options?: StandbyPrewarmOptions,
  ): void {
    if (this.disabled || this.disposed) return
    if (this.replenishTimer) {
      clearTimeout(this.replenishTimer)
      this.replenishTimer = undefined
    }
    const trigger = () => {
      this.replenishTimer = undefined
      if (this.disabled || this.disposed) return
      // best-effort: background standby replenish failure falls back to cold spawn on next claim
      void this.prewarm(executionRoot, baseEnv, options).catch(() => {})
    }
    if (this.replenishDelayMs <= 0) {
      queueMicrotask(trigger)
    } else {
      this.replenishTimer = setTimeout(trigger, this.replenishDelayMs)
      this.replenishTimer.unref?.()
    }
  }

  async claim(input: ClaimToolHostInput): Promise<ClaimedToolHost> {
    const supervisorPath = input.options?.supervisorPath ?? this.defaultSupervisorPath
    const standbySlot = await this.tryTakeSlot(input.executionRoot, supervisorPath)
    if (standbySlot) {
      this.scheduleReplenish(
        input.executionRoot,
        input.baseEnvForReplenish ?? input.env,
        {
          maxInputBytes: input.options?.maxInputBytes,
          maxResultBytes: input.options?.maxResultBytes,
          supervisorPath,
        },
      )
      const effectiveTargetEnv = buildEffectiveTargetEnv(input.env, input.options)
      const overrides = computeStandbyEnvOverrides(standbySlot.standbyEnv, effectiveTargetEnv)
      const child = standbySlot.child
      const exited = standbySlot.exited
      if (
        child &&
        exited &&
        this.isSlotChildAlive(standbySlot) &&
        Object.keys(overrides).length <= MAX_STANDBY_ENV_OVERRIDE_KEYS
      ) {
        const standby: PreboundStandbyToolHost = {
          root: standbySlot.root,
          lifecycleId: standbySlot.lifecycleId,
          child,
          exited,
          standbyEnv: standbySlot.standbyEnv,
          leftoverStdout: standbySlot.leftoverStdout,
        }
        const host = new RemoteToolHost(
          standbySlot.root,
          standbySlot.lifecycleId,
          input.profile,
          input.onPermission,
          input.env,
          {
            ...input.options,
            supervisorPath,
            standby,
          },
        )
        try {
          await host.waitReady()
          return {
            host,
            root: standbySlot.root,
            lifecycleId: standbySlot.lifecycleId,
            fromStandby: true,
          }
        } catch (err) {
          console.warn('[remoteToolHostPool] standby claim waitReady failed, falling back to cold spawn:', err)
          // Cold fallback is allowed only after the bound tree is proven stopped.
          await host.close()
          // best-effort: clean up failed standby directory before cold fallback
          await rm(standbySlot.root, { recursive: true, force: true }).catch(() => {})
        }
      } else {
        await stopUnclaimedSlot(standbySlot)
      }
    } else if (!this.disabled && !this.disposed && !this.slot) {
      this.scheduleReplenish(
        input.executionRoot,
        input.baseEnvForReplenish ?? input.env,
        {
          maxInputBytes: input.options?.maxInputBytes,
          maxResultBytes: input.options?.maxResultBytes,
          supervisorPath,
        },
      )
    }

    await privateDirAsync(input.executionRoot)
    const lifecycleId = randomUUID()
    const root = join(input.executionRoot, `remotev4-${input.driverId}-${lifecycleId}`)
    await privateDirAsync(root)
    await syncDirAsync(input.executionRoot)
    const host = new RemoteToolHost(
      root,
      lifecycleId,
      input.profile,
      input.onPermission,
      input.env,
      {
        ...input.options,
        supervisorPath,
      },
    )
    return {
      host,
      root,
      lifecycleId,
      fromStandby: false,
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.replenishTimer) {
      clearTimeout(this.replenishTimer)
      this.replenishTimer = undefined
    }
    const current = this.slot
    this.slot = undefined
    if (current && !current.claimed) {
      await stopUnclaimedSlot(current)
    }
    if (this.inFlightStops.size > 0) {
      await Promise.allSettled([...this.inFlightStops])
    }
  }
}

let sharedStandbyPool: StandbyRemoteToolHostPool | undefined

export function getSharedStandbyToolHostPool(): StandbyRemoteToolHostPool {
  return (sharedStandbyPool ??= new StandbyRemoteToolHostPool())
}

export function setSharedStandbyToolHostPoolForTests(
  pool: StandbyRemoteToolHostPool | null,
): void {
  sharedStandbyPool = pool ?? undefined
}

export async function disposeSharedStandbyToolHostPool(): Promise<void> {
  const pool = sharedStandbyPool
  sharedStandbyPool = undefined
  if (pool) {
    await pool.dispose()
  }
}
