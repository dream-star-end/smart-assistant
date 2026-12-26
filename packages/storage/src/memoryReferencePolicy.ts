import { lstatSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PERSONAL_MEMORY_RECALL_DISABLED_FILENAME, paths } from './paths.js'

// Per-home kill switch for automatic personal context (not for learning,
// explicit searches, project agreements or the owner's settings). A child
// cannot opt back in by changing the current agent id. Never cache an allow.
const disabled = join(paths.home, PERSONAL_MEMORY_RECALL_DISABLED_FILENAME)

export function isPersonalMemoryRecallEnabled(_agentId: string): boolean {
  try {
    lstatSync(disabled)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export async function setPersonalMemoryRecallEnabled(enabled: boolean): Promise<boolean> {
  await mkdir(paths.home, { recursive: true, mode: 0o700 })
  try {
    if (enabled) await unlink(disabled)
    else await writeFile(disabled, 'disabled\n', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== (enabled ? 'ENOENT' : 'EEXIST')) throw e
  }
  return isPersonalMemoryRecallEnabled('main')
}
