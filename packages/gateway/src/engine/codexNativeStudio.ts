import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

// The optional market exposes local adapters, never arbitrary installed
// marketplaces or an upstream plugin's connectors. Versions + both file
// digests must be reviewed together with scripts/codex-studio/market.
export const STUDIO = 'clarvy-studio'
export const STUDIO_VERSION = '1.0.0'
export const STUDIO_INDEX_HASH = '9c062f935e175f7fd9a671bbd6b9d572faf589ffd2e0505525f26dbd0576c0eb'
const pins: Record<string, readonly [string, string]> = {
  'product-design': [
    'c1f4bc056173add1ee103ee7cdd658e6b590f1f64da7c9c6950901845bbbd20e',
    '00651f261792fbbb59544b697c4f127532ec4bf254e35cbec7dd2fb7c7b1d5a6',
  ],
  'creative-production': [
    '29c265c6919dfcad1acc2727b0a1fb1bba2aea180d6f1bcc805650feb5282f52',
    'f18bdb5172d40b581785d59248b053e8d1497854b5d1ccd5f263400df9cf72da',
  ],
  'data-analytics': [
    '175441f812b7103eac5e8d2b7556743cfc6f1c26095181dfca7047f44e2cb48e',
    'ddcaa5b0e7c8a771e5b8f3841b266ab189d6f65f6bd1256bbb499724ac4706c3',
  ],
  'clarvy-svg-3d': [
    '1a7718e1fd35558664f498b08db7a47117efa0f89d4a5f2d64f8c943915fb5f0',
    '6a60c6b359e53cb39c955fa58dcf5c17f71fe557c70cedf0916b77d793891357',
  ],
}
export const studioRoot = (workspace: string) => join(workspace, '../codex-studio/market')
export const studioName = (name: string) => Object.hasOwn(pins, name)
export const studioConfigKey = (key: string) =>
  Object.keys(pins).some(name => key === 'plugins."' + name + '@' + STUDIO + '".enabled')

type ReadBounded = (path: string, max: number) => Promise<Buffer>

async function exact(dir: string, ...names: string[]) {
  if (await realpath(dir) !== dir) return false
  const files = await readdir(dir)
  return files.length === names.length && names.every(name => files.includes(name))
}

/** Reject extra implicit hooks/configuration, symlinks, or a modified skill
 * both at review and at activation. Only known, bounded files are read. */
export async function verifiedStudio(dir: string, name: string, read: ReadBounded): Promise<boolean> {
  if (!studioName(name)) return false
  try {
    if (!await exact(dir, '.codex-plugin', 'skills') ||
        !await exact(join(dir, '.codex-plugin'), 'plugin.json') ||
        !await exact(join(dir, 'skills'), 'index') ||
        !await exact(join(dir, 'skills/index'), 'SKILL.md')) return false
    const files = ['.codex-plugin/plugin.json', 'skills/index/SKILL.md']
    const hashes = await Promise.all(files.map(async file =>
      createHash('sha256').update(await read(join(dir, file), 256 * 1024)).digest('hex')))
    return hashes.every((hash, i) => hash === pins[name][i])
  } catch { return false }
}
