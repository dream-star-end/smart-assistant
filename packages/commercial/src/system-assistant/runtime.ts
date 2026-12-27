/** Explicit composition for host-only actions. No state is opened at import time. */
import { hkdfSha256Key } from '../crypto/digest.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { SystemActionStore } from '@openclaude/storage'
import { normalizeConfirmationOrigin } from '../auth/browserConfirmation.js'
import type { QueryRunner } from '../db/queries.js'
import { HttpError } from '../http/util.js'
import { readPersonalConfirmationOrigin } from './personalConfirmationOrigin.js'
import { currentSystemActionExecutor, persistSystemActionExecutor, recoverStoppedSystemActionExecutors } from './executorIdentity.js'
import { SystemHelpGrantSigner, type SystemHelpIdentityScope } from './helpGrant.js'
import type { SystemOperationRegistry } from './operations.js'
import { PgProposalStore, type SystemActionFlavor, type UnknownP1AlertEvent } from './pgProposalStore.js'
import { getPgActionReceipt } from './pgReceipts.js'
import { ensureSystemActionDirectory, loadOrCreateSystemActionKey } from './privateState.js'
import { loadProposalKeyringFromEnv, type ProposalKeyring } from './proposalKeyring.js'
import { SystemActionsService } from './service.js'
import { resolveSystemActionWriteControls, type SystemActionWriteControls } from './writeControls.js'

export interface SystemActionBrowserBinding {
  service: SystemActionsService
  jwtSecret: string | Uint8Array
  firstPartyOrigin: string | null
  /** Provided exclusively by the personal master. Has no request input. */
  personalConfirmationOrigin?: () => Promise<string | null>
  runner: QueryRunner
}

export interface OpenSystemActionsRuntimeDeps {
  makeBrowserHandler(binding: SystemActionBrowserBinding): (
    req: IncomingMessage, res: ServerResponse, signal?: AbortSignal,
  ) => Promise<void>
  /** Explicit trusted host StateDirectory; never a user container volume or user request field. */
  stateParent: string
  registry: SystemOperationRegistry
  jwtSecret: string | Uint8Array
  firstPartyOrigin: string
  isSelfhost?: boolean
  runner: QueryRunner
  onRecoveryError?: () => void
  env?: NodeJS.ProcessEnv
  pool?: Pick<Pool, 'connect' | 'query'>
  writeControls?: SystemActionWriteControls
  keyring?: ProposalKeyring
  flavor?: SystemActionFlavor
  onUnknownP1Alert?: (ev: UnknownP1AlertEvent) => void
}

export interface SystemActionsRuntime {
  readonly service: SystemActionsService
  readonly grants: SystemHelpGrantSigner
  issueBootstrap(scope: SystemHelpIdentityScope): { token: string; expiresAt: number }
  handleBrowser(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** All internal catalog/read/prepare handlers must enter the same shutdown admission gate. */
  track<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T>
  closeAdmission(): void
  closeAndDrain(): Promise<void>
}

function asPgPool(runner: QueryRunner): Pick<Pool, 'connect' | 'query'> | undefined {
  const candidate = runner as unknown as { connect?: unknown; query?: unknown }
  return typeof candidate.connect === 'function' && typeof candidate.query === 'function'
    ? (candidate as unknown as Pick<Pool, 'connect' | 'query'>)
    : undefined
}

export function openSystemActionsRuntime(deps: OpenSystemActionsRuntimeDeps): SystemActionsRuntime {
  const origin = normalizeConfirmationOrigin(deps.firstPartyOrigin)
  if (!origin) throw new Error('A fixed first-party origin is required for system actions')

  const env = deps.env
  const writeControls = deps.writeControls ?? resolveSystemActionWriteControls(env)
  const pgAuthorityRequested =
    writeControls.pgProposalsEnabled || writeControls.pgDarkPathOps.size > 0

  // §3.1.1 fail-closed external keyring guard: never silently generate or overwrite keys.
  let ownedKeyring: ProposalKeyring | undefined
  let effectiveKeyring: ProposalKeyring | undefined = deps.keyring
  if (pgAuthorityRequested && !effectiveKeyring) {
    ownedKeyring = loadProposalKeyringFromEnv(env)
    effectiveKeyring = ownedKeyring
  }

  const effectivePool = deps.pool ?? asPgPool(deps.runner)
  if (pgAuthorityRequested && !effectivePool) {
    ownedKeyring?.dispose()
    throw new Error('A PostgreSQL Pool with connect() is required when PG proposal authority is enabled')
  }

  let opened: SystemActionStore | undefined
  let derived: SystemHelpGrantSigner | undefined
  let catalogCursorSecret: Buffer | undefined
  let root: string
  try {
    ensureSystemActionDirectory(deps.stateParent)
    root = join(deps.stateParent, 'system-actions')
    const key = loadOrCreateSystemActionKey(root)
    try {
      opened = new SystemActionStore({ dbPath: join(root, 'ledger.sqlite'), key })
      derived = new SystemHelpGrantSigner(key)
      catalogCursorSecret = hkdfSha256Key(key, Buffer.from('openclaude.system-help.catalog-cursor.v2'), 32)
    } finally {
      key.fill(0)
    }
  } catch (e) {
    opened?.close()
    derived?.close()
    catalogCursorSecret?.fill(0)
    ownedKeyring?.dispose()
    throw e
  }

  const ledger = opened
  const grants = derived
  if (!ledger || !grants || !catalogCursorSecret) {
    ownedKeyring?.dispose()
    throw new Error('System action runtime initialization failed')
  }

  const flavor: SystemActionFlavor = deps.flavor ?? 'dogfood'
  let admission = true
  let closed = false
  let draining: Promise<void> | undefined
  let serviceDrain: Promise<void> | undefined
  const pending = new Set<Promise<unknown>>()
  const pgRecoveryTasks = new Set<Promise<void>>()
  const reading = new Set<AbortController>()
  let timer: ReturnType<typeof setInterval> | undefined

  try {
    const pgStore =
      effectiveKeyring && effectivePool
        ? new PgProposalStore({
            pool: effectivePool,
            keyring: effectiveKeyring,
            flavor,
          })
        : undefined
    const identity = currentSystemActionExecutor()
    persistSystemActionExecutor(root, identity)
    let service: SystemActionsService
    try {
      service = new SystemActionsService(
        ledger,
        deps.registry,
        identity.id,
        binding => getPgActionReceipt(binding, deps.runner),
        {
          runner: deps.runner,
          catalogCursorSecret,
          pgStore,
          writeControls,
          onUnknownP1Alert: deps.onUnknownP1Alert,
          flavor,
        },
      )
    } finally {
      catalogCursorSecret.fill(0)
    }
    const browser = deps.makeBrowserHandler({
      service, runner: deps.runner, jwtSecret: deps.jwtSecret, firstPartyOrigin: origin,
      ...(deps.isSelfhost === true && deps.flavor === 'dogfood'
        ? { personalConfirmationOrigin: readPersonalConfirmationOrigin } : {}),
    })
    const recover = () => {
      if (!admission || closed) return
      const stoppedIds: string[] = []
      try {
        recoverStoppedSystemActionExecutors(root, identity.id, id => {
          stoppedIds.push(id)
          return ledger.markExecutorLost(id)
        })
      } catch {
        try { deps.onRecoveryError?.() } catch { /* advisory reporting cannot change execution state */ }
      }
      if (pgStore && stoppedIds.length > 0 && admission && !closed) {
        for (const stoppedId of stoppedIds) {
          const task = pgStore.markExecutorLost(stoppedId).then(
            () => undefined,
            () => {
              try { deps.onRecoveryError?.() } catch { /* advisory reporting cannot change execution state */ }
            },
          )
          pgRecoveryTasks.add(task)
          void task.finally(() => {
            pgRecoveryTasks.delete(task)
          })
        }
      }
    }
    recover()
    timer = setInterval(recover, 30_000)
    timer.unref()
    async function track<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (!admission || closed) throw new HttpError(503, 'UNAVAILABLE', '系统操作正在重启，请稍后重新查看。')
      const controller = new AbortController()
      reading.add(controller)
      const work = Promise.resolve().then(() => operation(controller.signal))
      pending.add(work)
      try { return await work } finally { pending.delete(work); reading.delete(controller) }
    }
    function closeAdmission(): void {
      if (!admission) return
      admission = false
      for (const controller of reading) controller.abort()
      if (timer) clearInterval(timer)
      // drain sets the service gate synchronously before its first await.
      serviceDrain = service.drain()
    }
    return {
      service, grants, track,
      issueBootstrap: scope => {
        if (!admission || closed) throw new HttpError(503, 'UNAVAILABLE', '系统操作正在重启，请稍后重新查看。')
        return grants.issueBootstrap(scope)
      },
      handleBrowser: (req, res) => track(signal => browser(req, res, signal)),
      closeAdmission,
      closeAndDrain: () => {
        closeAdmission()
        draining ??= (async () => {
          await Promise.allSettled([...pending, ...pgRecoveryTasks])
          await serviceDrain
          try {
            ledger.close()
          } finally {
            try {
              grants.close()
            } finally {
              ownedKeyring?.dispose()
              closed = true
            }
          }
        })()
        return draining
      },
    }
  } catch (e) {
    admission = false
    if (timer) clearInterval(timer)
    catalogCursorSecret.fill(0)
    try {
      ledger.close()
    } finally {
      try {
        grants.close()
      } finally {
        ownedKeyring?.dispose()
      }
    }
    throw e
  }
}
