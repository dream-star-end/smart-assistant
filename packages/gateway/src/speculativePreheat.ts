// Keep existing callers on the canonical implementation.
export {
  type PreheatPreparation, DEFAULT_MAX_UNUSED_PREHEATS, UNUSED_PREHEAT_TTL_MS,
  DEFAULT_PREHEAT_DEBOUNCE_MS, resolveMaxUnusedPreheats, resolveUnusedPreheatTtlMs,
  resolvePreheatDebounceMs, isRemotePreheatRunner, hasLiveLocalProcess,
  type ReserveUnusedPreheatOptions, shouldSkipPreheatDebounce, recordPreheatAttempt,
  clearPreheatDebounce, reserveUnusedPreheat, consumeUnusedPreheat, clearUnusedPreheats,
  armUnusedPreheat,
} from './engine/preheatReservations.js'
