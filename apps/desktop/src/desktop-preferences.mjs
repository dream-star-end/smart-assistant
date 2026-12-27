import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeDesktopPermissionMode } from './host/desktopGatewayProfile.mjs'

// A desktop permission belongs to this server instance × account × device.
// Never inherit a previous login's grant or accept a mode from a project or a chat.
export async function readPermissionMode(deviceRoot) {
  try {
    const data = JSON.parse(await readFile(path.join(deviceRoot, 'permissions.json'), 'utf8'))
    return normalizeDesktopPermissionMode(data?.permissionMode)
  } catch {
    return 'default'
  }
}

export async function savePermissionMode(deviceRoot, value) {
  const permissionMode = normalizeDesktopPermissionMode(value)
  await mkdir(deviceRoot, { recursive: true })
  const file = path.join(deviceRoot, 'permissions.json')
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, JSON.stringify({ permissionMode }), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
    return permissionMode
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

// Remember an explicit request to connect without a project. This is not
// permission to observe the desktop, capture a window or use other folders.
export async function hasSessionWorkspace(deviceRoot) {
  try { return await readFile(path.join(deviceRoot, 'session-workspace'), 'utf8') === 'enabled-v1' }
  catch { return false }
}

export async function setSessionWorkspace(deviceRoot, enabled) {
  const file = path.join(deviceRoot, 'session-workspace')
  if (!enabled) return rm(file, { force: true })
  await mkdir(deviceRoot, { recursive: true })
  const pending = `${file}.${randomUUID()}`
  try {
    await writeFile(pending, 'enabled-v1', { mode: 0o600, flag: 'wx' })
    await rename(pending, file)
  } finally {
    await rm(pending, { force: true }).catch(() => {})
  }
}

// Only a short-lived opaque id crosses into the product document. A stale
// folder click cannot remove a different entry after the list changes.
export function createDesktopPreferencesBridge({ owner, snapshot, perform, reply }) {
  let view
  let busy = false
  let generation = 0
  return async function handle(action) {
    const { request, op, scope, folder } = action
    const ctx = owner()
    if (!ctx) return
    const current = () => {
      const live = owner()
      return live && live.page === ctx.page && live.account === ctx.account &&
        live.enrollment === ctx.enrollment && live.origin === ctx.origin && live.device === ctx.device
    }
    const changed = () => {
      // Re-enrollment deliberately replaces the driver. Return no previous
      // owner's data; let the still-mounted settings request a fresh snapshot.
      if (owner()?.page === ctx.page) reply(ctx, { request, refresh: true })
    }
    const fail = error => current() ? reply(ctx, { request, error }) : changed()
    const write = op !== 'refresh'
    if (write && (!view || scope !== view.scope || !view.current() || (folder && !view.paths.has(folder)))) {
      return fail('本机设置已变化，请刷新后重试。')
    }
    if (write && busy) return fail('正在处理上一项设置，请稍后重试。')
    if (write) busy = true
    try {
      let error = ''
      if (write) {
        const target = view.paths.get(folder)
        view = undefined
        const result = await perform(op, target, current)
        if (!current()) return changed()
        if (result?.ok === false && result.error !== 'cancelled') {
          error = result.message || '未能更改本机设置，请稍后重试。'
        }
      }
      const seq = ++generation
      const { workspaceItems, ...state } = await snapshot()
      if (!current()) return changed()
      if (seq !== generation) return
      const paths = new Map()
      const folders = workspaceItems.map(item => {
        const id = randomUUID()
        paths.set(id, item.path)
        return { id, name: path.basename(item.path), available: item.valid === true }
      })
      view = { scope: randomUUID(), paths, current }
      reply(ctx, { request, scope: view.scope, state: { ...state, folders }, error })
    } catch {
      fail('未能读取或保存本机设置，请重试。')
    } finally {
      if (write) busy = false
    }
  }
}
