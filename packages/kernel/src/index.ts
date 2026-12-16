/**
 * @openclaude/kernel: L1 core (phase 3 plan v3.6 §3.1, §3.6). Zero-dependency mechanisms that every
 * server-side process shares. No `node:*` here; the Node-specific parts (AsyncLocalStorage, the
 * stdout/stderr sink) are in `@openclaude/kernel/node`.
 */
export const KERNEL_PACKAGE = '@openclaude/kernel'

export { REDACTED, createRedactor, isCredentialKey, redact, redactText } from './redact.js'
export type { RedactLimits, RedactPolicy, Redactor } from './redact.js'
export { AppError, errorCode, isAppError } from './errors.js'
export {
  LOG_LEVELS,
  createLevelRef,
  createLogger,
  parseLogLevel,
  registerLevelRef,
  registeredLogLevels,
  resetLogLevels,
  setLogLevels,
} from './log.js'
export type { Fields, LevelRef, LogLevel, LogRecord, Logger, LoggerOptions } from './log.js'
export { traceFields } from './trace.js'
export type { TraceContext } from './trace.js'
export {
  asRecord,
  atomicWriteJson,
  errMsg,
  isRecord,
  readBoundedJson,
  sendJson,
  sha256Hex,
  sleep,
} from './sharedUtils.js'
export type {
  AtomicWriteFileHandle,
  AtomicWriteFsDeps,
  AtomicWriteJsonOptions,
  JsonResponseLike,
  ReadBoundedJsonOptions,
  SleepOptions,
} from './sharedUtils.js'
export {
  DEFAULT_KERNEL_LIMITS,
  LIMIT_ON_HIT_ACTIONS,
  LIMIT_TIERS,
  buildBoundedSlice,
  createDefaultKernelLimitRegistry,
  createLimitRegistry,
  isValidIsoDate,
} from './limits/index.js'
export type {
  BoundedSlice,
  BoundedSliceExtra,
  CreateLimitRegistryOptions,
  LimitDeclaration,
  LimitDeclarationBase,
  LimitEnforceResult,
  LimitHitEvent,
  LimitHitHandler,
  LimitOnHit,
  LimitProfile,
  LimitRegistry,
  LimitResolveContext,
  LimitTier,
} from './limits/index.js'
