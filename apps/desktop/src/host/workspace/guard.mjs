import fs from 'node:fs'
import path from 'node:path'

// limit-registered: desktop.workspace.max_symlink_depth
const MAX_SYMLINK_DEPTH = 40

function pathApiFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function defaultRealpath(input) {
  return fs.realpathSync(input)
}

function isMissingPathError(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
}

function containsDotDotSegment(value, pathApi) {
  const sep = pathApi.sep
  const unified = String(value).replace(/[\\/]/g, sep)
  return unified.split(sep).includes('..')
}

function foldWin32(value, pathApi) {
  return pathApi.toNamespacedPath(String(value)).toLowerCase()
}

/**
 * Resolve realpath for an existing path, or walk upward to the deepest existing
 * ancestor when the leaf does not yet exist (e.g., Write creating a new file).
 * Also follows dangling symlinks so symlinks targeting non-existent outside paths
 * cannot escape the workspace fence.
 */
export function resolveExistingOrAncestorRealpath(candidate, options = {}) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new TypeError('candidate path required')
  }
  const platform = options.platform || process.platform
  const pathApi = pathApiFor(platform)
  const useCustomRealpath = typeof options.realpath === 'function'
  const useRealFs = !useCustomRealpath && platform === process.platform
  const resolveReal = useCustomRealpath ? options.realpath : defaultRealpath
  const depth = typeof options.depth === 'number' ? options.depth : 0

  if (depth > MAX_SYMLINK_DEPTH) {
    const loopErr = new Error('too many levels of symbolic links')
    loopErr.code = 'ELOOP'
    throw loopErr
  }

  try {
    const direct = String(resolveReal(candidate))
    if (!direct) throw new Error('empty realpath')
    return direct
  } catch (err) {
    if (!useCustomRealpath && platform !== process.platform) {
      // Cross-platform simulation (e.g., win32 path tested on Linux): normalize lexically.
      return pathApi.normalize(candidate)
    }
    if (!isMissingPathError(err)) {
      throw err
    }

    let current = candidate
    const trailing = []
    while (true) {
      if (useRealFs) {
        let st = null
        try {
          const lstatFn = typeof options.lstat === 'function' ? options.lstat : fs.lstatSync
          st = lstatFn(current)
        } catch {
          /* ignore: segment does not exist yet on disk */
        }
        if (st && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
          const readlinkFn = typeof options.readlink === 'function' ? options.readlink : fs.readlinkSync
          const linkTarget = readlinkFn(current)
          const targetBase = pathApi.isAbsolute(linkTarget)
            ? linkTarget
            : pathApi.resolve(pathApi.dirname(current), linkTarget)
          const nextCandidate = trailing.length > 0
            ? pathApi.join(targetBase, ...trailing)
            : targetBase
          return resolveExistingOrAncestorRealpath(nextCandidate, {
            ...options,
            depth: depth + 1,
          })
        }
      }

      const parent = pathApi.dirname(current)
      if (parent === current) {
        throw err
      }
      const base = pathApi.basename(current)
      if (base) trailing.unshift(base)
      current = parent

      try {
        const ancestorReal = String(resolveReal(current))
        if (!ancestorReal) throw err
        return trailing.length > 0 ? pathApi.resolve(ancestorReal, ...trailing) : ancestorReal
      } catch (parentErr) {
        if (!isMissingPathError(parentErr)) {
          throw parentErr
        }
      }
    }
  }
}

/**
 * Workspace fence (design v2 §7.2.2 / P2-DES-02).
 *
 * realpath (junctions + missing-leaf ancestor walk) → win32 namespaced + case-fold → path.relative.
 * Prefix string compare against the root is not the decision.
 */
export function isPathWithinWorkspace(root, candidate, options = {}) {
  if (typeof root !== 'string' || typeof candidate !== 'string') return false
  if (root.length === 0 || candidate.length === 0) return false

  const platform = options.platform || process.platform
  const pathApi = pathApiFor(platform)

  let rootReal
  let candReal
  try {
    rootReal = resolveExistingOrAncestorRealpath(root, options)
    const isHomeShorthand = candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')
    if (isHomeShorthand) return false
    const isWinAbsolute = /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\')
    if (platform !== 'win32' && isWinAbsolute) return false
    const rawCandidate =
      pathApi.isAbsolute(candidate) || options.resolveRelative === false
        ? candidate
        : `${rootReal.endsWith(pathApi.sep) ? rootReal : `${rootReal}${pathApi.sep}`}${candidate}`
    candReal = resolveExistingOrAncestorRealpath(rawCandidate, options)
  } catch {
    return false
  }
  if (!rootReal || !candReal) return false

  // Unresolved `..` after realpath (identity stubs / UNC `share\..`) is fail-closed.
  if (containsDotDotSegment(rootReal, pathApi) || containsDotDotSegment(candReal, pathApi)) {
    return false
  }

  let rootN = rootReal
  let candN = candReal
  if (platform === 'win32') {
    rootN = foldWin32(rootN, pathApi)
    candN = foldWin32(candN, pathApi)
  }

  const rel = pathApi.relative(rootN, candN)
  if (rel === '') return true
  if (pathApi.isAbsolute(rel)) return false
  if (rel === '..') return false

  const sep = pathApi.sep
  const segments = rel.split(sep)
  if (segments[0] === '..') return false
  if (segments.includes('..')) return false
  return true
}

export function isPathWithinAnyWorkspace(roots, candidate, options = {}) {
  if (!Array.isArray(roots) || roots.length === 0) return false
  return roots.some((root) => isPathWithinWorkspace(root, candidate, options))
}
