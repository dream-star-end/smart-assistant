// Compatibility entry for existing SQLite readers and public exports.
export {
  UPLOAD_REFERENCE_MAX_BYTES,
  UPLOAD_REFERENCE_MAX_ROWS,
  UPLOAD_REFERENCE_MAX_MS,
  scanUploadReferenceRows,
  hydrateUploadReferenceMessages,
  type UploadReferenceOptions,
  type UploadReferenceRow,
  type UploadReferenceHydrator,
  type UploadDeferredPayload,
} from './sessionReadUploads.js'
