/**
 * Extract the JSON payload emitted by `playwright-cli run-code` under `### Result`.
 */
export function parsePlaywrightRunCodeResult(stdout: string): Record<string, unknown> | null {
  const marker = '### Result'
  const idx = stdout.indexOf(marker)
  if (idx < 0) return null
  const after = stdout.slice(idx + marker.length)
  const nextSection = after.indexOf('\n### ')
  const raw = (nextSection >= 0 ? after.slice(0, nextSection) : after).trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    // `run-code` may double-encode a JSON string if the function returned a string.
    if (typeof parsed === 'string') {
      const inner = JSON.parse(parsed)
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return inner as Record<string, unknown>
      }
    }
  } catch {
    return null
  }
  return null
}
