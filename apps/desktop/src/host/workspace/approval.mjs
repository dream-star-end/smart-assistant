import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import {
  isPathWithinAnyWorkspace,
  isPathWithinWorkspace,
  resolveExistingOrAncestorRealpath,
} from './guard.mjs'

export const APPROVAL_TIMEOUT_MS = 120_000

// Prepared by the local Computer controller, not a tool's user-supplied arguments.
// None of these may be authorized through an existing workspace/session grant.
const COMPUTER_APPROVAL_KINDS = Object.freeze([
  'computer-access',
  'computer-capture',
  'computer-critical',
  'computer-risk',
])

export function isComputerTool(name) {
  return typeof name === 'string' && /^(?:mcp__ocbridge__)?computer$/i.test(name.trim())
}

export function isComputerApprovalInput(input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === 2 && Object.hasOwn(input, 'computerReason') && Object.hasOwn(input, 'summary') &&
    COMPUTER_APPROVAL_KINDS.includes(input.computerReason) &&
    typeof input.summary === 'string' && input.summary.length <= 200 && input.summary.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input.summary)
}

export const REQUIRED_APPROVAL_KINDS = Object.freeze([
  ...COMPUTER_APPROVAL_KINDS,
  'computer-invalid',
  'delete-directory',
  'git-reset-hard',
  'git-push-force',
  'rm-rf',
  'format',
  'system-disk',
])

export const HIGH_RISK_APPROVAL_REASONS = Object.freeze(
  new Set([
    ...REQUIRED_APPROVAL_KINDS,
    'workspace-escape',
    'sensitive-credential',
    'destructive-shell',
  ]),
)

export const READONLY_TOOL_KINDS = Object.freeze([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
])

const READONLY_BASH_COMMANDS = Object.freeze([
  'ls',
  'cat',
  'rg',
  'find',
  'pwd',
  'head',
  'tail',
  'wc',
  'stat',
  'which',
  'where',
  'file',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'tree',
  'du',
  'df',
])
const READONLY_GIT_SUBCOMMANDS = Object.freeze([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'shortlog',
])
const SAFE_WORKSPACE_SCRIPTS = /^(?:test|lint|typecheck|check)(?:[:._-][a-z0-9._-]+)?$/i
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
  // matchesSensitiveCredentialPattern already rejects .env and non-template suffixes.
  if (base === '.env.') return true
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

function extractShellArgs(command, { platform = process.platform } = {}) {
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
      } else if (ch === '\\' && quote === '"' && ['"', '\\', '$', '`'].includes(raw[i + 1])) {
        i += 1
        cur += raw[i]
      } else {
        cur += ch
      }
    } else if (ch === '\'' || ch === '"') {
      quote = ch
    } else if (ch === '\\' && i + 1 < raw.length && (platform !== 'win32' || raw[i + 1] === ' ')) {
      i += 1
      cur += raw[i]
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
  // An ambiguous option cannot be matched reliably against the flag denylist.
  if (args.some((arg) => arg.startsWith('-') && arg.includes('\\'))) return []
  return args
}

function readonlyBashTargetsSensitiveCredential(command, workspaceRoots, { platform = process.platform } = {}) {
  const segments = splitSafeAndChain(command, true)?.flatMap((segment) => segment.split('|')) || [String(command || '')]
  for (const segment of segments) {
    const args = extractShellArgs(segment, { platform })
    if (args.length <= 1) continue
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

function hasForbiddenShellMeta(command) {
  // Inspect the original command. LF, CRLF, and standalone CR are structural,
  // not ordinary whitespace; they must be detected before collapse/trim.
  return /[|;`$<>()\n\r]/.test(command)
}

/**
 * Split a command on top-level `&&` only when free of all forbidden shell
 * metacharacters (`|`, `;`, `` ` ``, `$`, `<`, `>`, `(`, `)`, `\n`, `\r`) and
 * free of lone `&` background operators. Only the readonly classifier opts in
 * to retaining pipelines for separate, strict validation of every filter.
 */
export function splitSafeAndChain(command, allowReadPipes = false) {
  const raw = String(command || '')
  if (!raw.trim() || hasForbiddenShellMeta(allowReadPipes ? raw.replaceAll('|', ' ') : raw)) return null
  const segments = []
  let current = ''
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '|' && (quote || raw[i - 1] === '\\')) return null
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += ch + raw[i + 1]
        i += 1
      } else {
        if (ch === quote) quote = ''
        current += ch
      }
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return null
    if (ch === '\\') {
      // Never let an escaped quote change where a command boundary is seen.
      if (i + 1 >= raw.length || /["'|&;#`$<>()]/.test(raw[i + 1])) return null
      current += ch + raw[i + 1]
      i += 1
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '&') {
      if (raw[i + 1] === '&' && raw[i + 2] !== '&') {
        const trimmed = current.trim()
        if (!trimmed) return null
        segments.push(trimmed)
        current = ''
        i += 1
        continue
      }
      return null
    }
    current += ch
  }
  if (quote) return null
  const tail = current.trim()
  if (!tail) return null
  segments.push(tail)
  return segments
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

function isReadonlyGitBranch(tokens) {
  const SAFE_FLAGS = new Set([
    '-a',
    '--all',
    '-r',
    '--remotes',
    '-v',
    '-vv',
    '--verbose',
    '-l',
    '--list',
    '--show-current',
    '--merged',
    '--no-merged',
    '--contains',
    '--no-contains',
    '--no-color',
    '--color',
    '--no-abbrev',
    '--abbrev',
    '--points-at',
  ])
  let allowNextArg = false
  for (let i = 2; i < tokens.length; i += 1) {
    const t = tokens[i]
    if (allowNextArg) {
      allowNextArg = false
      continue
    }
    if (t.startsWith('--sort=') || t.startsWith('--format=') || t.startsWith('--color=') || t.startsWith('--abbrev=')) {
      continue
    }
    if (SAFE_FLAGS.has(t)) {
      if (t === '--list' || t === '-l' || t === '--contains' || t === '--no-contains' || t === '--merged' || t === '--no-merged' || t === '--points-at') {
        allowNextArg = true
      }
      continue
    }
    return false
  }
  return true
}

function isReadonlyGitTag(tokens) {
  if (tokens.length === 2) return true
  let hasList = false
  for (let i = 2; i < tokens.length; i += 1) {
    const t = tokens[i]
    if (t === '-l' || t === '--list') {
      hasList = true
      continue
    }
    if (t.startsWith('--sort=') || t === '--merged' || t === '--no-merged' || t === '--contains' || /^-n\d*$/.test(t)) {
      continue
    }
    if (hasList && !t.startsWith('-')) continue
    return false
  }
  return true
}

function isReadonlyGitRemote(tokens) {
  if (tokens.length === 2) return true
  const sub = tokens[2].toLowerCase()
  return sub === '-v' || sub === '--verbose' || sub === 'show' || sub === 'get-url'
}

function isSingleReadonlyBash(segment, workspaceRoots, platform) {
  const tokens = extractShellArgs(segment, { platform })
  if (!tokens.length) return false
  const cmd = tokens[0].toLowerCase().replace(/\.exe$/i, '')
  if (cmd === 'git') {
    if (hasGitOutputRedirect(tokens)) return false
    let index = 1
    let changedDir = false
    while (tokens[index] === '--no-pager' || tokens[index] === '-C') {
      if (tokens[index++] === '--no-pager') continue
      const dir = tokens[index++]
      // Do not resolve multiple relative -C options against the wrong base.
      if (changedDir || !dir || !workspaceRoots.length || /["']{2}/.test(segment)) return false
      if (/^[-~]|[*?%{}\[\]]/.test(dir) || (platform !== 'win32' && dir.includes('\\'))) return false
      if (!isPathWithinWorkspace(workspaceRoots[0], dir, { platform })) return false
      if (!resolveCandidateInsideWorkspace(dir, workspaceRoots, { platform })) return false
      changedDir = true
    }
    tokens.splice(1, index - 1)
    const sub = (tokens[1] || '').toLowerCase()
    if (sub === 'branch') return isReadonlyGitBranch(tokens)
    if (sub === 'tag') return isReadonlyGitTag(tokens)
    if (sub === 'remote') return isReadonlyGitRemote(tokens)
    return READONLY_GIT_SUBCOMMANDS.includes(sub)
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

// Only stdin filters: no file operands (uniq can write its second operand),
// output flags, temporary directory overrides or external helper programs.
function isReadonlyFilter(stage, platform) {
  const [cmd, ...args] = extractShellArgs(stage, { platform })
  switch (cmd) {
    case 'head':
    case 'tail':
      return args.length === 0 || (args.length === 1 && /^-(?:[nc])?\d+$/.test(args[0])) ||
        (args.length === 2 && /^-[nc]$/.test(args[0]) && /^\d+$/.test(args[1]))
    case 'wc':
      return args.every((arg) => /^-[clLmw]+$/.test(arg))
    case 'sort':
      return args.every((arg) => /^-[bdfghinrstuV]+$/.test(arg))
    case 'uniq':
      return args.every((arg) => /^-[cdiu]+$/.test(arg))
    case 'cut':
      for (let i = 0; i < args.length; i++) {
        const flag = args[i].slice(0, 2)
        const value = args[i].slice(2) || args[++i]
        if (!value || (flag === '-d' ? value.length !== 1 : !/^-[bcf]$/.test(flag) || !/^[\d,-]+$/.test(value))) {
          return false
        }
      }
      return true
    default:
      return false
  }
}

export function isReadonlyBash(command, workspaceRoots = [], { platform = process.platform } = {}) {
  const segments = splitSafeAndChain(command, true)
  if (!segments) return false
  return segments.every((segment) => {
    const [source, ...filters] = segment.split('|')
    return isSingleReadonlyBash(source, workspaceRoots, platform) && filters.every((stage) => isReadonlyFilter(stage, platform))
  })
}

function resolveCandidateInsideWorkspace(rawArg, workspaceRoots, { platform = process.platform } = {}) {
  const expanded = expandHomeShorthand(rawArg, { platform })
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const candidate = pathApi.isAbsolute(expanded)
    ? expanded
    : pathApi.resolve(workspaceRoots[0], expanded)
  if (isSystemPath(candidate, platform) || isDriveRoot(candidate, platform) || isUserProfileRoot(candidate)) {
    return null
  }
  if (!isPathWithinAnyWorkspace(workspaceRoots, candidate, { platform })) {
    return null
  }
  if (isSensitiveWritePath(candidate, { platform })) {
    return null
  }
  return candidate
}

function isSafeWorkspaceMkdir(args, workspaceRoots, { platform = process.platform } = {}) {
  const SAFE_FLAGS = new Set(['-p', '--parents', '-v', '--verbose'])
  let pathCount = 0
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') continue
    if (arg.startsWith('-')) {
      if (!SAFE_FLAGS.has(arg)) return false
      continue
    }
    if (!resolveCandidateInsideWorkspace(arg, workspaceRoots, { platform })) return false
    pathCount += 1
  }
  return pathCount > 0
}

function isSafeWorkspaceDevCommand(segment, workspaceRoots, { platform = process.platform } = {}) {
  const args = extractShellArgs(segment, { platform })
  if (!args.length) return false
  const cmd = args[0].toLowerCase().replace(/\.exe$/i, '')

  if (cmd === 'mkdir') {
    return isSafeWorkspaceMkdir(args, workspaceRoots, { platform })
  }

  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
    const rest = args.slice(1)
    // Allow optional --prefix <dir> inside workspaceRoots
    let idx = 0
    while (idx < rest.length && rest[idx].startsWith('-')) {
      const flag = rest[idx]
      if (flag === '--prefix' || flag === '-C' || flag === '--dir') {
        const dir = rest[idx + 1]
        if (!dir || !resolveCandidateInsideWorkspace(dir, workspaceRoots, { platform })) return false
        idx += 2
        continue
      }
      if (flag.startsWith('--prefix=') || flag.startsWith('--dir=')) {
        const dir = flag.slice(flag.indexOf('=') + 1)
        if (!dir || !resolveCandidateInsideWorkspace(dir, workspaceRoots, { platform })) return false
        idx += 1
        continue
      }
      if (flag === '--silent' || flag === '-s' || flag === '--if-present') {
        idx += 1
        continue
      }
      return false
    }
    const sub = (rest[idx] || '').toLowerCase()
    const tail = rest.slice(idx + 1)
    if (tail.some((t) => /^--(?:fix|write|update|force|install)\b/i.test(t) || t === '-w' || t === '-u')) {
      return false
    }
    if (sub === 'test' || sub === 't') return true
    if (cmd !== 'npm' && SAFE_WORKSPACE_SCRIPTS.test(sub)) return true
    if (sub === 'run') {
      const scriptName = rest[idx + 1] || ''
      return SAFE_WORKSPACE_SCRIPTS.test(scriptName)
    }
    return false
  }

  if (cmd === 'npx') {
    const tool = (args[1] || '').toLowerCase()
    const rest = args.slice(2)
    if (tool === 'tsc') {
      const hasNoEmit = rest.some((t) => t === '--noemit' || t === '--noEmit')
      const hasWriteFlag = rest.some((t) => /^--(?:outDir|outFile|emitDeclarationOnly)/i.test(t))
      return hasNoEmit && !hasWriteFlag
    }
    if (tool === 'vitest' || tool === 'jest') {
      return !rest.some((t) => t === '-u' || t === '--update' || t === '--updateSnapshot')
    }
    if (tool === 'eslint') {
      return !rest.some((t) => /^--fix/.test(t) || t === '-o' || t === '--output-file' || t.startsWith('--output-file='))
    }
    if (tool === 'prettier') {
      return rest.includes('--check') && !rest.includes('--write') && !rest.includes('-w')
    }
    return false
  }

  if (cmd === 'node') {
    const rest = args.slice(1)
    if (rest.some((t) => t === '-e' || t === '--eval' || t === '-p' || t === '--print')) return false
    return rest.includes('--test') || rest.includes('--check')
  }

  if (cmd === 'pytest') {
    return !args.slice(1).some((t) => t.startsWith('--junitxml') || t.startsWith('--basetemp'))
  }

  if (cmd === 'go') {
    const sub = (args[1] || '').toLowerCase()
    return sub === 'test' || sub === 'vet'
  }

  if (cmd === 'cargo') {
    const sub = (args[1] || '').toLowerCase()
    return sub === 'test' || sub === 'check'
  }

  return false
}

export function isSafeWorkspaceBash(command, workspaceRoots, { platform = process.platform } = {}) {
  if (!Array.isArray(workspaceRoots) || workspaceRoots.length === 0) return false
  const segments = splitSafeAndChain(command)
  if (!segments) return false
  for (const seg of segments) {
    const tokens = tokenize(seg)
    if (classifyShellDestructive(seg.toLowerCase(), tokens)) return false
    if (readonlyBashTargetsSensitiveCredential(seg, workspaceRoots, { platform })) return false
    if (!isSingleReadonlyBash(seg, workspaceRoots, platform) && !isSafeWorkspaceDevCommand(seg, workspaceRoots, { platform })) {
      return false
    }
  }
  return true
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
  // Computer is never a read-only shell command, even for malformed input.
  if (isComputerTool(toolName) || isComputerTool(kind)) {
    return denyResult(isComputerApprovalInput(detail) ? detail.computerReason : 'computer-invalid')
  }

  const shellReason = classifyShellDestructive(lower, tokens)
  if (shellReason) return denyResult(shellReason)

  if (kind === 'system-disk' || isSystemPath(targetPath, platform) || isDriveRoot(targetPath, platform) || isUserProfileRoot(targetPath)) {
    if (targetPath) return denyResult('system-disk')
  }

  const writeKind = typeof toolName === 'string' ? toolName.toLowerCase() : ''
  const workspaceRoots = extractWorkspaceRoots(detail)
  if (
    (writeKind === 'write' || writeKind === 'edit' || writeKind === 'multiedit' || writeKind === 'notebookedit') &&
    workspaceRoots.length > 0 &&
    targetPath
  ) {
    const expandedTarget = expandHomeShorthand(targetPath, { platform })
    const inside = isPathWithinAnyWorkspace(workspaceRoots, expandedTarget, { platform })
    if (!inside) return denyResult('workspace-escape')
    // Resolve relative targets under the authorized workspace, not the app's cwd.
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const absoluteTarget = pathApi.resolve(workspaceRoots[0], expandedTarget)
    if (isSensitiveWritePath(expandedTarget, { platform }) || isSensitiveWritePath(absoluteTarget, { platform })) {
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
  if (looksLikeShell && isReadonlyBash(effectiveCommand, workspaceRoots, { platform })) {
    if (readonlyBashTargetsSensitiveCredential(effectiveCommand, workspaceRoots, { platform })) {
      return denyResult('sensitive-credential')
    }
    return allowResult('read-only')
  }

  if (looksLikeShell && workspaceRoots.length > 0 && isSafeWorkspaceBash(effectiveCommand, workspaceRoots, { platform })) {
    return allowResult('workspace-command', { readOnly: false })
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

  function finish(id, approved, reason, extra = {}) {
    const item = pending.get(id)
    if (!item) return { ok: false, error: 'unknown-op', approved: false }
    pending.delete(id)
    if (item.timer) clearTimer(item.timer)
    const result = {
      ok: true,
      approved: approved === true,
      reason,
      id,
      ...(extra.scope ? { scope: extra.scope } : {}),
      ...(extra.cancelled === true ? { cancelled: true } : {}),
    }
    try {
      audit({
        event:
          extra.cancelled === true
            ? 'approval_cancelled'
            : approved === true
              ? 'approval_granted'
              : 'approval_denied',
        id,
        kind: item.kind,
        reason,
        ...(extra.scope ? { scope: extra.scope } : {}),
      })
    } catch {
      /* audit must not throw into the waiter */
    }
    item.resolve(result)
    return result
  }

  async function requestApproval({ kind, detail = {}, command, onCreated, expiresAt } = {}) {
    const classified = classifyDestructiveOp({ kind, detail, command })
    const id = randomOpId()
    const createdAt = now()
    const deadlineAt = Math.min(createdAt + timeoutMs, Number.isFinite(expiresAt) ? expiresAt : Number.POSITIVE_INFINITY)
    if (deadlineAt <= createdAt) return { id, approved: false, reason: 'timeout' }
    const request = {
      id,
      kind: kind || classified.reason,
      detail,
      command: command || '',
      needsApproval: classified.needsApproval,
      classified: classified.reason,
      readOnly: classified.readOnly === true,
      createdAt,
      deadlineAt,
    }

    const outcome = await new Promise((resolve) => {
      const timer = setTimer(() => {
        finish(id, false, 'timeout')
      }, deadlineAt - createdAt)
      pending.set(id, { ...request, timer, resolve })
      try {
        onCreated?.(request)
      } catch {
        /* caller hook must not break approval */
      }
      Promise.resolve(prompt(request)).catch(() => {
        finish(id, false, 'prompt-failed')
      })
    })
    return outcome
  }

  return {
    classify: classifyDestructiveOp,
    requestApproval,
    approve(id, options = {}) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'invalid-id', approved: false }
      const request = pending.get(id)
      if (!request) return { ok: false, error: 'unknown-op', approved: false }
      if (now() >= request.deadlineAt) return finish(id, false, 'timeout')
      const scope = options?.scope === 'session' && !HIGH_RISK_APPROVAL_REASONS.has(request.classified)
        ? 'session' : 'once'
      return finish(id, true, 'approved', { scope })
    },
    deny(id) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'invalid-id', approved: false }
      if (!pending.has(id)) return { ok: false, error: 'unknown-op', approved: false }
      return finish(id, false, 'denied')
    },
    cancel(id, reason = 'resolved-remotely') {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'invalid-id', approved: false }
      if (!pending.has(id)) return { ok: false, error: 'unknown-op', approved: false }
      return finish(id, false, reason, { cancelled: true })
    },
    hasPending(id) {
      return pending.has(id)
    },
    pendingCount() {
      return pending.size
    },
  }
}
