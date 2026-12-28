import { asRecord } from '@openclaude/kernel'
import { modelHistorySemanticText, type ProjectedModelHistoryRow } from '@openclaude/protocol/portable'

// A savings threshold, not a truncation limit. Unique outputs are never capped.
const MIN_REPEATED_OUTPUT_CHARS = 4_096

function completeResult(raw: Record<string, unknown>): boolean {
  return (
    !raw.error && !raw.isError && !raw._isError && !raw.terminationReason &&
    (raw.exitCode == null || raw.exitCode === 0) &&
    (raw.status == null || raw.status === 'completed') &&
    raw.completed !== false && raw._completed !== false &&
    !raw.partial && !raw._partial && !raw.partialInputJson &&
    !raw.inputTruncated && !raw.outputTruncated && !raw.truncated && !raw.truncatedHead
  )
}

/**
 * Match only complete hot tool records in this one projection. The two Map
 * keys are exact original strings, not sanitized previews, samples or hashes.
 * A relative forward reference survives both suffix selectors (whole JSON
 * rows and the legacy text suffix): a retained reference always precedes its
 * full source. Never chain references or expose untrusted record ids.
 */
export function foldRepeatedToolOutputs(rows: readonly ProjectedModelHistoryRow[]): ProjectedModelHistoryRow[] {
  const result = rows.slice()
  const latest = new Map<string, Map<string, number>>()
  let toolOrdinal = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.role !== 'tool') continue
    toolOrdinal++
    if (row.decayed) continue
    const raw = asRecord(row.raw)
    if (!raw || !completeResult(raw)) continue
    const { toolName, output, outputJson } = raw
    const input = raw.inputJson ?? raw.toolInput
    if (typeof toolName !== 'string' || !toolName.trim() || input == null || input === '' ||
      typeof output !== 'string' || output.length < MIN_REPEATED_OUTPUT_CHARS ||
      output.trim().length < MIN_REPEATED_OUTPUT_CHARS || !row.text.includes(output.trimEnd())) continue

    // The lossless tape may carry distinct structured evidence even when its
    // textual rendering is identical. Never infer input from inputPreview.
    const call = JSON.stringify([toolName, input, outputJson === output ? null : outputJson])
    let outputs = latest.get(call)
    if (!outputs) {
      outputs = new Map()
      latest.set(call, outputs)
    }
    const source = outputs.get(output)
    if (source === undefined) {
      outputs.set(output, toolOrdinal)
      continue
    }
    const distance = toolOrdinal - source
    const reference = `[Repeated output; identical result ${distance} tool ${distance === 1 ? 'record' : 'records'} later.]`
    // Use the normal serializer to retain the input, distinct summary, error
    // fields and binary sanitization. text commonly aliases the full output.
    const text = modelHistorySemanticText({
      ...raw,
      ...(raw.text === output || (raw.text == null && raw.content === output) ? { text: '' } : {}),
      output: reference,
    }).trim()
    result[i] = { ...row, text }
  }
  return result
}
