import { masterChannelEndpoint } from '../settings/containerRuntime.js'
import { postTurnLease } from '../transport/masterRpc.js'
import { advanceTurnLease, requestTurnLease } from '../contracts/turnLeaseRenewal.js'
import { TURN_LEASE_RENEW_AFTER_MS } from '@openclaude/protocol'
import type { TurnModelAuthority } from '../subprocessRunner.js'

export const FENCED_TURN_SHUTDOWN_GRACE_MS = 5_000

/**
 * Non-retryable lease rejection codes proving Master has already fenced,
 * finalized, or invalidated this active turn identity (`internalTurnLeaseRenew.ts`).
 * `MODEL_CONFIG_CHANGED` is intentionally excluded so an in-flight turn whose
 * existing lease has not yet expired can finish its current call cleanly.
 */
export const FENCED_TURN_LEASE_CODES: ReadonlySet<string> = new Set([
  'TURN_NOT_ACTIVE',
  'TURN_FINALIZED',
  'TURN_KEY_MISMATCH',
])

export interface LeaseRenewalTurnRef {
  readonly parser: { readonly finalized: boolean; finish: () => void }
  readonly pendingPermissionRequestIds: { clear: () => void }
  stopFencedShutdown?: () => void
}

export interface TurnLeaseRefreshOptions {
  signal?: AbortSignal
  onRetry?: (err: unknown, failures: number) => void
}

export type TurnLeaseRefreshFn = (
  turnKey: string,
  authority: TurnModelAuthority,
  opts?: TurnLeaseRefreshOptions,
) => Promise<{ lease: string; expiresAt: number }>

// Local CCB never accepts a caller-supplied endpoint, transport or remote
// proof override. Re-read the live master channel on each retry.
export const refreshCcbTurnLease: TurnLeaseRefreshFn = (turnKey, authority, opts = {}) =>
  advanceTurnLease(
    turnKey, authority,
    (key, lease) => requestTurnLease(masterChannelEndpoint(), postTurnLease, key, lease, { signal: opts.signal }),
    opts,
  )

export interface StartCcbTurnLeaseRenewalDeps<TTurn extends LeaseRenewalTurnRef> {
  ctx: TTurn
  turnKey: string
  authority: TurnModelAuthority
  isActiveTurn: (ctx: TTurn) => boolean
  runner: {
    updateTurnLease: (lease: string) => Promise<void>
    interrupt: () => boolean
    readonly isRunning?: boolean
    shutdown?: () => Promise<void> | void
  }
  log: {
    info: (msg: string, fields?: Record<string, unknown>) => void
    warn: (msg: string, fields?: Record<string, unknown>) => void
  }
  refresh: TurnLeaseRefreshFn
  extractNonRetryableCode: (err: unknown) => string | null
  onForceTerminate?: (code: string) => Promise<void> | void
  fencedShutdownGraceMs?: number
}

async function forceReapFencedTurn<TTurn extends LeaseRenewalTurnRef>(
  deps: StartCcbTurnLeaseRenewalDeps<TTurn>,
  code: string,
): Promise<void> {
  const { ctx, turnKey, isActiveTurn, runner, log, onForceTerminate } = deps
  ctx.pendingPermissionRequestIds.clear()
  if (onForceTerminate) {
    await onForceTerminate(code)
    return
  }
  if (runner.isRunning) {
    await Promise.resolve(runner.shutdown?.()).catch(() => undefined)
  }
  if (isActiveTurn(ctx) && !ctx.parser.finalized) {
    log.warn('settling fenced CCB turn after forced runner shutdown', { turnKey, code })
    ctx.parser.finish()
  }
}

function armFencedTurnFallback<TTurn extends LeaseRenewalTurnRef>(
  deps: StartCcbTurnLeaseRenewalDeps<TTurn>,
  code: string,
  graceMs: number,
  setTimer: (next: NodeJS.Timeout | null) => void,
): void {
  const { ctx, turnKey, isActiveTurn, runner, log } = deps
  log.warn('turn lease rejected as fenced/inactive; interrupting live runner', {
    turnKey,
    code,
  })
  try {
    runner.interrupt()
  } catch (err) {
    log.warn('fenced runner interrupt threw', {
      turnKey,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  const timer = setTimeout(() => {
    setTimer(null)
    if (!isActiveTurn(ctx) || ctx.parser.finalized) return
    log.warn('fenced turn ignored cooperative interrupt; forcing runner shutdown', {
      turnKey,
      code,
    })
    void forceReapFencedTurn(deps, code).catch(() => undefined)
  }, Math.max(0, graceMs))
  timer.unref?.()
  setTimer(timer)
}

export function startCcbTurnLeaseRenewal<TTurn extends LeaseRenewalTurnRef>(
  deps: StartCcbTurnLeaseRenewalDeps<TTurn>,
): () => void {
  const {
    ctx,
    turnKey,
    authority,
    isActiveTurn,
    runner,
    log,
    refresh,
    extractNonRetryableCode,
    fencedShutdownGraceMs = FENCED_TURN_SHUTDOWN_GRACE_MS,
  } = deps
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let fencedTimer: NodeJS.Timeout | null = null
  const controller = new AbortController()

  const clearFencedTimer = (): void => {
    if (fencedTimer) clearTimeout(fencedTimer)
    fencedTimer = null
  }
  ctx.stopFencedShutdown?.()
  ctx.stopFencedShutdown = clearFencedTimer

  const schedule = (delayMs: number): void => {
    if (stopped) return
    timer = setTimeout(() => void run(), delayMs)
    timer.unref?.()
  }

  const run = async (): Promise<void> => {
    if (stopped || !isActiveTurn(ctx)) return
    try {
      const renewed = await refresh(turnKey, authority, {
        signal: controller.signal,
        onRetry: (err, failures) => {
          if (failures === 1 || failures % 10 === 0) {
            log.warn('rolling turn lease renewal failed; retrying', {
              turnKey,
              failures,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        },
      })
      if (stopped || !isActiveTurn(ctx)) return
      await runner.updateTurnLease(renewed.lease)
      log.info('rolling turn lease renewed', { turnKey, expiresAt: renewed.expiresAt })
      schedule(TURN_LEASE_RENEW_AFTER_MS)
    } catch (err) {
      if (stopped || !isActiveTurn(ctx)) return
      log.warn('rolling turn lease could not update live runner', {
        turnKey,
        error: err instanceof Error ? err.message : String(err),
      })
      const code = extractNonRetryableCode(err)
      if (code !== null) {
        if (FENCED_TURN_LEASE_CODES.has(code) && isActiveTurn(ctx) && !ctx.parser.finalized) {
          clearFencedTimer()
          armFencedTurnFallback(deps, code, fencedShutdownGraceMs, (next) => {
            fencedTimer = next
          })
        }
        return
      }
      schedule(60_000)
    }
  }

  schedule(TURN_LEASE_RENEW_AFTER_MS)
  return () => {
    stopped = true
    controller.abort(new Error('turn lease renewal stopped'))
    if (timer) clearTimeout(timer)
    timer = null
    clearFencedTimer()
  }
}
