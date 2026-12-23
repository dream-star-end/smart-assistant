/**
 * Pure cross-platform workspace boundary guard, glob compiler, file walker,
 * shell resolver, and process-tree terminator for `DesktopNodeToolHost`.
 * Lives in `rt-exec-env` (rank 0): zero `syncIo`, zero `R3-env`, zero `emptyCatch`.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { constants as fsConstants, type Dirent } from 'node:fs'
import { access, lstat, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Cc5HostTool } from './remoteToolCatalog.js'
import type { Cc5ToolResult } from './remoteToolPrimitives.js'

export const DESKTOP_EXEC_ENV_FLAG = 'OPENCLAUDE_DESKTOP_EXEC_ENV'
export const DESKTOP_NODE_TOOL_NAMES = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'] as const
export const DEFAULT_MAX_GLOB_VISITED = 20_000
const SKIP_WALK_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules'])

export const DESKTOP_TOOL_SCHEMAS: readonly Cc5HostTool[] = [
  {
    name: 'Read',
    description: 'Read a UTF-8 text file inside the authorized workspace with line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to read.' },
        offset: { type: 'integer', minimum: 1, description: '1-based starting line number.' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to read.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write',
    description: 'Create or overwrite a UTF-8 text file inside the authorized workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to write.' },
        content: { type: 'string', description: 'Full file contents to write.' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'Edit',
    description: 'Perform exact string replacement in an existing file inside the authorized workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to edit.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace all occurrences when true.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'Glob',
    description: 'Find files matching a glob pattern inside the authorized workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g. **/*.ts).' },
        path: { type: 'string', description: 'Optional directory within workspace to search.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Grep',
    description: 'Search file contents with a regular expression inside the authorized workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern.' },
        path: { type: 'string', description: 'Optional file or directory within workspace.' },
        glob: { type: 'string', description: 'Optional filename glob filter.' },
        '-i': { type: 'boolean', description: 'Case-insensitive search.' },
        output_mode: {
          type: 'string',
          enum: ['files_with_matches', 'content', 'count'],
          description: 'Output format.',
        },
        head_limit: { type: 'integer', minimum: 1, description: 'Maximum result lines/entries.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Bash',
    description: 'Execute a shell command inside the authorized workspace working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        timeout: { type: 'integer', minimum: 100, description: 'Timeout in milliseconds.' },
        cwd: { type: 'string', description: 'Optional working directory inside workspace.' },
      },
      required: ['command'],
    },
  },
]

export function isDesktopExecEnvEnabled(env?: NodeJS.ProcessEnv): boolean {
  return env?.[DESKTOP_EXEC_ENV_FLAG]?.trim() === '1'
}

// Lane startup merges the host environment back in after prompt construction.
// Never pass local IPC credentials, the egress proxy or Electron launch controls
// through to an approved user command. Windows environment names ignore case.
const PRIVATE_SHELL_ENV =
  /^(?:OC_|OPENCLAUDE_|CLARVY_|ANTHROPIC_AUTH_TOKEN$|ANTHROPIC_BASE_URL$|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i

export function desktopShellEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !PRIVATE_SHELL_ENV.test(key)))
}

export function resolveDesktopExecutionRoot(env?: NodeJS.ProcessEnv): string {
  const home = env?.OPENCLAUDE_HOME?.trim()
  return home ? join(home, '.cc5-native-tools') : join(tmpdir(), 'openclaude-desktop-tools')
}

export function parseWorkspaceAddDirs(
  raw: string | undefined,
  pathDelimiter: string = delimiter,
): string[] {
  const trimmed = raw?.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      }
    } catch {
      /* fall back to delimiter split */
    }
  }
  const splitToken = trimmed.includes('\n') ? /\r?\n/ : pathDelimiter
  return trimmed
    .split(splitToken)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function textResult(text: string, isError = false): Cc5ToolResult {
  return { content: [{ type: 'text', text }], isError }
}

export function toPosixPath(p: string): string {
  return p.split('\\').join('/')
}

export function normalizeForPlatform(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? p.toLowerCase() : p
}

export function isPathWithinAnyRoot(
  candidatePath: string,
  roots: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizeForPlatform(resolve(candidatePath), platform)
  return roots.some((rootPath) => {
    const normRoot = normalizeForPlatform(resolve(rootPath), platform)
    const rel = relative(normRoot, normCandidate)
    if (rel === '') return true
    if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
      return false
    }
    return !isAbsolute(rel)
  })
}

export async function resolveExistingOrAncestorRealpath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath)
  const missingTail: string[] = []
  let cursor = abs
  while (true) {
    try {
      const real = await realpath(cursor)
      return missingTail.length > 0 ? resolve(real, ...missingTail.reverse()) : real
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      missingTail.push(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
      cursor = parent
    }
  }
}

export async function resolveGuardedWorkspacePath(
  rawPath: unknown,
  ctx: {
    readonly resolvedCwd: string
    readonly resolvedRoots: readonly string[]
    readonly platform: NodeJS.Platform
    readonly mustExist: boolean
    readonly fieldName?: string
  },
): Promise<{ readonly targetPath: string; readonly existed: boolean }> {
  const field = ctx.fieldName ?? 'file_path'
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new Error(`Invalid ${field}: must be a non-empty path`)
  }
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.resolvedCwd, rawPath)

  let linkStat: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    linkStat = await lstat(candidate)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (linkStat !== null) {
    let realTarget: string
    try {
      realTarget = await realpath(candidate)
    } catch {
      throw new Error(`Workspace boundary violation: unresolved symlink ${rawPath}`)
    }
    if (!isPathWithinAnyRoot(realTarget, ctx.resolvedRoots, ctx.platform)) {
      throw new Error(`Workspace boundary violation: ${rawPath} is outside authorized workspace`)
    }
    return { targetPath: realTarget, existed: true }
  }

  if (ctx.mustExist) {
    throw new Error(`File not found: ${rawPath}`)
  }

  const tailSegments: string[] = []
  let cursor = candidate
  while (true) {
    const parent = dirname(cursor)
    const seg = cursor.slice(parent.length).replace(/^[/\\]+/, '')
    if (seg) tailSegments.push(seg)
    if (parent === cursor) {
      throw new Error(`Workspace boundary violation: ${rawPath} has no existing workspace ancestor`)
    }
    cursor = parent
    let ancestorLstat: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      ancestorLstat = await lstat(cursor)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      continue
    }
    let realAncestor: string
    try {
      realAncestor = await realpath(cursor)
    } catch {
      throw new Error(`Workspace boundary violation: unresolved ancestor symlink for ${rawPath}`)
    }
    if (!ancestorLstat.isDirectory() && !ancestorLstat.isSymbolicLink()) {
      throw new Error(`Invalid parent path: ${cursor} is not a directory`)
    }
    if (!isPathWithinAnyRoot(realAncestor, ctx.resolvedRoots, ctx.platform)) {
      throw new Error(`Workspace boundary violation: ${rawPath} is outside authorized workspace`)
    }
    const reconstructed = resolve(realAncestor, ...tailSegments.reverse())
    if (!isPathWithinAnyRoot(reconstructed, ctx.resolvedRoots, ctx.platform)) {
      throw new Error(`Workspace boundary violation: ${rawPath} escapes authorized workspace`)
    }
    return { targetPath: reconstructed, existed: false }
  }
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosixPath(pattern).replace(/^\.\//, '')
  let out = '^'
  let i = 0
  while (i < normalized.length) {
    const ch = normalized[i]!
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i += 1
      }
    } else if (ch === '?') {
      out += '[^/]'
      i += 1
    } else if (ch === '{') {
      const closeIdx = normalized.indexOf('}', i + 1)
      if (closeIdx > i + 1) {
        const alts = normalized
          .slice(i + 1, closeIdx)
          .split(',')
          .map((part) => part.replace(/[.+^$|()[\]\\]/g, '\\$&'))
        out += `(?:${alts.join('|')})`
        i = closeIdx + 1
      } else {
        out += '\\{'
        i += 1
      }
    } else if (ch === '[') {
      const closeIdx = normalized.indexOf(']', i + 1)
      if (closeIdx > i + 1) {
        const body = normalized.slice(i + 1, closeIdx)
        out += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`
        i = closeIdx + 1
      } else {
        out += '\\['
        i += 1
      }
    } else if ('\\.+^$|()'.includes(ch)) {
      out += `\\${ch}`
      i += 1
    } else {
      out += ch
      i += 1
    }
  }
  return new RegExp(`${out}$`)
}

export async function walkWorkspaceFiles(
  baseDir: string,
  opts: {
    readonly resolvedRoots: readonly string[]
    readonly platform: NodeJS.Platform
    readonly maxFiles: number
    readonly signal: AbortSignal
  },
): Promise<{ readonly files: string[]; readonly truncated: boolean }> {
  const files: string[] = []
  const visitedDirs = new Set<string>()
  let visitedEntries = 0
  let truncated = false

  const walk = async (dir: string): Promise<void> => {
    if (opts.signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
    if (files.length >= opts.maxFiles || visitedEntries >= DEFAULT_MAX_GLOB_VISITED) {
      truncated = true
      return
    }
    let realDir: string
    try {
      realDir = await realpath(dir)
    } catch {
      return
    }
    if (!isPathWithinAnyRoot(realDir, opts.resolvedRoots, opts.platform)) return
    const key = normalizeForPlatform(realDir, opts.platform)
    if (visitedDirs.has(key)) return
    visitedDirs.add(key)

    let entries: Dirent[]
    try {
      entries = await readdir(realDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (opts.signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
      visitedEntries += 1
      if (visitedEntries > DEFAULT_MAX_GLOB_VISITED) {
        truncated = true
        return
      }
      if (SKIP_WALK_DIRS.has(entry.name)) continue
      const full = join(realDir, entry.name)
      if (entry.isSymbolicLink()) {
        let realTarget: string
        try {
          realTarget = await realpath(full)
        } catch {
          continue
        }
        if (!isPathWithinAnyRoot(realTarget, opts.resolvedRoots, opts.platform)) continue
        let targetStat: Awaited<ReturnType<typeof lstat>>
        try {
          targetStat = await lstat(realTarget)
        } catch {
          continue
        }
        if (targetStat.isDirectory()) await walk(realTarget)
        else if (targetStat.isFile()) {
          files.push(full)
          if (files.length >= opts.maxFiles) {
            truncated = true
            return
          }
        }
      } else if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        files.push(full)
        if (files.length >= opts.maxFiles) {
          truncated = true
          return
        }
      }
    }
  }

  await walk(baseDir)
  return { files, truncated }
}

export function killProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) return
  if (platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).unref()
    } catch {
      /* fallback to direct kill below */
    }
    try {
      child.kill()
    } catch {
      /* process already exited */
    }
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      /* process already exited */
    }
  }
  const hardKill = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* process already exited */
      }
    }
  }, 400)
  hardKill.unref()
}

async function fileExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveShellInvocation(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ readonly bin: string; readonly args: readonly string[] }> {
  if (platform === 'win32') {
    const gitBashCandidates = [
      env.OPENCLAUDE_GIT_BASH?.trim(),
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ].filter((p): p is string => Boolean(p))
    for (const candidate of gitBashCandidates) {
      if (await fileExecutable(candidate)) {
        return { bin: candidate, args: ['-c', command] }
      }
    }
    const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows'
    const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (await fileExecutable(ps)) {
      return { bin: ps, args: ['-NoProfile', '-NonInteractive', '-Command', command] }
    }
    return { bin: env.ComSpec?.trim() || 'cmd.exe', args: ['/d', '/s', '/c', command] }
  }
  if (await fileExecutable('/bin/bash')) {
    return { bin: '/bin/bash', args: ['-c', command] }
  }
  return { bin: '/bin/sh', args: ['-c', command] }
}
