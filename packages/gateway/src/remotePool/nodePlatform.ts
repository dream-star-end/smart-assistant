/**
 * Cross-platform remote node identity, home directory, and Python interpreter policy
 * shared across Linux and macOS (Darwin) `remote-driver-v4` nodes.
 *
 * Security invariants:
 * - Zero ambient env or filesystem access (pure validation/derivation).
 * - Linux defaults remain 100% identical to pre-macOS behavior (`/home/<user>`, `/usr/bin/python3`).
 * - Strict allowlists reject path traversal (`..`), trailing slashes, shell metacharacters,
 *   and unauthorized interpreter paths fail-closed.
 */

export type RemoteNodeOs = 'linux' | 'darwin'

const LINUX_SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const DARWIN_SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
const LINUX_HOME_DIR_RE = /^\/home\/[a-z_][a-z0-9_-]{0,31}$/
const DARWIN_HOME_DIR_RE = /^\/Users\/[A-Za-z0-9._-]{1,64}$/
const DARWIN_PYTHON_PATH_RE =
  /^\/(?:usr\/bin\/python3|opt\/homebrew\/bin\/python3(?:\.[0-9]{1,2})?|usr\/local\/bin\/python3(?:\.[0-9]{1,2})?|Library\/Frameworks\/Python\.framework\/Versions\/3\.[0-9]{1,2}\/bin\/python3(?:\.[0-9]{1,2})?|opt\/openclaude\/remote-driver\/bin\/python3)$/

export function normalizeRemoteNodeOs(raw?: unknown): RemoteNodeOs {
  if (raw === undefined || raw === null) return 'linux'
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === '') return 'linux'
    if (normalized === 'linux' || normalized === 'darwin') return normalized
  }
  throw new Error('REMOTE_NODE_OS_INVALID')
}

export function isValidRemoteSshUser(
  user: string,
  nodeOs: RemoteNodeOs = 'linux',
  options?: { allowRoot?: boolean },
): boolean {
  if (typeof user !== 'string') return false
  const allowRoot = options?.allowRoot === true
  if (nodeOs === 'darwin') {
    if (!allowRoot && user.toLowerCase() === 'root') return false
    return DARWIN_SSH_USER_RE.test(user) && !user.includes('..')
  }
  if (nodeOs === 'linux') {
    if (!allowRoot && user === 'root') return false
    return LINUX_SSH_USER_RE.test(user)
  }
  return false
}

export function isValidRemotePythonPath(
  pythonPath: string,
  nodeOs: RemoteNodeOs = 'linux',
): boolean {
  if (typeof pythonPath !== 'string') return false
  if (nodeOs === 'linux') return pythonPath === '/usr/bin/python3'
  if (nodeOs === 'darwin') return DARWIN_PYTHON_PATH_RE.test(pythonPath)
  return false
}

export function defaultRemotePythonPath(nodeOs: RemoteNodeOs): string {
  return nodeOs === 'darwin' ? '/opt/homebrew/bin/python3' : '/usr/bin/python3'
}

export function resolveRemoteHomeDir(
  sshUser: string,
  nodeOs: RemoteNodeOs = 'linux',
  explicitHomeDir?: string | null,
): string {
  if (nodeOs !== 'linux' && nodeOs !== 'darwin') {
    throw new Error('REMOTE_NODE_OS_INVALID')
  }
  if (!isValidRemoteSshUser(sshUser, nodeOs, { allowRoot: nodeOs === 'linux' })) {
    throw new Error('REMOTE_NODE_SSH_USER_INVALID')
  }
  if (explicitHomeDir !== undefined && explicitHomeDir !== null && explicitHomeDir !== '') {
    if (
      typeof explicitHomeDir !== 'string' ||
      explicitHomeDir.includes('..') ||
      explicitHomeDir.endsWith('/') ||
      explicitHomeDir.includes('\0')
    ) {
      throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    }
    if (nodeOs === 'linux') {
      const ok =
        LINUX_HOME_DIR_RE.test(explicitHomeDir) ||
        (sshUser === 'root' && explicitHomeDir === '/root')
      if (!ok) throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
      return explicitHomeDir
    }
    if (
      !DARWIN_HOME_DIR_RE.test(explicitHomeDir) ||
      explicitHomeDir === '/Users/.'
    ) {
      throw new Error('REMOTE_NODE_HOME_DIR_INVALID')
    }
    return explicitHomeDir
  }
  if (nodeOs === 'darwin') return `/Users/${sshUser}`
  return sshUser === 'root' ? '/root' : `/home/${sshUser}`
}

export function resolveRemoteTaskRootPrefix(
  sshUser: string,
  nodeOs: RemoteNodeOs = 'linux',
  explicitHomeDir?: string | null,
): string {
  return `${resolveRemoteHomeDir(sshUser, nodeOs, explicitHomeDir)}/oc-remotedrv-`
}
