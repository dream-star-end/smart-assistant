// Store no image, window identifier, goal, control label or text payload.
// This record can trigger a human check after a crash, never an OS action.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
const queues = new Map()
export function createCheckpoint({root, safeStorage}) {
  const path = join(root,'pilot-pending.v1')
  const ordered = fn => {
    const task = (queues.get(path) ?? Promise.resolve()).then(fn)
    queues.set(path,task.catch(()=>{}))
    return task
  }
  async function load() {
    let raw
    try { raw = await readFile(path) } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
    if (!safeStorage?.isEncryptionAvailable() || raw.length > 4096) throw Error('PILOT_STORAGE')
    const row = JSON.parse(safeStorage.decryptString(raw))
    if (!Number.isInteger(row?.count) || typeof row.pending !== 'boolean' || !row.task) throw Error('PILOT_STORAGE')
    return row
  }
  return {
    read: () => ordered(load),
    write: ({task, rev, count, pending, op, frame}) => ordered(async () => {
      if (!safeStorage?.isEncryptionAvailable()) throw Error('PILOT_STORAGE')
      const row = await load()
      if (row && (row.task !== task || (row.pending && (pending || row.rev !== rev)))) throw Error('PILOT_PENDING')
      const temp = path+'.'+randomUUID()
      const bytes = safeStorage.encryptString(JSON.stringify({task, rev, count, pending, op, frame}))
      await mkdir(root,{recursive:true,mode:0o700})
      try {
        await writeFile(temp,bytes,{flag:'wx',mode:0o600})
        await rename(temp,path)
      } finally { await rm(temp,{force:true}) }
    }),
    clear: task => ordered(async () => {
      if ((await load())?.task === task) await rm(path,{force:true})
    }),
  }
}
