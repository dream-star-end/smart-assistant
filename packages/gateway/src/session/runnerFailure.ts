import { extractRemoteAdmissionErrorCode } from '../contracts/remoteAdmission.js'

/** Shared by the rejection and EventEmitter paths, which can race on the
 * same turn. Never infer a remote interruption from arbitrary stderr text. */
export function runnerFailure(error: unknown, planned: boolean) {
  if (planned) return { status: 'interrupted', code: 'SERVICE_RESTART' } as const
  const raw = error instanceof Error ? error.message : error
  if (typeof raw === 'string' && (raw === 'REMOTE_DISALLOWED_ITEM' || raw.startsWith('REMOTE_DISALLOWED_ITEM:'))) {
    return { status: 'interrupted', code: 'REMOTE_DISALLOWED_ITEM' } as const
  }
  switch (raw) {
    case 'REMOTE_LEASE_EXPIRED':
    case 'REMOTE_LEASE_REVOKED':
    case 'REMOTE_BILLING_PENDING':
    case 'REMOTE_RECEIPT_CONFLICT':
    case 'REMOTE_CATALOG_DRIFT_ON_LANE':
      return { status: 'interrupted', code: raw } as const
    case 'REMOTE_OPERATION_BILLING_PENDING':
      return { status: 'interrupted', code: 'REMOTE_BILLING_PENDING' } as const
    default:
      return { status: 'crashed', code: extractRemoteAdmissionErrorCode(error) ?? 'RUNNER_CRASHED' } as const
  }
}
