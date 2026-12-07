/**
 * Pure contract types for admission restart recovery and aborted pre-forward
 * journal references. Extracted to decouple `db/sessions/*` and
 * `dispatch/admissionRestartRecovery` from `dispatch/turnDispatchReconciler`.
 */
import type { MessageLike } from '@openclaude/storage'
import type { Pool, PoolClient } from 'pg'
import type { TurnDispatchRow } from './turnDispatchStore.js'

/** abort 掉的 pre-forward journal 引用(供释放对应 preCheck reservation)。 */
export interface AbortedJournalRef {
  userId: string
  requestId: string
}

export interface AdmissionRestartSnapshot {
  version: 1
  wireBase64: string
}

export interface AdmissionRestartRecoveryDeps {
  releaseReservation(ref: AbortedJournalRef): Promise<void>
}

export interface AdmissionRestartStorageDeps extends AdmissionRestartRecoveryDeps {
  loadLatestSource(
    q: Pool | PoolClient,
    row: TurnDispatchRow,
    lock: boolean,
  ): Promise<MessageLike | null>
  advanceTimeline(q: PoolClient, sessionId: string, userId: string): Promise<void>
}

export type RecoverAdmissionAfterRestartFn = (
  pool: Pool,
  dispatchId: string,
  deps: AdmissionRestartStorageDeps,
) => Promise<boolean>

export type ReconcileAdmissionRestartsFn = (
  pool: Pool,
  userId: bigint,
  limit: number,
  deps: AdmissionRestartStorageDeps,
) => Promise<number>
