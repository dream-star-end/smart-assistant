import { folderNameForPath, isValidProjectId, MAX_PROJECT_ROOTS } from './projectRoots.mjs'

// The native picker and the per-account store are the only sources of paths.
// The product page can request a picker, never supply a path or a project ID.
export async function openFolderProject({
  pick, authorize, store, request, sync, isCurrent, platform = process.platform,
}) {
  const selected = await pick()
  if (!selected || !isCurrent()) return null
  const granted = await authorize(selected)
  if (!isCurrent()) return null
  if (!granted.ok || !granted.path) {
    return { ok: false, message: granted.message || '无法授权访问这个文件夹，请重试。' }
  }
  const root = granted.path
  const folderName = folderNameForPath(root, platform)
  const ids = await store.projectIdsForPath(root)
  if (!isCurrent()) return null
  let projectId
  if (ids.length) {
    const { projects } = await request()
    if (!isCurrent()) return null
    if (!Array.isArray(projects)) throw new Error('project-list-unavailable')
    // A deleted project may still be in the local file. Never reopen or
    // undelete it automatically, and never match by the folder's basename.
    const matches = projects.filter(p => ids.includes(p.id))
    projectId = (matches.find(p => !p.archivedAt) || matches[0])?.id
  }
  if (!projectId) {
    const roots = await store.listProjectRoots()
    if (!isCurrent()) return null
    if (roots.length >= MAX_PROJECT_ROOTS) {
      return { ok: false, message: '关联的项目过多，请先取消不再使用的文件夹关联。' }
    }
    const name = folderName.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '').trim()
    const { project } = await request({ name })
    if (!isCurrent()) return null
    if (!isValidProjectId(project?.id)) throw new Error('invalid-project-response')
    projectId = project.id
    const bound = await store.bindProject(projectId, root)
    if (!isCurrent()) return null
    if (!bound.ok) {
      return { ok: false, message: '项目已创建，但文件夹未关联。请在项目设置里重新选择文件夹。' }
    }
  }
  // Keep the binding on a transport failure. Reopening retries the sync and
  // does not create a duplicate or land the user in an unbound cloud draft.
  const synced = await sync()
  if (!isCurrent()) return null
  if (!synced.ok) return { ok: false, message: '文件夹已关联，但未能同步。请检查连接后重新打开这个文件夹。' }
  return { ok: true, action: 'open', projectId, folderName }
}

// The existing wire contract requires a nonempty path. Only the relative
// basename is useful off-device; the gateway reads the absolute path locally.
export function publicProjectRoots(roots) {
  return roots.map(({ project_id, folder_name }) => ({ project_id, folder_name, path: folder_name }))
}
