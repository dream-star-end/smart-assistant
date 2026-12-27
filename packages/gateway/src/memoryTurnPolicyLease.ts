import { memoryTurnPolicyRecords } from '@openclaude/storage'
import { acquireMemoryTurnLease, type MemoryTurnLeaseInput } from './contracts/turnPolicyLease.js'

/** Compatibility entry for callers with the standard filesystem store. */
export function startMemoryTurnPolicyLease(args: MemoryTurnLeaseInput) {
  return acquireMemoryTurnLease(memoryTurnPolicyRecords, args)
}
