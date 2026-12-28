/** Container-only adapter argv. Neither runner forwards arbitrary paths
 * or credentials from the parent process to the Box. */
const SAFE_FLAG = new Set(['--model', '--resume', '--permission-mode'])

/** Container MCP files cannot be used on the Box. Preserve the exact
 * gateway-authored no-write builtin policy and close ambient remote MCPs. */
export function boxReadOnlyClaudeArgs(argv: readonly string[]): string[] {
  const index = argv.indexOf('--tools')
  if (index < 0) return []
  if (argv[index + 1] !== 'Read,Glob,Grep' || !argv.includes('--strict-mcp-config')) {
    throw new Error('BOX_ADVISOR_READ_ONLY_POLICY_INVALID')
  }
  return ['--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
}

export function boxClaudeFlags(
  argv: readonly string[],
  runner: 'p' | 'interactive',
  resolveModel: (value: string) => string | undefined,
): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag || !SAFE_FLAG.has(flag)) continue
    const value = argv[i + 1]
    if (!value || value.startsWith('-')) continue
    const forwarded = flag === '--model' ? (resolveModel(value) ?? value) : value
    out.push(flag, forwarded)
    i++
    if (flag === '--permission-mode' && value === 'bypassPermissions') {
      out.push('--dangerously-skip-permissions')
      if (runner === 'interactive')
        out.push('--settings', '{"skipDangerousModePermissionPrompt":true}')
    }
  }
  return [...out, ...boxReadOnlyClaudeArgs(argv)]
}
