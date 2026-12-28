export function applyOrchestratorCliArgs(
  args: string[],
  harness: 'ccb' | 'official-cc',
  assistantOrchestrator: boolean,
  hermeticNoTools: boolean | undefined,
): string[] {
  if (!assistantOrchestrator || hermeticNoTools) return args
  const out = [...args]
  const toolsIdx = out.indexOf('--tools')
  if (toolsIdx >= 0 && toolsIdx + 1 < out.length) {
    out[toolsIdx + 1] = ''
    if (!out.includes('--strict-mcp-config')) {
      out.splice(toolsIdx + 2, 0, '--strict-mcp-config')
    }
    return out
  }
  const insertAt =
    harness === 'ccb' && out.length > 0 && out[out.length - 1] === ''
      ? out.length - 1
      : harness === 'official-cc' && out.includes('--add-dir')
        ? out.indexOf('--add-dir')
        : out.length
  out.splice(insertAt, 0, '--tools', '', '--strict-mcp-config')
  return out
}
