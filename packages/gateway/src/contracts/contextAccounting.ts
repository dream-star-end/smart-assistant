// Lengths are UTF-8, estimates use the same algorithm as history. Never send
// prompt bodies to the observer or treat these as provider billing receipts.
import { createHash } from 'node:crypto'
import { estimateModelHistoryTokens } from '@openclaude/protocol/portable'
import { PROMPT_SESSION_CONTEXT_MARKER } from './platformPrompt.js'

export function promptAmounts(content: string) {
  return { totalBytes: Buffer.byteLength(content), tokensEstimate: estimateModelHistoryTokens(content) }
}

/** Only a uniquely delimited platform prefix is comparable between sessions.
 * No boundary (legacy layout) is unknown, NOT a digest of private content. */
export function promptPrefix(content: string) {
  const end = content.indexOf(PROMPT_SESSION_CONTEXT_MARKER)
  if (end <= 0 || end !== content.lastIndexOf(PROMPT_SESSION_CONTEXT_MARKER)) return {}
  const prefix = content.slice(0, end)
  return {
    staticPrefixBytes: Buffer.byteLength(prefix),
    staticPrefixSha256: createHash('sha256').update(prefix).digest('hex'),
  }
}

export function assemblyLedger(
  originalBytes: number,
  fittedBytes: number,
  applied: readonly { bytes: number }[],
  content: string,
  budget: number,
) {
  const slotBytes = applied.reduce((n, s) => n + s.bytes, 0)
  const actual = Buffer.byteLength(content)
  return {
    ledgerVersion: 1, estimateBasis: 'modelHistory', originalBytes, slotBytes,
    framingBytes: fittedBytes - slotBytes,
    cleanupDeltaBytes: actual - fittedBytes,
    assembledBytes: actual, overBudgetBytes: Math.max(0, actual - budget),
    ...promptPrefix(content),
  }
}

export function launchLedger(fresh: string, chosen: string, delivered: string) {
  const selectedBytes = Buffer.byteLength(chosen)
  return {
    ledgerVersion: 1, estimateBasis: 'modelHistory', freshBytes: Buffer.byteLength(fresh),
    selectedBytes, adapterDeltaBytes: Buffer.byteLength(delivered) - selectedBytes,
    launchBytes: Buffer.byteLength(delivered), launchTokensEstimate: estimateModelHistoryTokens(delivered),
  }
}
