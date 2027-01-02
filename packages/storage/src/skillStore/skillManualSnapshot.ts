import { lstatSync, readFileSync, readlinkSync, realpathSync, type Stats } from 'node:fs'
import { join } from 'node:path'

const mounted = '/run/oc/claude-config/skills'
const snapshots = '/run/oc/platform/skill-manuals'

// Only the literal platform mount may opt into the already trusted read-only
// publication. A user-supplied project, custom baseline or env cannot select
// the publication directory or relax the expected owner.
export function currentSkillManuals(baseline: string | null | undefined): string | null {
  return baseline === mounted ? readSkillManualSnapshot(snapshots) : null
}

type Owner = Pick<Stats, 'uid' | 'gid'>
const platform: Owner = { uid: 0, gid: 0 }

function trusted(st: Stats, owner: Owner, mode: number) {
  return st.uid === owner.uid && st.gid === owner.gid && (st.mode & 0o7777) === mode
}

// The publisher validates the complete tree before atomically switching the
// link. Follow the link once per operation, not once per process or subfile.
// Keep the returned immutable directory even if current moves under our feet.
export function readSkillManualSnapshot(root: string, owner: Owner = platform): string | null {
  try {
    const parent = lstatSync(root)
    if (!parent.isDirectory() || !trusted(parent, owner, 0o755) || realpathSync(root) !== root)
      return null
    const pointer = join(root, 'current')
    const link = lstatSync(pointer)
    if (!link.isSymbolicLink() || link.uid !== owner.uid || link.gid !== owner.gid) return null
    const rev = readlinkSync(pointer)
    if (!/^[0-9a-f]{64}$/.test(rev)) return null
    const dir = join(root, rev)
    const version = lstatSync(dir)
    if (!version.isDirectory() || !trusted(version, owner, 0o555)) return null
    const marker = join(dir, '.complete')
    const seal = lstatSync(marker)
    if (!seal.isFile() || !trusted(seal, owner, 0o444) || seal.nlink !== 1 || seal.size !== 65)
      return null
    return readFileSync(marker, 'utf8') === `${rev}\n` ? dir : null
  } catch {
    // Older installations or a failed publication keep the original baseline.
    return null
  }
}

// Files reached via an intermediate directory symlink must not be treated as
// a reference of a different manual, even inside the same platform snapshot.
export function trustedManualFile(root: string, path: string, real: string, st: Stats): boolean {
  return (
    !root.startsWith(`${snapshots}/`) ||
    (path === real && trusted(st, platform, 0o444) && st.nlink === 1)
  )
}
