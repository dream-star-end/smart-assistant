// Keep existing callers on the canonical implementation.
export {
  SAFE_UPLOAD_EXTENSION_RE, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP, uploadExtForMime,
  UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate, type UserMediaLocationLike,
  COMMERCIAL_USER_VOLUME_MEDIA_GATE, type UploadFsOps, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME,
  isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, safeUploadExtension,
  FILE_BLOCKED_PATTERNS, isFileBlocked,
} from './files/mediaAccess.js'
