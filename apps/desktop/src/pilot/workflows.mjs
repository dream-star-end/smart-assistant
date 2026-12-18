// Store only reusable *semantic* instructions. Window handles, coordinates,
// screenshots, dictated text and clipboard contents do not belong in a recipe.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const pointer = new Set(['mark', 'move', 'click', 'doubleClick', 'drag'])
const label = value => typeof value === 'string' && value.trim() && value.length <= 100 && !/[\u0000-\u001f]/u.test(value)
export const validName = s => label(s) && s.length <= 40 && !/[「」]/u.test(s)
export function recipeStep(step) {
  const { type, app, target, to, key, delta, kind } = step ?? {}
  if (type === 'excel' && step.column === '完成率') {
    const action = { type, column: '完成率', op: step.op }
    if (step.op === 'bars') return action
    if (step.op === 'sort' && typeof step.descending === 'boolean') return { ...action, descending: step.descending }
    if (step.op === 'highlight' && Number.isFinite(step.threshold) && step.threshold >= 0 && step.threshold <= 100) {
      return { ...action, threshold: step.threshold }
    }
  }
  if (type === 'focus' && label(app)) return { type, app }
  if (type === 'scroll' && Number.isFinite(delta) && delta && Math.abs(delta) <= 120) return { type, delta }
  if (type === 'key' && /^(?:primary\+[aczfv]|enter|tab|escape|left|right|up|down|home|end|pageup|pagedown|shift\+tab)$/i.test(key)) return { type, key }
  if (pointer.has(type) && label(target) && !/^#\d+$/u.test(target)) {
    if (type === 'drag') return label(to) && !/^#\d+$/u.test(to) ? { type, target, to } : null
    if (type === 'mark') return { type, target, kind: ['circle', 'box', 'arrow'].includes(kind) ? kind : 'box' }
    return { type, target }
  }
  return null
}

export function recipe(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) return null
  const clean = steps.map(recipeStep)
  return clean.every(Boolean) ? clean : null
}

export function createWorkflowStore({ root, safeStorage }) {
  const file = join(root, 'pilot-workflows.v1')
  let queue = Promise.resolve()
  const load = async () => {
    let data
    try { data = await readFile(file) } catch (e) {
      if (e.code === 'ENOENT') return new Map()
      throw e
    }
    if (data.length > 1024 * 1024 || !safeStorage.isEncryptionAvailable()) throw new Error('PILOT_STORAGE')
    const rows = JSON.parse(safeStorage.decryptString(data))
    if (!Array.isArray(rows) || rows.length > 30) throw new Error('PILOT_STORAGE')
    const result = new Map()
    for (const [name, steps] of rows) {
      const actions = recipe(steps)
      if (validName(name) && actions) result.set(name, actions)
    }
    return result
  }
  const mutate = fn => {
    const task = queue.then(async () => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('PILOT_STORAGE')
      const rows = await load()
      fn(rows)
      if (rows.size > 30) throw new Error('PILOT_WORKFLOW_LIMIT')
      const tmp = file + '.' + randomUUID()
      const data = safeStorage.encryptString(JSON.stringify([...rows]))
      await mkdir(root, { recursive: true, mode: 0o700 })
      try {
        await writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
        await rename(tmp, file)
      } finally {
        await rm(tmp, { force: true })
      }
      return [...rows.keys()]
    })
    queue = task.catch(() => undefined)
    return task
  }
  return {
    async list() { await queue; return [...(await load()).keys()] },
    async get(name) { await queue; return (await load()).get(name) },
    save(name, steps) {
      return mutate(rows => {
        const actions = recipe(steps)
        if (!validName(name) || !actions) throw new Error('PILOT_UNREPEATABLE')
        rows.set(name, actions)
      })
    },
    forget(name) { return mutate(rows => rows.delete(name)) },
  }
}
