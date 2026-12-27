// Existing ledger API. Signed artifacts, catalog identity and ledger hashes
// intentionally share one versioned canonical JSON implementation.
export {
  CANONICALIZATION_VERSION,
  CanonicalJsonError,
  canonicalStringify,
  canonicalHash,
  canonicalDigestHex,
} from '../plugins/contracts/canonicalJson.js'
