import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_LINE_RE = /^source "\$SCRIPT_DIR\/lib\/deploy-v5\/([^"]+\.sh)"$/gm

/**
 * Read scripts/deploy-v5.sh together with every sourced module under
 * scripts/lib/deploy-v5/*.sh, inlining each module at its exact source line so
 * static contract tests see the complete runtime definition order.
 */
export function readDeployV5SourceSync(repoRoot: string): string {
  const entryPath = join(repoRoot, 'scripts/deploy-v5.sh')
  const libDir = join(repoRoot, 'scripts/lib/deploy-v5')
  const entry = readFileSync(entryPath, 'utf8')
  if (!existsSync(libDir)) return entry

  const sourced = new Set<string>()
  const combined = entry.replace(SOURCE_LINE_RE, (_line, modName: string) => {
    const modPath = join(libDir, modName)
    if (!existsSync(modPath)) {
      throw new Error(`scripts/deploy-v5.sh sources missing module: ${modName}`)
    }
    sourced.add(modName)
    return readFileSync(modPath, 'utf8')
  })

  const onDisk = readdirSync(libDir)
    .filter((name) => name.endsWith('.sh'))
    .sort()
  const unsourced = onDisk.filter((name) => !sourced.has(name))
  if (unsourced.length > 0) {
    throw new Error(
      `unsourced modules in scripts/lib/deploy-v5/: ${unsourced.join(', ')}`,
    )
  }
  return combined
}

export async function readDeployV5Source(repoRoot: string): Promise<string> {
  return readDeployV5SourceSync(repoRoot)
}
