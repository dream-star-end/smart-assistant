import * as defaultFs from 'node:fs/promises'
import path from 'node:path'

export const PROJECT_ROOTS_FILE_NAME = 'project-roots.json'
export const PROJECT_ROOTS_VERSION = 1
export const MAX_PROJECT_ROOTS = 200 // limit-registered: desktop.project_roots.max_bindings
const PROJECT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function stripControlChars(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) out += text[i]
  }
  return out
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isValidProjectId(value) {
  return typeof value === 'string' && PROJECT_ID_PATTERN.test(value)
}

function isAbsoluteForPlatform(value, platform) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || hasControlChar(value)) {
    return false
  }
  return platform === 'win32' ? path.win32.isAbsolute(value) : path.posix.isAbsolute(value) || path.isAbsolute(value)
}

export function folderNameForPath(rootPath, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const trimmed = String(rootPath || '').trim().replace(/[\\/]+$/, '')
  const base = stripControlChars(trimmed ? p.basename(trimmed) : '').slice(0, 255)
  return base || trimmed.slice(0, 255) || 'project'
}

export function normalizeProjectRootsMap(input, { platform = process.platform } = {}) {
  const result = {}
  if (!isPlainRecord(input)) return result
  let count = 0
  for (const [projectId, rawPath] of Object.entries(input)) {
    if (count >= MAX_PROJECT_ROOTS) break
    if (!isValidProjectId(projectId) || typeof rawPath !== 'string') continue
    const trimmed = rawPath.trim()
    if (!isAbsoluteForPlatform(trimmed, platform)) continue
    result[projectId] = trimmed
    count += 1
  }
  return result
}

export function parseProjectRootsDoc(raw, options = {}) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { version: PROJECT_ROOTS_VERSION, projects: {} }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { version: PROJECT_ROOTS_VERSION, projects: {} }
  }
  if (!isPlainRecord(parsed) || parsed.version !== PROJECT_ROOTS_VERSION) {
    return { version: PROJECT_ROOTS_VERSION, projects: {} }
  }
  return {
    version: PROJECT_ROOTS_VERSION,
    projects: normalizeProjectRootsMap(parsed.projects, options),
  }
}

export function formatProjectRootsPayload(projects, { platform = process.platform } = {}) {
  const normalized = normalizeProjectRootsMap(projects, { platform })
  return Object.entries(normalized).map(([projectId, absPath]) => ({
    project_id: projectId,
    folder_name: folderNameForPath(absPath, platform),
    path: absPath,
  }))
}

export function createProjectRootsStore({
  filePath,
  platform = process.platform,
  fsImpl = defaultFs,
} = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('createProjectRootsStore requires filePath')
  }
  let cached = { version: PROJECT_ROOTS_VERSION, projects: {} }
  let loaded = false
  let writeSerial = 0

  function samePath(a, b) {
    return platform === 'win32'
      ? String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
      : String(a || '').trim() === String(b || '').trim()
  }

  async function persist(projects) {
    const normalized = normalizeProjectRootsMap(projects, { platform })
    const doc = { version: PROJECT_ROOTS_VERSION, projects: normalized }
    const body = `${JSON.stringify(doc, null, 2)}\n`
    const directory = path.dirname(filePath)
    const temporaryPath = `${filePath}.tmp-${process.pid}-${++writeSerial}`
    await fsImpl.mkdir(directory, { recursive: true })
    try {
      await fsImpl.writeFile(temporaryPath, body, { encoding: 'utf8', mode: 0o600 })
      await fsImpl.rename(temporaryPath, filePath)
    } catch (error) {
      await fsImpl.rm?.(temporaryPath, { force: true }).catch?.(() => {})
      throw error
    }
    cached = doc
    loaded = true
    return { version: doc.version, projects: { ...doc.projects } }
  }

  async function load() {
    if (loaded) return { version: cached.version, projects: { ...cached.projects } }
    try {
      const raw = await fsImpl.readFile(filePath, 'utf8')
      cached = parseProjectRootsDoc(raw, { platform })
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
      cached = { version: PROJECT_ROOTS_VERSION, projects: {} }
    }
    loaded = true
    return { version: cached.version, projects: { ...cached.projects } }
  }

  return {
    filePath,
    async getProjects() {
      const doc = await load()
      return doc.projects
    },
    async projectIdsForPath(rootPath) {
      const projects = await this.getProjects()
      return Object.keys(projects).filter(id => samePath(projects[id], rootPath))
    },
    async getProjectPath(projectId) {
      if (!isValidProjectId(projectId)) return null
      const projects = await this.getProjects()
      return projects[projectId] || null
    },
    async listProjectRoots() {
      const projects = await this.getProjects()
      return formatProjectRootsPayload(projects, { platform })
    },
    async bindProject(projectId, rootPath) {
      if (!isValidProjectId(projectId)) {
        return { ok: false, error: 'invalid-project-id' }
      }
      const trimmed = typeof rootPath === 'string' ? rootPath.trim() : ''
      if (!isAbsoluteForPlatform(trimmed, platform)) {
        return { ok: false, error: 'invalid-path' }
      }
      const current = await load()
      const next = { ...current.projects }
      if (!Object.hasOwn(next, projectId) && Object.keys(next).length >= MAX_PROJECT_ROOTS) {
        return { ok: false, error: 'project-roots-limit' }
      }
      next[projectId] = trimmed
      const doc = await persist(next)
      return {
        ok: true,
        projectId,
        path: trimmed,
        folderName: folderNameForPath(trimmed, platform),
        projects: doc.projects,
        projectRoots: formatProjectRootsPayload(doc.projects, { platform }),
      }
    },
    async unbindProject(projectId) {
      if (!isValidProjectId(projectId)) {
        return { ok: false, error: 'invalid-project-id' }
      }
      const current = await load()
      const next = { ...current.projects }
      const existed = Object.hasOwn(next, projectId)
      delete next[projectId]
      const doc = existed ? await persist(next) : current
      return {
        ok: true,
        projectId,
        removed: existed,
        projects: doc.projects,
        projectRoots: formatProjectRootsPayload(doc.projects, { platform }),
      }
    },
    async replacePath(oldPath, newPath) {
      const trimmedNew = typeof newPath === 'string' ? newPath.trim() : ''
      if (!isAbsoluteForPlatform(trimmedNew, platform)) return { ok: false, changed: false }
      const current = await load()
      let changed = false
      const next = {}
      for (const [projectId, existingPath] of Object.entries(current.projects)) {
        if (samePath(existingPath, oldPath)) {
          next[projectId] = trimmedNew
          changed = true
        } else {
          next[projectId] = existingPath
        }
      }
      if (!changed) return { ok: true, changed: false, projects: current.projects }
      const doc = await persist(next)
      return {
        ok: true,
        changed: true,
        projects: doc.projects,
        projectRoots: formatProjectRootsPayload(doc.projects, { platform }),
      }
    },
    async removePath(targetPath) {
      const current = await load()
      let changed = false
      const next = {}
      for (const [projectId, existingPath] of Object.entries(current.projects)) {
        if (samePath(existingPath, targetPath)) {
          changed = true
        } else {
          next[projectId] = existingPath
        }
      }
      if (!changed) return { ok: true, changed: false, projects: current.projects }
      const doc = await persist(next)
      return {
        ok: true,
        changed: true,
        projects: doc.projects,
        projectRoots: formatProjectRootsPayload(doc.projects, { platform }),
      }
    },
  }
}
