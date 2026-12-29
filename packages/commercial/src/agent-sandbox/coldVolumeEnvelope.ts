// Public entry point retained for cold storage readers. The envelope codec
// has no storage, configuration, or user lookup dependencies.
export {
  COLD_SEAL_OVERHEAD,
  coldObjectKey,
  openColdObject,
  sealColdObject,
  type ColdContext,
} from '../crypto/coldVolumeEnvelope.js'
