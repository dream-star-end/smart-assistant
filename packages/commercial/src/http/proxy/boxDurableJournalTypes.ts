/** Shared constants, types, and pure validators for BoxDurableJournal submodules. */
import {
  type BoxApiModelId,
  type BoxApiUpstreamModelId,
  isBoxApiModelPair,
} from '@openclaude/protocol'
import type { Pool, PoolClient } from 'pg'
import { rootLogger } from '../../logging/logger.js'
import type { BoxRunCapacity } from './boxCapacityPolicy.js'
import type { BoxToolHandoffCandidate, BoxToolHandoffProof } from './boxCliToolHandoff.js'
import type { BoxFirstFailure } from './boxFailureEvidence.js'
import type { BoxFirstFailureRecordInput } from './boxJournalFailure.js'
import {
  BoxDurableJournalError,
  type BoxJournalAdmission,
  type BoxToolResumeClaim,
  type BoxUsageEvidence,
} from './boxJournalPrimitives.js'
import { BOX_PROMPT_LAYOUT_STATIC_FIRST, type BoxNativePointer } from './boxNativePointer.js'
import { type BoxPrelaunchReceipt, parseBoxPrelaunchBootstrap } from './boxPrelaunchControl.js'
import {
  type BoxReplayMessagePointer,
  parseBoxReplayMessagePointer,
} from './boxReplayMessageFile.js'
import { parseBoxStoredToolHandoff } from './boxStoredToolHandoff.js'
import type { BoxTerminalProof } from './boxTerminalProof.js'
import { BOX_TOOL_MAX_WALL_MS } from './boxToolCapacity.js'
import type { BoxToolUseDigest } from './boxToolInputHash.js'
import { projectRootCliSession } from './boxToolProgress.js'
import type { BoxToolRolloverClaim } from './boxToolRollover.js'
import type { ProxyBody } from './shared.js'

export type BoxJournalPool = Pick<Pool, 'connect' | 'query'>
export type BoxCapacityResolver = (uid: bigint, accountId: bigint) => number | BoxRunCapacity

export const journalLog = rootLogger.child({ subsys: 'box-journal' })
export const ACTIVE = [
  'reserved',
  'starting',
  'running',
  'unknown',
  'handoff',
  'resuming',
  'linked',
]
/** OCV5-322: past this age (from its first active row) a run cannot be alive. */
export const BOX_RUN_EXPIRED_AFTER_MS = BOX_TOOL_MAX_WALL_MS + 15 * 60 * 1000
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** A handoff this recent may belong to a container being replaced right now. */
export const BOX_ABANDONED_HANDOFF_GRACE_MS = 2 * 60_000

export async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK')
  } catch (err) {
    journalLog.warn('box_journal_rollback_failed', {
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

export function matchingReplayPointer(
  value: unknown,
  input: {
    uid: bigint
    requestId: string
    runNonce: string
    leaseEpoch: string
    roundNo: number
  },
): BoxReplayMessagePointer | null {
  const pointer = parseBoxReplayMessagePointer(value)
  return pointer &&
    pointer.uid === input.uid.toString() &&
    pointer.requestId === input.requestId &&
    pointer.runNonce === input.runNonce &&
    pointer.leaseEpoch === input.leaseEpoch &&
    pointer.roundNo === input.roundNo
    ? pointer
    : null
}

export function validCancelIntent(value: unknown): value is {
  v: 1
  reason: 'user_cancel'
  requestId: string
  atMs: number
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const intent = value as Record<string, unknown>
  return (
    Object.keys(intent).sort().join(',') === 'atMs,reason,requestId,v' &&
    intent.v === 1 &&
    intent.reason === 'user_cancel' &&
    typeof intent.requestId === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(intent.requestId) &&
    Number.isSafeInteger(intent.atMs) &&
    Number(intent.atMs) > 0
  )
}

export interface BoxNativeCandidate {
  readonly ownerRequestId: string
  readonly pointer: BoxNativePointer
}

export type BoxResumeDecision =
  | { readonly kind: 'new_claim'; readonly claim: BoxToolResumeClaim }
  | { readonly kind: 'rollover_claim'; readonly claim: BoxToolRolloverClaim }
  | { readonly kind: 'in_progress_or_unknown'; readonly code: string }
  | { readonly kind: 'reject'; readonly code: string }

export interface BoxRemoteCleanupCandidate {
  readonly requestId: string
  readonly uid: bigint
  readonly accountId: bigint
  readonly runNonce: string
  readonly leaseEpoch: string
  readonly proof: BoxTerminalProof
  /** Exact optional pointer observed when this cleanup candidate was read. */
  readonly nativePointer?: BoxNativePointer
}

export interface BoxNativeGcCandidate {
  readonly requestId: string
  readonly uid: bigint
  readonly sessionId: string
  readonly accountId: bigint
  readonly pointer: BoxNativePointer
}

export interface BoxPrelaunchRecoveryCandidate {
  readonly requestId: string
  readonly uid: bigint
  readonly accountId: bigint
  readonly runNonce: string
  readonly leaseEpoch: string
  readonly receipt: BoxPrelaunchReceipt
}

export interface BoxStoppedFailureProbeCandidate {
  readonly requestId: string
  readonly uid: bigint
  readonly accountId: bigint
  readonly runNonce: string
  readonly leaseEpoch: string
  readonly linked: boolean
  /** OCV5-334: the CLI cwd of a native-resumed run (journal boxNativeCliCwd)
   * when it is not the run's own directory. The keeper runs there, so its
   * stop must expect this cwd. */
  readonly cliCwd?: string
  /** OCV5-323: an inflight unknown resume leaf without a handoff. Its CLI
   * waits for tool results that no request will publish again.
   * OCV5-313: every launched detached-tool unknown leaf, whatever its phase. */
  readonly staleResume?: { readonly phase: BoxStaleResumePhase; readonly unknownForMs: number }
  /** OCV5-488: a handoff leaf whose turn ran in a container that is no longer
   * the user's active one (rebuilt, swept, removed), for over two minutes. */
  readonly abandonedHandoff?: true
  /** OCV5-313: the row is older than BOX_RUN_EXPIRED_AFTER_MS, so its run
   * cannot be alive any more (same rule as admission capacity). */
  readonly expired?: boolean
}

/** OCV5-334: boxNativeCliCwd of a native-resumed run, only when it is a
 * well-formed run directory other than the run's own. */
export function nativeKeeperCwd(
  ctx: Record<string, unknown>,
  runNonce: string,
): string | undefined {
  const cwd = ctx.boxNativeCliCwd
  return typeof cwd === 'string' &&
    /^\/tmp\/ocv5-289-run-[a-f0-9]{24}$/.test(cwd) &&
    cwd !== `/tmp/ocv5-289-run-${runNonce}`
    ? cwd
    : undefined
}

/** Any value isBoxUnknownPhase accepts. */
export type BoxStaleResumePhase = string

export type BoxRecoveryRejectReason =
  | 'BOX_RECOVERY_NOT_UNKNOWN_LEAF'
  | 'BOX_RECOVERY_CHAIN_INVALID'
  | 'BOX_RECOVERY_ROOT_PERMIT_MISSING'
  | 'BOX_RECOVERY_PARENT_HASHES_MISSING'
  | 'BOX_RECOVERY_REVISION_MISMATCH'
  | 'BOX_RECOVERY_MODEL_UNMAPPED'
  | 'BOX_RECOVERY_EVIDENCE_MISSING'

export interface BoxDetachedUnknownRecovery {
  readonly requestId: string
  readonly uid: bigint
  readonly accountId: bigint
  readonly runNonce: string
  readonly leaseEpoch: string
  readonly sessionId: string
  readonly turnKey: string
  readonly model: BoxApiModelId
  readonly upstreamModel: BoxApiUpstreamModelId
  readonly roundNo: number
  readonly spoolOffset: number
  readonly catalogHash: string
  readonly detachedRunnerHash: string
  readonly rootRequestId: string
  readonly rootLaunchPermit: true
  readonly resultHashes:
    | readonly { modelToolUseId: string; contentHash: string; isError: boolean }[]
    | null
  /** Immediate owner's stored tool digests. Not persisted and not taken from
   * the HTTP body. Omitted when that handoff does not match this leaf. */
  readonly priorToolUses?: readonly BoxToolUseDigest[]
  /** OCV5-328: that same handoff's hidden calls, answered by the CLI itself. */
  readonly priorRejectedToolUses?: readonly { id: string; name: string }[]
  /** Valid root CLI session only. A child value never fills a missing root. */
  readonly nativeSessionId?: string
}

export interface BoxRecoveryWinner {
  readonly state: string
  readonly boxState: string
  readonly proofReason: string | null
}

/** Cleanup never promotes a stopped failure to a successful model result. */
export function cleanupProofMatchesState(state: unknown, proof: BoxTerminalProof): boolean {
  return state === 'terminal'
    ? proof.reason === 'worker_complete'
    : state === 'failed_stopped' && proof.reason !== 'worker_complete'
}

export function stoppedRunMode(ctx: Record<string, unknown>): boolean {
  return (
    ctx.boxInvocationMode === 'detached_tool' ||
    (ctx.boxInvocationMode === 'text' &&
      ctx.boxLaunchPermit === true &&
      isBoxApiModelPair(ctx.model, ctx.boxUpstreamModel) &&
      typeof ctx.boxDetachedRunnerHash === 'string' &&
      /^[a-f0-9]{64}$/.test(ctx.boxDetachedRunnerHash))
  )
}

export interface BoxJournalPort {
  admit(input: BoxJournalAdmission): Promise<void>
  markRunning(input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>): Promise<void>
  armTextLaunch?(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      detachedRunnerHash: string
      upstreamModel: string
    },
  ): Promise<void>
  markPrestartStopped(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>,
  ): Promise<void>
  recordPrelaunchControl?(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
    },
  ): Promise<void>
  armGuardedLaunch?(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
    },
  ): Promise<void>
  markGuardedPrestartStopped?(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
      cleanedReceipt: string
    },
  ): Promise<void>
  markUnknown(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & { phase: string },
  ): Promise<void>
  recordFirstFailure?(input: BoxFirstFailureRecordInput): Promise<BoxFirstFailure | null>
  recordUserCancelIntent?(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
  ): Promise<void>
  complete(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      usage: BoxUsageEvidence
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<void>
  claimRemoteCleanup?(input: BoxRemoteCleanupCandidate): Promise<boolean>
  markRemoteCleaned?(input: BoxRemoteCleanupCandidate): Promise<void>
  remoteCleanupStatus?(input: BoxRemoteCleanupCandidate): Promise<'done' | 'pending' | 'invalid'>
  recordToolHandoff?(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      candidate: BoxToolHandoffCandidate
      roundNo?: number
      spoolOffset: number
      detachedRunnerHash: string
      catalogHash: string
      verifiedPendingToolUseIds: readonly string[]
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<BoxToolHandoffProof>
  claimToolResume?(input: {
    requestId: string
    uid: bigint
    canonicalModel: string
    canonicalBody: ProxyBody
  }): Promise<BoxToolResumeClaim>
  completeToolChain?(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      usage: BoxUsageEvidence
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<void>
  markToolChainStoppedFailure?(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      rejectedStream?: true
    },
  ): Promise<void>
}

export function goodId(input: BoxJournalAdmission): void {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    !/^[a-f0-9]{24}$/.test(input.runNonce) ||
    !/^[a-f0-9]{32}$/.test(input.leaseEpoch) ||
    !/^[a-f0-9]{64}$/.test(input.fingerprint.replayFingerprint) ||
    !/^[a-f0-9]{64}$/.test(input.fingerprint.requestHash) ||
    !/^[a-f0-9]{64}$/.test(input.fingerprint.turnKey) ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(input.fingerprint.sessionId) ||
    (input.invocationMode !== undefined &&
      input.invocationMode !== 'text' &&
      input.invocationMode !== 'detached_tool') ||
    (input.invocationMode === 'detached_tool' && !/^[a-f0-9]{64}$/.test(input.contextHash ?? '')) ||
    (input.detachedRunnerHash !== undefined && !/^[a-f0-9]{64}$/.test(input.detachedRunnerHash)) ||
    (input.catalogHash !== undefined && !/^[a-f0-9]{64}$/.test(input.catalogHash)) ||
    (input.replayRequired === true &&
      input.invocationMode === 'detached_tool' &&
      (!input.detachedRunnerHash || !input.catalogHash)) ||
    (input.nativeStart !== undefined &&
      (input.nativeClaim !== undefined ||
        !UUID_V4.test(input.nativeStart.sessionId) ||
        input.nativeStart.cliCwd !== `/tmp/ocv5-289-run-${input.runNonce}` ||
        (input.nativeStart.cliVersion !== undefined &&
          !/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/.test(input.nativeStart.cliVersion)) ||
        (input.nativeStart.promptLayout !== undefined &&
          input.nativeStart.promptLayout !== BOX_PROMPT_LAYOUT_STATIC_FIRST))) ||
    !/^(?:box-(?:api-)?)?claude-[a-z0-9-]{3,64}$/.test(input.model)
  ) {
    throw new BoxDurableJournalError('BOX_JOURNAL_IDENTITY_INVALID')
  }
}

export function validatePrelaunchReceipt(
  input: Pick<
    BoxJournalAdmission,
    'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
  > & {
    receipt: BoxPrelaunchReceipt
  },
): void {
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId) ||
    input.uid <= 0n ||
    input.accountId <= 0n ||
    input.receipt.runNonce !== input.runNonce ||
    input.receipt.leaseEpoch !== input.leaseEpoch ||
    input.receipt.accountId !== input.accountId.toString()
  ) {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_IDENTITY_INVALID')
  }
  try {
    const sorted = Object.fromEntries(
      Object.entries(input.receipt).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
    parseBoxPrelaunchBootstrap(JSON.stringify(sorted), input.receipt)
  } catch {
    throw new BoxDurableJournalError('BOX_PRELAUNCH_IDENTITY_INVALID')
  }
}

export function parseRecoveryResultHashes(
  raw: unknown,
): BoxDetachedUnknownRecovery['resultHashes'] | null {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > 32 ||
    raw.some((item, index) => !Object.hasOwn(raw, index))
  ) {
    return null
  }
  if (
    raw.some(
      (item) =>
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).sort().join(',') !== 'contentHash,isError,modelToolUseId' ||
        typeof (item as { modelToolUseId?: unknown }).modelToolUseId !== 'string' ||
        !/^toolu_[A-Za-z0-9_-]{1,120}$/.test((item as { modelToolUseId: string }).modelToolUseId) ||
        typeof (item as { contentHash?: unknown }).contentHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test((item as { contentHash: string }).contentHash) ||
        typeof (item as { isError?: unknown }).isError !== 'boolean',
    )
  ) {
    return null
  }
  const hashes = raw.map((item) => {
    const row = item as { modelToolUseId: string; contentHash: string; isError: boolean }
    return {
      modelToolUseId: row.modelToolUseId,
      contentHash: row.contentHash,
      isError: row.isError,
    }
  })
  if (new Set(hashes.map((item) => item.modelToolUseId)).size !== hashes.length) return null
  return hashes
}

/** Read-only progress binding for one already validated recovery chain.
 * Tool digests come from the immediate owner. The CLI session comes only
 * from the root row. Nothing here is written back. */
export function recoveryProgress(
  rows: readonly { ctx: Record<string, unknown> }[],
  roundNo: number,
  spoolOffset: number,
  catalogHash: unknown,
  runnerHash: unknown,
): Pick<BoxDetachedUnknownRecovery, 'priorToolUses' | 'priorRejectedToolUses' | 'nativeSessionId'> {
  const root = rows[rows.length - 1]
  const nativeSessionId = root
    ? projectRootCliSession(
        root.ctx.boxNativeSessionId,
        rows
          .slice(0, -1)
          .flatMap((row) =>
            Object.hasOwn(row.ctx, 'boxNativeSessionId') ? [row.ctx.boxNativeSessionId] : [],
          ),
      )
    : undefined
  let priorToolUses: BoxDetachedUnknownRecovery['priorToolUses']
  let priorRejectedToolUses: BoxDetachedUnknownRecovery['priorRejectedToolUses']
  if (roundNo > 1 && rows[1]) {
    const stored = parseBoxStoredToolHandoff(rows[1].ctx.boxToolHandoff)
    if (
      stored &&
      stored.catalogHash === catalogHash &&
      stored.detachedRunnerHash === runnerHash &&
      stored.roundNo + 1 === roundNo &&
      stored.spoolOffset === spoolOffset
    ) {
      priorToolUses = stored.toolUses
      priorRejectedToolUses = stored.rejectedToolUses
    }
  }
  return {
    ...(priorToolUses ? { priorToolUses } : {}),
    ...(priorRejectedToolUses ? { priorRejectedToolUses } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
  }
}
