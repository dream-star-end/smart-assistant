import type { IncomingMessage } from 'node:http'

// Shared wire contract only. The injected cluster handler owns verification and deduplication.
export const CLUSTER_WEBHOOK_MAX_BODY_BYTES = 64 * 1024 // limit-registered: assistant.cluster-webhook-max-body-bytes

export interface ClusterWebhookAuthHeaders {
  readonly signature?: string
  readonly secretHeader?: string
  readonly authorization?: string
}

export interface ClusterWebhookIngressInput {
  readonly hookId: string
  readonly rawBody: string
  readonly headers: ClusterWebhookAuthHeaders
  readonly bridgeVerified: boolean
}

export interface ClusterWebhookIngressResult {
  readonly ok: true
  readonly nodeId: string
  readonly deduplicated?: boolean
  readonly jobId?: string
  readonly runId?: string
  readonly approvalPending?: boolean
  readonly confirmationId?: string
}

function headerFirst(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed || undefined
}

export function extractClusterWebhookAuthHeaders(
  headers: IncomingMessage['headers'],
): ClusterWebhookAuthHeaders {
  const signature = headerFirst(headers['x-hub-signature-256'] ?? headers['x-signature'])
  const secretHeader = headerFirst(headers['x-webhook-secret'])
  const authorization = headerFirst(headers.authorization)
  return {
    ...(signature ? { signature } : {}),
    ...(secretHeader ? { secretHeader } : {}),
    ...(authorization ? { authorization } : {}),
  }
}
