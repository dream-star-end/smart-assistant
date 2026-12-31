import { isDeepStrictEqual } from 'node:util'
import type { TurnToolEntry } from '../engine/engineEvents.js'

// Only compare the engine's complete invocation, never its preview, the
// assistant's narrative, or a subsequent success in the same broad tool.
function checkable(t: TurnToolEntry) {
  if (t.completed !== true || t.inputTruncated || t.partialInputJson !== undefined ||
      !t.inputJson || typeof t.inputJson !== 'object' || Array.isArray(t.inputJson) ||
      !t.toolUseId || !Number.isFinite(t.ts) || !Number.isFinite(t.arrivedAt) ||
      t.ts < t.arrivedAt || t.terminationReason === 'cancelled' || t.terminationReason === 'signal') return false
  const args = t.inputJson as Record<string, unknown>
  const value = t.toolName === 'Read' ? args.file_path :
    t.toolName === 'Grep' || t.toolName === 'Glob' ? args.pattern : undefined
  if (typeof value === 'string' && value.trim()) return true
  // No scripts (even "test" can mutate state), git external helpers,
  // background dispatch, shell composition, redirections or write tools.
  return t.toolName === 'Bash' && typeof args.command === 'string' &&
    !args.run_in_background && /^(?:cat|ls|stat|wc|head|tail|grep) [\p{L}\d _.:/@-]+$/u.test(args.command)
}

export function skillToolOutcome(tools: readonly TurnToolEntry[]) {
  if (tools.some(t => t.completed === false || t.terminationReason === 'cancelled' ||
      (!t.isError && t.terminationReason !== undefined && t.terminationReason !== 'exit_code'))) return 'incomplete'
  const failed = tools.filter(t => t.isError)
  if (!failed.length) return 'clean'
  for (const error of failed) {
    if (!checkable(error) || !tools.some(retry => retry.toolName === error.toolName &&
      retry.toolUseId !== error.toolUseId && retry.arrivedAt > error.ts &&
      retry.isError === false && checkable(retry) && isDeepStrictEqual(retry.inputJson, error.inputJson))) {
      return 'unrecovered'
    }
  }
  return 'recovered'
}
