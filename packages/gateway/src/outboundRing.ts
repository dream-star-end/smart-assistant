// Compatibility with existing replay callers. Both entry paths share the
// identical queue constructor, bounds and terminal-fence policy.
export {
  type FrameClass,
  type StoreFrameOptions,
  type RingConfig,
  DEFAULT_RING_CONFIG,
  FENCED_TURN_CAP,
  type ReplayMissReason,
  type EvictionStats,
  type ReplayResult,
  OutboundRingBuffer,
} from './contracts/outboundReplay.js'
