export type SystemOperationRejectedCode =
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFIRMATION_REQUIRED'
  | 'CLIENT_UPGRADE_REQUIRED'
  | 'AUTHORIZATION_REVOKED'
  | 'EPOCH_MISMATCH'
  | 'SCOPE_INVALIDATED'
  | 'RECONCILIATION_REQUIRED'
  | 'LEGACY_TICKET_UNBOUND'
/** Only throw this when no business side effect occurred. Ambiguous outcomes must remain unknown. */
export class SystemOperationRejected extends Error {
  constructor(readonly code: SystemOperationRejectedCode) {
    super(code)
  }
}
