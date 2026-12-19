import { extractRemoteAdmissionErrorCode } from '../execEnv/remoteNodeMemory.js'

/** Shared by the rejection and EventEmitter paths, which can race on the
 * same turn. Never infer a remote interruption from arbitrary stderr text. */
export function runnerFailure(error: unknown, planned: boolean) {
  if (planned) return { status: 'interrupted', code: 'SERVICE_RESTART' } as const
  const raw = error instanceof Error ? error.message : error
  switch (raw) {
    case 'REMOTE_LEASE_EXPIRED':
    case 'REMOTE_LEASE_REVOKED':
    case 'REMOTE_BILLING_PENDING':
    case 'REMOTE_RECEIPT_CONFLICT':
      return { status: 'interrupted', code: raw } as const
    case 'REMOTE_OPERATION_BILLING_PENDING':
      return { status: 'interrupted', code: 'REMOTE_BILLING_PENDING' } as const
    default:
      return { status: 'crashed', code: extractRemoteAdmissionErrorCode(error) ?? 'RUNNER_CRASHED' } as const
  }
}
