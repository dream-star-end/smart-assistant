/**
 * Shell command parsing, target extraction, and safe workspace build-clean
 * classification helpers for Action Policy evaluation.
 *
 * Extracted from `actionPolicy.ts` to keep both modules cleanly under 800 lines.
 */

const SAFE_BUILD_CLEAN_DIR_NAMES: ReadonlySet<string> = new Set([
  'dist',
  'build',
  'out',
  '.next',
  '.vite',
  '.turbo',
  'coverage',
  'tmp',
])

const SAFE_RM_FLAGS: ReadonlySet<string> = new Set([
  '-r',
  '-R',
  '-f',
  '-v',
  '-rf',
  '-fr',
  '-Rf',
  '-fR',
  '-rfv',
  '-frv',
  '-rvf',
  '-fvr',
  '-vrf',
  '-vfr',
  '--recursive',
  '--force',
  '--verbose',
  '--',
])

const SAFE_REL_PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/
const SHELL_META_CHARS_RE = /[$`*?[\]{}~;|&<>\\]/

/**
 * Quote-aware shell command splitter: splits compound pipelines (`;`, `&&`, `||`, `|`, `\n`)
 * and extracts `$(...)` / backtick subshells so EVERY action in a compound command is
 * evaluated independently and the strictest tier wins.
 */
export function splitShellCommandSegments(command: string): string[] {
  if (!command || !command.trim()) return []
  const segments: string[] = []
  const subshells: string[] = []

  let cur = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  const flush = () => {
    const trimmed = cur.trim()
    if (trimmed) segments.push(trimmed)
    cur = ''
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    const next = command[i + 1] ?? ''

    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      cur += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      cur += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      cur += ch
      continue
    }

    // Extract `$( ... )` subshells (outside single quotes)
    if (!inSingle && ch === '$' && next === '(') {
      let depth = 1
      let j = i + 2
      let inner = ''
      while (j < command.length && depth > 0) {
        const c = command[j]!
        if (c === '(') depth += 1
        else if (c === ')') depth -= 1
        if (depth > 0) inner += c
        j += 1
      }
      if (inner.trim()) subshells.push(inner.trim())
      cur += command.slice(i, j)
      i = j - 1
      continue
    }

    // Extract backtick subshells (outside single quotes)
    if (!inSingle && ch === '`') {
      let j = i + 1
      let inner = ''
      while (j < command.length && command[j] !== '`') {
        inner += command[j]!
        j += 1
      }
      if (inner.trim()) subshells.push(inner.trim())
      cur += command.slice(i, j + 1)
      i = j
      continue
    }

    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n') {
        flush()
        continue
      }
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        flush()
        i += 1
        continue
      }
      if (ch === '|') {
        flush()
        continue
      }
    }

    cur += ch
  }
  flush()

  // Recursively expand any captured subshells
  for (const sub of subshells) {
    for (const part of splitShellCommandSegments(sub)) {
      if (!segments.includes(part)) segments.push(part)
    }
  }
  return segments
}

/** Normalize quoted command wrapper prefixes like `bash -c "..."` or `sh -lc '...'` for inspection. */
export function unwrapShellSubcommand(segment: string): string {
  const m = /^(?:sudo\s+)?(?:env\s+(?:\w+=\S+\s+)*)?(?:ba|z|da)?sh\s+-[a-zA-Z]*c\s+(['"])([\s\S]+)\1\s*$/i.exec(
    segment.trim(),
  )
  return m ? m[2]! : segment
}

/**
 * Simple quote-aware shell word tokenizer used strictly for safe build-clean exemption.
 * Returns null if quotes are unbalanced or unsafe shell metacharacters are present.
 */
function tokenizeSimpleCommand(segment: string): string[] | null {
  const trimmed = segment.trim()
  if (!trimmed || SHELL_META_CHARS_RE.test(trimmed)) return null
  const tokens: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (quote !== null) return null
  if (cur.length > 0) tokens.push(cur)
  return tokens
}

function isSafeBuildCleanTarget(rawTarget: string): boolean {
  if (!rawTarget || rawTarget.startsWith('/') || rawTarget.startsWith('~') || rawTarget.startsWith('-')) {
    return false
  }
  if (rawTarget.includes('..') || SHELL_META_CHARS_RE.test(rawTarget)) return false
  let normalized = rawTarget
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  if (!normalized) return false
  const parts = normalized.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..' || !SAFE_REL_PATH_SEGMENT_RE.test(p))) {
    return false
  }
  const last = parts[parts.length - 1]!
  if (SAFE_BUILD_CLEAN_DIR_NAMES.has(last)) return true
  if (parts.length >= 2 && parts[parts.length - 2] === 'node_modules' && last === '.cache') {
    return true
  }
  return false
}

/**
 * Returns true ONLY when a shell segment is a plain non-sudo `rm` recursively cleaning
 * workspace-relative build artifact directories (`dist`, `build`, `out`, `.next`, `.vite`,
 * `.turbo`, `coverage`, `node_modules/.cache`, `tmp`).
 *
 * Fail-closed: rejects `sudo`, absolute paths, `~`, `$HOME`, `..`, wildcards, subshells,
 * unknown flags, or any mixed non-build target (e.g. `rm -rf dist src`).
 */
export function isSafeBuildCleanRmSegment(segment: string): boolean {
  const tokens = tokenizeSimpleCommand(segment)
  if (!tokens || tokens.length < 2) return false
  if (tokens[0] !== 'rm') return false
  let seenDoubleDash = false
  const targets: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (!seenDoubleDash && tok === '--') {
      seenDoubleDash = true
      continue
    }
    if (!seenDoubleDash && tok.startsWith('-')) {
      if (!SAFE_RM_FLAGS.has(tok)) return false
      continue
    }
    targets.push(tok)
  }
  if (targets.length === 0) return false
  return targets.every(isSafeBuildCleanTarget)
}
