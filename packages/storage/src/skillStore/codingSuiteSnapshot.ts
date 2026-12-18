import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

const mounted = '/run/oc/claude-config/skills'
const snapshots = '/run/oc/platform/appkit-skills'

// Only the platform's already reserved coding-suite may use the selfhost
// publication. No environment, project, user or market path is a trust root.
// Resolve once per read: a switch during a subfile read cannot mix trees.
export function currentCodingSuite(baseline: string | null): string | null {
  if (baseline !== mounted) return null
  return readCodingSuiteSnapshot(snapshots)
}

export function readCodingSuiteSnapshot(root: string): string | null {
  try {
    const dir = realpathSync(join(root, 'current'))
    const rev = dir.slice(root.length + 1)
    if (dir !== join(root, rev) || !/^[0-9a-f]{64}$/.test(rev)) return null
    const skill = join(dir, 'coding-suite')
    if (realpathSync(skill) !== skill || !statSync(join(skill, 'SKILL.md')).isFile()) return null
    return dir
  } catch {
    // Standard/older installations don't have a published overlay.
    return null
  }
}
