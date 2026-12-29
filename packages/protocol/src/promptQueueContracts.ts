import type { PromptQueueSnapshot } from './frames.js'

/**
 * Internal master ↔ gateway projection. The store returns raw execution JSON;
 * only the gateway's validated view has a typed execution payload.
 */
export interface PromptQueueDetailContract<TExecution> {
  owner: PromptQueueSnapshot['owner']
  /** Queue version read atomically with the detail projection. */
  snapshotVersion: string
  itemId: string
  clientMessageId: string
  state: string
  content: Record<string, unknown>
  contentHash: string
  contentBytes: string
  attachments: Array<{
    ordinal: number
    kind: string
    url: string
    mimeType?: string
    filename?: string
    hidden?: boolean
    contentSha256?: string
    sizeBytes?: string
  }>
  requestedExecution: TExecution
  deliveryIntent?: {
    mode?: string
    expectedTurnId?: string
    idempotencyKey?: string
  }
  /** Server-only recovery fields. They are never projected into browser snapshots. */
  deliveryToken?: string
  engineReceipt?: Record<string, unknown>
  blockedReasonCode?: string
  createdAt: number
  updatedAt: number
}

export type PromptQueueClaimRequest =
  | { action: 'acquire'; expectedVersion: string }
  | {
      action: 'release'
      epoch: string
      claimToken: string
      disposition: 'retryable' | 'user_action_required'
      reasonCode?: string
    }
  | {
      action: 'activate'
      epoch: string
      claimToken: string
      turnId: string
      /** Actual durable reservation made by SessionManager; never guessed by the coordinator. */
      turnIndex: number
      traceId?: string
      steerDelivery: 'native' | 'fork-native' | 'turn-boundary'
    }
  | {
      action: 'complete'
      turnId: string
      turnIndex: number
    }
  | {
      action: 'interrupt_ack'
      turnId: string
    }

export interface PromptQueueClaimResult {
  snapshot: PromptQueueSnapshot
  claim?: {
    itemId: string
    epoch: string
    claimToken: string
    leaseUntil: number
    renewed: boolean
  }
  outcome:
    | 'acquired'
    | 'renewed'
    | 'released'
    | 'activated'
    | 'completed'
    | 'interrupt_acknowledged'
    | 'empty'
    | 'rejected'
  code?: string
}
