/** Compatibility entry for billing; tape repair shares the same transaction locks. */
export {
  assertCanonicalTurnKey, lockTurnBillingKeys, lockTurnPersistenceKeys, numericCommercialUserId,
} from '../db/turnLocks.js'
