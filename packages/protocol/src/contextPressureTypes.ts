/**
 * Pure zero-TypeBox types and byte-pressure helper for context pressure observations.
 */
export interface ContextBreakdown {
  systemBytes?: number
  memoryBytes?: number
  skillsBytes?: number
  projectBytes?: number
  historyBytes?: number
  toolsBytes?: number
}

export interface ContextPressure {
  engine: string
  scope: 'launch_prompt' | 'native_context'
  dimension: 'transport_bytes' | 'tokens'
  level: 'warning' | 'critical'
  usedRatio: number
  usedTokens?: number
  windowTokens?: number
  breakdown?: ContextBreakdown
}

export type ContextCompaction =
  | {
      engine: string
      scope: 'launch_prompt' | 'native_context'
      strategy: 'history_suffix' | 'file_reference'
      beforeBytes: number
      afterBytes: number
      droppedEntries: number
      beforeTokens?: number
      afterTokens?: number
      summaryPreview?: string
      sessionId?: string
      requestId?: string
    }
  | {
      engine: string
      scope: 'native_context'
      strategy: 'native_summary' | 'checkpoint_reset'
      beforeBytes?: number
      afterBytes?: number
      droppedEntries?: number
      beforeTokens?: number
      afterTokens?: number
      summaryPreview?: string
      sessionId?: string
      requestId?: string
    }

export type ContextObservation =
  | { kind: 'context_pressure'; pressure: ContextPressure }
  | { kind: 'context_compacted'; compaction: ContextCompaction }

export { contextBytePressure } from './contextBytePressure.js'
