import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import {
  isPathWithinAnyWorkspace,
  isPathWithinWorkspace,
  resolveExistingOrAncestorRealpath,
} from './guard.mjs'

export const APPROVAL_TIMEOUT_MS = 120_000

export const REQUIRED_APPROVAL_KINDS = Object.freeze([
  'delete-directory',
  'git-reset-hard',
  'git-push-force',
  'rm-rf',
  'format',
  'system-disk',
])

export const READONLY_TOOL_KINDS = Object.freeze([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
])

const READONLY_BASH_COMMANDS = Object.freeze(['ls', 'cat', 'rg', 'find'])
const READONLY_GIT_SUBCOMMANDS = Object.freeze(['status', 'log', 'diff'])
const FIND_WRITE_FLAGS = Object.freeze([
  '-fprintf',
  '-fprint',
  '-fprint0',
  '-fls',
  '-ok',
  '-okdir',
  '-exec',
  '-execdir',
  '-delete',
])
const RG_PRE_FLAGS = Object.freeze(['--pre', '--pre-glob'])

const WIN32_SYSTEM_ROOTS = Object.freeze(['C:\\Windows', 'C:\\Windows\\System32'])
const POSIX_SYSTEM_ROOTS = Object.freeze(['/bin', '/etc', '/usr', '/sbin', '/System'])

const SENSITIVE_CREDENTIAL_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
])

const SENSITIVE_CREDENTIAL_DIR_SEQUENCES = Object.freeze([
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['.config', 'google-chrome'],
  ['.config', 'chromium'],
  ['.config', 'bravesoftware'],
  ['.config', 'microsoft-edge'],
  ['.mozilla', 'firefox'],
  ['library', 'application support', 'google', 'chrome'],
  ['library', 'application support', 'chromium'],
  ['library', 'application support', 'microsoft edge'],
  ['library', 'application support', 'bravesoftware'],
  ['library', 'application support', 'firefox', 'profiles'],
  ['library', 'keychains'],
  ['library', 'cookies'],
  ['appdata', 'local', 'google', 'chrome', 'user data'],
  ['appdata', 'local', 'microsoft', 'edge', 'user data'],
  ['appdata', 'local', 'bravesoftware'],
  ['appdata', 'local', 'chromium', 'user data'],
  ['appdata', 'roaming', 'mozilla', 'firefox', 'profiles'],
])

const SENSITIVE_CREDENTIAL_FILENAMES = new Set([
  '.npmrc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'application_default_credentials.json',
])

const SAFE_ENV_SUFFIXES = new Set([
  'example',
  'sample',
  'template',
  'defaults',
  'schema',
  'dist',
  'test',
  'ci',
])

const SENSITIVE_KEY_EXTS = Object.freeze(['.pem', '.key', '.p12', '.pfx'])
const SENSITIVE_WRITE_KEY_EXTS = Object.freeze([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.crt',
  '.cer',
  '.der',
  '.p8',
  '.jks',
  '.keystore',
])
const SENSITIVE_GIT_SEQUENCES = Object.freeze([
  ['.git', 'config'],
  ['.git', 'hooks'],
])

function expandHomeShorthand(rawPath, { platform = process.platform, env = process.env, homeDir } = {}) {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed) return ''
  const resolvedHome =
    (typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '') ||
    (platform === 'win32' ? (env.USERPROFILE || '') : (env.HOME || '')) ||
    os.homedir()
  if (trimmed === '~' || trimmed === '~/' || trimmed === '~\\') {
    return resolvedHome || trimmed
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    if (!resolvedHome) return trimmed
    const join = platform === 'win32' ? path.win32.join : path.posix.join
    return join(resolvedHome, trimmed.slice(2))
  }
  if (/^\$(?:HOME|\{HOME\})[\\/]/.test(trimmed) && resolvedHome) {
    const rest = trimmed.replace(/^\$(?:HOME|\{HOME\})[\\/]/, '')
    const join = platform === 'win32' ? path.win32.join : path.posix.join
    return join(resolvedHome, rest)
  }
  if (/^%USERPROFILE%[\\/]/i.test(trimmed) && resolvedHome) {
    return path.win32.join(resolvedHome, trimmed.replace(/^%USERPROFILE%[\\/]/i, ''))
  }
  if (/^%APPDATA%[\\/]/i.test(trimmed) && env.APPDATA) {
    return path.win32.join(env.APPDATA, trimmed.replace(/^%APPDATA%[\\/]/i, ''))
  }
  if (/^%LOCALAPPDATA%[\\/]/i.test(trimmed) && env.LOCALAPPDATA) {
    return path.win32.join(env.LOCALAPPDATA, trimmed.replace(/^%LOCALAPPDATA%[\\/]/i, ''))
  }
  return trimmed
}

function hasSegmentSequence(segments, sequence) {
  if (segments.length < sequence.length) return false
  for (let i = 0; i <= segments.length - sequence.length; i += 1) {
    let matched = true
    for (let j = 0; j < sequence.length; j += 1) {
      if (segments[i + j] !== sequence[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

function matchesSensitiveCredentialPattern(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false
  const unified = candidatePath.trim().replace(/\\/g, '/').toLowerCase()
  const segments = unified.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (segments.length === 0) return false
  for (const seg of segments) {
    if (SENSITIVE_CREDENTIAL_DIR_SEGMENTS.has(seg)) return true
  }
  for (const seq of SENSITIVE_CREDENTIAL_DIR_SEQUENCES) {
    if (hasSegmentSequence(segments, seq)) return true
  }
  const base = segments[segments.length - 1]
  if (SENSITIVE_CREDENTIAL_FILENAMES.has(base)) return true
  if (base === '.env') return true
  if (base.startsWith('.env.')) {
    const suffix = base.slice('.env.'.length)
    if (suffix && !SAFE_ENV_SUFFIXES.has(suffix)) return true
  }
  if (SENSITIVE_KEY_EXTS.some((ext) => base.endsWith(ext) && base.length > ext.length)) {
    return true
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) return true
  return false
}

export function isSensitiveCredentialPath(rawPath, options = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false
  const platform = options.platform || process.platform
  const expanded = expandHomeShorthand(rawPath, options)
  if (matchesSensitiveCredentialPattern(rawPath) || matchesSensitiveCredentialPattern(expanded)) {
    return true
  }
  if (platform === process.platform) {
    try {
      const real = resolveExistingOrAncestorRealpath(expanded, { platform })
      if (matchesSensitiveCredentialPattern(real)) return true
    } catch {
      /* ignore: unresolved path already evaluated lexically above */
    }
  }
  return false
}

function matchesSensitiveWritePattern(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false
  if (matchesSensitiveCredentialPattern(candidatePath)) return true
  const unified = candidatePath.trim().replace(/\\/g, '/').toLowerCase()
  const segments = unified.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (segments.length === 0) return false
  for (const seq of SENSITIVE_GIT_SEQUENCES) {
    if (hasSegmentSequence(segments, seq)) return true
  }
  const base = segments[segments.length - 1]
  if (base === '.env' || base.startsWith('.env.')) return true
  if (SENSITIVE_WRITE_KEY_EXTS.some((ext) => base.endsWith(ext) && base.length > ext.length)) {
    return true
  }
  return false
}

export function isSensitiveWritePath(rawPath, options = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false
  const platform = options.platform || process.platform
  const expanded = expandHomeShorthand(rawPath, options)
  if (matchesSensitiveWritePattern(rawPath) || matchesSensitiveWritePattern(expanded)) {
    return true
  }
  if (platform === process.platform) {
    try {
      const real = resolveExistingOrAncestorRealpath(expanded, { platform })
      if (matchesSensitiveWritePattern(real)) return true
    } catch {
      /* ignore: unresolved path already evaluated lexically above */
    }
  }
  return false
}

function extractWorkspaceRoots(detail = {}) {
  const roots = []
  if (Array.isArray(detail.workspaceRoots)) {
    for (const r of detail.workspaceRoots) {
      if (typeof r === 'string' && r.trim().length > 0 && !roots.includes(r.trim())) {
        roots.push(r.trim())
      }
    }
  }
  if (typeof detail.workspaceRoot === 'string' && detail.workspaceRoot.trim().length > 0) {
    const single = detail.workspaceRoot.trim()
    if (!roots.includes(single)) roots.push(single)
  }
  return roots
}

function isSensitiveOutsideWorkspace(candidatePath, workspaceRoots, { platform = process.platform } = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false
  const expanded = expandHomeShorthand(candidatePath, { platform })
  if (workspaceRoots.length > 0 && isPathWithinAnyWorkspace(workspaceRoots, expanded, { platform })) {
    return false
  }
  return isSensitiveCredentialPath(candidatePath, { platform })
}

function extractShellArgs(command) {
  const raw = String(command || '').trim()
  if (!raw) return []
  const args = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = ''
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        i += 1
        cur += raw[i]
      } else {
        cur += ch
      }
    } else if (ch === '\'' || ch === '"') {
      quote = ch
    } else if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === ' ') {
      i += 1
      cur += ' '
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        args.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur.length > 0) args.push(cur)
  return args
}

function readonlyBashTargetsSensitiveCredential(command, workspaceRoots, { platform = process.platform } = {}) {
  const args = extractShellArgs(command)
  if (args.length <= 1) return false
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg) continue
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      if (eq > 0 && eq < arg.length - 1) {
        const val = arg.slice(eq + 1)
        if (isSensitiveOutsideWorkspace(val, workspaceRoots, { platform })) return true
      }
      continue
    }
    if (isSensitiveOutsideWorkspace(arg, workspaceRoots, { platform })) return true
  }
  return false
}

function asText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(asText).join(' ')
  return String(value)
}

function collectText({ kind, detail = {}, command } = {}) {
  return [kind, command, detail.command, detail.argv, detail.path, detail.target]
    .map(asText)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isDriveRoot(value, platform) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (platform === 'win32') return /^[a-z]:\\?$/i.test(value.trim())
  return value === '/' || value === '~' || value === '~/'
}

function isUserProfileRoot(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '~' || trimmed === '~/') return true
  return /^[a-z]:\\Users\\[^\\]+\\?$/i.test(trimmed)
}

function isSystemPath(value, platform) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (isDriveRoot(value, platform) || isUserProfileRoot(value)) return true
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(value)) return false
  const roots = platform === 'win32' ? WIN32_SYSTEM_ROOTS : POSIX_SYSTEM_ROOTS
  const identity = (input) => input
  return roots.some((root) =>
    isPathWithinWorkspace(root, value, { platform, realpath: identity, resolveRelative: false }),
  )
}

function tokenize(command) {
  return String(command || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
}

function flagLetters(tokens) {
  const letters = []
  for (const token of tokens) {
    if (!token.startsWith('-') || token.startsWith('--')) continue
    for (const ch of token.slice(1)) {
      if (/[a-zA-Z]/.test(ch)) letters.push(ch.toLowerCase())
    }
  }
  return letters
}

function hasLongFlag(tokens, name) {
  return tokens.some((token) => token === name || token.startsWith(`${name}=`))
}

function isRmRecursive(tokens) {
  if (!tokens.length) return false
  const cmd = tokens[0].toLowerCase().replace(/\.exe$/i, '')
  if (cmd !== 'rm') return false
  const letters = flagLetters(tokens)
  return letters.includes('r') || hasLongFlag(tokens, '--recursive')
}

function isRmForceRecursive(tokens) {
  if (!isRmRecursive(tokens)) return false
  const letters = flagLetters(tokens)
  return letters.includes('f') || hasLongFlag(tokens, '--force') || true
}

function classifyShellDestructive(text, tokens) {
  if (isRmRecursive(tokens) || isRmForceRecursive(tokens)) return 'rm-rf'
  if (/\brm\s+--recursive\b/i.test(text)) return 'rm-rf'
  if (/\bremove-item\b/i.test(text) && /(^|\s)-(recurse|r)(?=\s|$)/i.test(text)) return 'rm-rf'
  if (/\bdel\s+\/s\b/i.test(text)) return 'delete-directory'
  if (/\b(rd|rmdir)\s+\/s\b/i.test(text)) return 'delete-directory'
  if (/\bgit\s+reset\b.*--hard/.test(text)) return 'git-reset-hard'
  if (/\bgit\s+push\b.*(--force\b|--force-with-lease\b|\s-f\b)/.test(text)) return 'git-push-force'
  if (/\bgit\s+clean\b.*(-[a-z]*f|-f|--force)/i.test(text) && /\bgit\s+clean\b.*(-[a-z]*d|-d)/i.test(text)) {
    return 'git-reset-hard'
  }
  if (/\bgit\s+checkout\s+--\s+\./.test(text) || /\bgit\s+restore\s+\./.test(text)) return 'git-reset-hard'
  if (/\bgit\s+branch\s+-d\b/.test(text)) return 'git-reset-hard'
  if (/\bformat\s+[a-z]:|\bmkfs\b|\bdiskpart\b/.test(text)) return 'format'
  return null
}

function hasShellMeta(command) {
  // Inspect the original command. LF, CRLF, and standalone CR are structural,
  // not ordinary whitespace; they must be detected before collapse/trim.
  return /[|&;`$<>()\n\r]/.test(command)
}

function tokenMatchesFlag(token, flag) {
  return token === flag || token.startsWith(`${flag}=`)
}

function hasRgPreprocessor(tokens) {
  return tokens.some((token) => RG_PRE_FLAGS.some((flag) => tokenMatchesFlag(token, flag)))
}

function hasFindWriteFlag(tokens) {
  return tokens.some((token) => FIND_WRITE_FLAGS.includes(token))
}

function hasGitOutputRedirect(tokens) {
  return tokens.some(
    (token) =>
      token === '-o' ||
      token.startsWith('-o=') ||
      /^--ou(?:t(?:p(?:u(?:t)?)?)?)?(?:=|$)/.test(token),
  )
}

export function isReadonlyBash(command) {
  const raw = String(command || '')
  if (hasShellMeta(raw)) return false
  const trimmed = raw.replace(/\s+/g, ' ').trim()
  if (!trimmed) return false
  const tokens = tokenize(trimmed)
  const cmd = tokens[0].toLowerCase().replace(/\.exe$/i, '')
  if (cmd === 'git') {
    const sub = (tokens[1] || '').toLowerCase()
    if (!READONLY_GIT_SUBCOMMANDS.includes(sub)) return false
    if (hasGitOutputRedirect(tokens)) return false
    return true
  }
  if (cmd === 'find') {
    if (hasFindWriteFlag(tokens)) return false
    return true
  }
  if (cmd === 'rg' || cmd === 'grep') {
    if (hasRgPreprocessor(tokens)) return false
    return true
  }
  return READONLY_BASH_COMMANDS.includes(cmd)
}

function isReadonlyToolKind(kind) {
  if (typeof kind !== 'string' || !kind) return false
  return READONLY_TOOL_KINDS.some((name) => name.toLowerCase() === kind.toLowerCase())
}

function allowResult(reason, { readOnly = true } = {}) {
  return { needsApproval: false, reason, readOnly }
}

function denyResult(reason) {
  return { needsApproval: true, reason, readOnly: false }
}

export function classifyDestructiveOp({ kind, detail = {}, command, platform = process.platform } = {}) {
  const toolName = typeof detail.toolName === 'string' && detail.toolName ? detail.toolName : kind
  const text = collectText({ kind, detail, command })
  const lower = text.toLowerCase()
  const targetPath = typeof detail.path === 'string' ? detail.path : typeof detail.target === 'string' ? detail.target : ''
  const tokens = tokenize(command || detail.command || '')

  if (typeof kind === 'string' && REQUIRED_APPROVAL_KINDS.includes(kind)) {
    return denyResult(kind)
  }

  const shellReason = classifyShellDestructive(lower, tokens)
  if (shellReason) return denyResult(shellReason)

  if (kind === 'system-disk' || isSystemPath(targetPath, platform) || isDriveRoot(targetPath, platform) || isUserProfileRoot(targetPath)) {
    if (targetPath) return denyResult('system-disk')
  }

  const writeKind = typeof toolName === 'string' ? toolName.toLowerCase() : ''
  const workspaceRoots = extractWorkspaceRoots(detail)
  if ((writeKind === 'write' || writeKind === 'edit') && workspaceRoots.length > 0 && targetPath) {
    const expandedTarget = expandHomeShorthand(targetPath, { platform })
    const inside = isPathWithinAnyWorkspace(workspaceRoots, expandedTarget, { platform })
    if (!inside) return denyResult('workspace-escape')
    if (isSensitiveWritePath(expandedTarget, { platform })) {
      return denyResult('sensitive-credential')
    }
    return allowResult('workspace-write', { readOnly: false })
  }

  if (isReadonlyToolKind(toolName)) {
    if (String(toolName).toLowerCase() === 'webfetch') {
      const method = String(detail.method || command || 'GET').toUpperCase()
      if (method && method !== 'GET' && method !== 'HEAD') return denyResult('unknown')
    }
    const readTargets = [targetPath, detail.file_path, detail.directory, detail.dir, detail.pattern]
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
    for (const candidate of readTargets) {
      if (isSensitiveOutsideWorkspace(candidate, workspaceRoots, { platform })) {
        return denyResult('sensitive-credential')
      }
    }
    return allowResult('read-only')
  }

  const looksLikeShell = writeKind === 'bash' || writeKind === 'shell' || Boolean(command || detail.command)
  const effectiveCommand = command || detail.command || ''
  if (looksLikeShell && isReadonlyBash(effectiveCommand)) {
    if (readonlyBashTargetsSensitiveCredential(effectiveCommand, workspaceRoots, { platform })) {
      return denyResult('sensitive-credential')
    }
    return allowResult('read-only')
  }

  if (looksLikeShell) return denyResult('unknown')
  return denyResult('unknown')
}

function randomOpId() {
  return `op-${crypto.randomBytes(8).toString('hex')}`
}

/**
 * Host-side approval engine (design §7.2.3).
 * Default deny, 120s timeout deny. Unknown ops require approval.
 */
export function createApprovalController({
  timeoutMs = APPROVAL_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  prompt = async () => {},
  audit = () => {},
  now = () => Date.now(),
} = {}) {
  const pending = new Map()

  function finish(id, approved, reason) {
    const item = pending.get(id)
    if (!item) return { ok: false, error: 'unknown-op', approved: false }
    pending.delete(id)
    if (item.timer) clearTimer(item.timer)
    const result = { ok: true, approved: approved === true, reason, id }
    try {
      audit({
        event: approved === true ? 'approval_granted' : 'approval_denied',
        id,
        kind: item.kind,
        reason,
      })
    } catch {
      /* audit must not throw into the waiter */
    }
    item.resolve(result)
    return result
  }

  async function requestApproval({ kind, detail = {}, command } = {}) {
    const classified = classifyDestructiveOp({ kind, detail, command })
    const id = randomOpId()
    const request = {
      id,
      kind: kind || classified.reason,
      detail,
      command: command || '',
      needsApproval: classified.needsApproval,
      classified: classified.reason,
      readOnly: classified.readOnly === true,
      createdAt: now(),
    }

    const outcome = await new Promise((resolve) => {
      const timer = setTimer(() => {
        finish(id, false, 'timeout')
      }, timeoutMs)
      pending.set(id, { ...request, timer, resolve })
      Promise.resolve(prompt(request)).catch(() => {
        finish(id, false, 'prompt-failed')
      })
    })
    return outcome
  }

  return {
    classify: classifyDestructiveOp,
    requestApproval,
    approve(id) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'invalid-id', approved: false }
      if (!pending.has(id)) return { ok: false, error: 'unknown-op', approved: false }
      return finish(id, true, 'approved')
    },
    deny(id) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'invalid-id', approved: false }
      if (!pending.has(id)) return { ok: false, error: 'unknown-op', approved: false }
      return finish(id, false, 'denied')
    },
    hasPending(id) {
      return pending.has(id)
    },
    pendingCount() {
      return pending.size
    },
  }
}
