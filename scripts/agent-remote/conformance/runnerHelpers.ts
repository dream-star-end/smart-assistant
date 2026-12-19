/**
 * Shared driver-agnostic helpers for the 7-group conformance runner (`OCV5-749`).
 * Zero per-engine branches (`AC-2`, `AC-6`).
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { computeCostFen } from '@openclaude/protocol'
import {
  type ConformanceHarness,
  PRICING_RATES,
  type SessionLaneHandle,
  type ToolExecutionBarrier,
} from './types.js'

export const pause = (ms: number) => new Promise<void>((res) => setTimeout(res, ms))

export function assertTurnOk(
  summary: { isError: boolean } | null,
  lane: SessionLaneHandle,
  label: string,
): void {
  assert.ok(summary !== null && summary.isError === false, `${label}: ${lane.getFenceDiag()}`)
}

export function assertTurnFailed(summary: { isError: boolean } | null, label: string): void {
  assert.ok(summary === null || summary.isError === true, label)
}

export async function waitForFile(filePath: string, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true
    await pause(25)
  }
  return existsSync(filePath)
}

export async function waitForPromiseWithTimeout(
  p: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      p.then(() => true),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createAsyncBarrier(abortCheck?: () => boolean): {
  readonly arrived: boolean
  readonly waitArrived: Promise<void>
  readonly release: () => void
  readonly barrier: ToolExecutionBarrier
} {
  let markArrived!: () => void
  let releaseFn!: () => void
  let isArrived = false
  const waitArrived = new Promise<void>((r) => {
    markArrived = () => {
      if (!isArrived) {
        isArrived = true
        r()
      }
    }
  })
  const waitRelease = new Promise<void>((r) => {
    releaseFn = r
  })
  return {
    get arrived() {
      return isArrived
    },
    waitArrived,
    release: () => releaseFn(),
    barrier: {
      onArrive: () => markArrived(),
      waitRelease,
      abortExecution: abortCheck,
    },
  }
}

export function computeExpectedCredits(normalized: {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}): bigint {
  return computeCostFen(
    {
      input_tokens: BigInt(normalized.inputTokens),
      output_tokens: BigInt(normalized.outputTokens),
      cache_read_tokens: BigInt(normalized.cacheReadTokens),
      cache_write_tokens: BigInt(normalized.cacheWriteTokens),
    },
    {
      input_per_mtok: PRICING_RATES.inputPerMtok,
      output_per_mtok: PRICING_RATES.outputPerMtok,
      cache_read_per_mtok: PRICING_RATES.cacheReadPerMtok,
      cache_write_per_mtok: PRICING_RATES.cacheWritePerMtok,
      multiplier: '1.000',
    },
  )
}

export function greenEnvLabel(h: ConformanceHarness): 'live-remote-node' | 'local-sandbox' {
  return h.mode === 'live-node' ? 'live-remote-node' : 'local-sandbox'
}
