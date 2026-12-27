// Both persisted plugin contracts and the connector ledger use the same v1 record format.
export {
  CANONICALIZATION_VERSION,
  CanonicalJsonError,
  canonicalStringify,
  canonicalHash,
  canonicalDigestHex,
} from '../../db/canonicalRecord.js'
