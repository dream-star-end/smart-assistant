import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AutoDreamState } from './autoDream.js'

export async function readState(path: string): Promise<AutoDreamState> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { schemaVersion: 1, status: 'idle' }
    throw err
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>
  if (
    parsed.schemaVersion !== 1 ||
    !['idle', 'running', 'success', 'failed'].includes(String(parsed.status))
  ) {
    throw new Error('invalid auto-dream state')
  }
  return parsed as unknown as AutoDreamState
}

export async function writeState(path: string, state: AutoDreamState): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${randomUUID()}`
  try {
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, path)
    await chmod(path, 0o600)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}
