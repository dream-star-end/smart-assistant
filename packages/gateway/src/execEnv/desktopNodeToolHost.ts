/**
 * Cross-platform pure Node.js ToolHost for Clarvy Desktop (`OPENCLAUDE_DESKTOP_EXEC_ENV=1`).
 *
 * Zero Python, zero Linux `prctl`/`pidfd`, zero `cli-node.js` subprocesses.
 * Lives in `rt-exec-env` (rank 0): zero `syncIo`, zero `R3-env`, zero `emptyCatch`, zero upward imports.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
const _lim = createLimitRegistry(), reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'truncate_with_ref') => (_lim.register({ id, domain: 'gateway.desktop_node_tool_host', tier, unit, rationale, onHit, owner: 'gateway-exec-env', value }), _lim.resolve(id))
import {
  DEFAULT_MAX_GLOB_VISITED,
  DESKTOP_EXEC_ENV_FLAG,
  DESKTOP_NODE_TOOL_NAMES,
  DESKTOP_TOOL_SCHEMAS,
  desktopShellEnvironment,
  globToRegExp,
  isDesktopExecEnvEnabled,
  isPathWithinAnyRoot,
  isRecord,
  killProcessTree,
  parseWorkspaceAddDirs,
  resolveDesktopExecutionRoot,
  resolveExistingOrAncestorRealpath,
  resolveGuardedWorkspacePath,
  resolveShellInvocation,
  textResult,
  toPosixPath,
  walkWorkspaceFiles,
} from './desktopNodeToolHelpers.js'
import type { Cc5HostProfile, Cc5HostTool } from './remoteToolCatalog.js'
import { DESKTOP_COMPUTER_TOOL, desktopComputerPort, runDesktopComputer, type DesktopComputerPort } from './desktopComputer.js'
import {
  CC5_TOOL_RESULT_MAX_BYTES,
  type Cc5ToolResult,
  assertCc5ToolResult,
  boundCc5ToolResult,
} from './remoteToolPrimitives.js'

export {
  DESKTOP_EXEC_ENV_FLAG,
  DESKTOP_NODE_TOOL_NAMES,
  isDesktopExecEnvEnabled,
  parseWorkspaceAddDirs,
  resolveDesktopExecutionRoot,
}

const DEFAULT_READ_LIMIT_LINES = 2_000
const DEFAULT_MAX_READ_BYTES = reg('gateway.desktop_node_tool_host.default_max_read_bytes', 512 * 1024, 'bytes', 'Bound file read bytes returned by desktop Node tool host', 'L0_physical')
const DEFAULT_MAX_GLOB_RESULTS = reg('gateway.desktop_node_tool_host.default_max_glob_results', 1_000, 'entries', 'Bound glob matches collected per workspace traversal')
const DEFAULT_MAX_GREP_MATCHES = reg('gateway.desktop_node_tool_host.default_max_grep_matches', 500, 'entries', 'Bound grep match lines returned per search')
const DEFAULT_MAX_GREP_FILES = reg('gateway.desktop_node_tool_host.default_max_grep_files', 2_000, 'files', 'Bound workspace files scanned by desktop grep')
const DEFAULT_MAX_GREP_FILE_BYTES = reg('gateway.desktop_node_tool_host.default_max_grep_file_bytes', 1024 * 1024, 'bytes', 'Skip reading oversized files during desktop grep', 'L0_physical')
const DEFAULT_BASH_TIMEOUT_MS = reg('gateway.desktop_node_tool_host.default_bash_timeout_ms', 120_000, 'ms', 'Default desktop shell command execution timeout', 'L2_budget', 'fail_loud')
const DEFAULT_MAX_BASH_TIMEOUT_MS = reg('gateway.desktop_node_tool_host.default_max_bash_timeout_ms', 600_000, 'ms', 'Hard ceiling on desktop shell command timeout', 'L1_protocol', 'fail_loud')
const DEFAULT_MAX_BASH_OUTPUT_BYTES = reg('gateway.desktop_node_tool_host.default_max_bash_output_bytes', 1024 * 1024, 'bytes', 'Bound captured stdout/stderr bytes from desktop shell subprocess', 'L0_physical')

export interface DesktopNodeToolHostOptions {
  /** Granted only by the desktop lane for a non-read-only main conversation. */
  readonly computerPort?: DesktopComputerPort
  readonly maxResultBytes?: number
  readonly defaultBashTimeoutMs?: number
  readonly maxBashTimeoutMs?: number
  readonly maxReadBytes?: number
  readonly maxGlobResults?: number
  readonly maxGrepMatches?: number
  readonly maxGrepFiles?: number
  readonly maxGrepFileBytes?: number
  readonly workspaceRoots?: readonly string[]
  readonly cwd?: string
  readonly platform?: NodeJS.Platform
}

interface InflightToolCall {
  readonly controller: AbortController
  child?: ChildProcess
}

export class DesktopNodeToolHost {
  private readonly env: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly maxResultBytes: number
  private readonly defaultBashTimeoutMs: number
  private readonly maxBashTimeoutMs: number
  private readonly maxReadBytes: number
  private readonly maxGlobResults: number
  private readonly maxGrepMatches: number
  private readonly maxGrepFiles: number
  private readonly maxGrepFileBytes: number
  private readonly rawCwd: string
  private readonly rawRoots: readonly string[]
  private readonly toolList: readonly Cc5HostTool[]
  private readonly computerPort?: DesktopComputerPort
  private readonly allowedToolNames: ReadonlySet<string>
  private readonly inflight = new Map<string, InflightToolCall>()
  private readonly readyPromise: Promise<void>
  private resolvedCwd = ''
  private resolvedRoots: readonly string[] = []
  private closing = false
  private closePromise?: Promise<void>

  constructor(
    profile: Cc5HostProfile,
    private readonly onPermission?: (
      request: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    environment?: NodeJS.ProcessEnv,
    options?: DesktopNodeToolHostOptions,
  ) {
    this.env = environment ? { ...environment } : {}
    this.platform = options?.platform ?? process.platform
    this.maxResultBytes = options?.maxResultBytes ?? CC5_TOOL_RESULT_MAX_BYTES
    this.defaultBashTimeoutMs = options?.defaultBashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS
    this.maxBashTimeoutMs = options?.maxBashTimeoutMs ?? DEFAULT_MAX_BASH_TIMEOUT_MS
    this.maxReadBytes = Math.min(options?.maxReadBytes ?? DEFAULT_MAX_READ_BYTES, this.maxResultBytes)
    this.maxGlobResults = options?.maxGlobResults ?? DEFAULT_MAX_GLOB_RESULTS
    this.maxGrepMatches = options?.maxGrepMatches ?? DEFAULT_MAX_GREP_MATCHES
    this.maxGrepFiles = options?.maxGrepFiles ?? DEFAULT_MAX_GREP_FILES
    this.maxGrepFileBytes = options?.maxGrepFileBytes ?? DEFAULT_MAX_GREP_FILE_BYTES

    const primaryCwd =
      options?.cwd?.trim() || this.env.OPENCLAUDE_ENGINE_CWD?.trim() || profile.cwd?.trim()
    if (!primaryCwd) throw new Error('DESKTOP_WORKSPACE_CWD_REQUIRED')
    this.rawCwd = resolve(primaryCwd)

    const rootSet = new Set<string>([this.rawCwd])
    const addDirs = parseWorkspaceAddDirs(
      this.env.OPENCLAUDE_ADD_DIRS,
      this.platform === 'win32' ? ';' : ':',
    )
    for (const dir of addDirs) rootSet.add(resolve(dir))
    for (const dir of options?.workspaceRoots ?? []) {
      if (dir.trim().length > 0) rootSet.add(resolve(dir.trim()))
    }
    this.rawRoots = [...rootSet]

    const disallowed = new Set(profile.disallowedTools ?? [])
    const enabledTools = DESKTOP_TOOL_SCHEMAS.filter((tool) => !disallowed.has(tool.name))
    if (enabledTools.length === 0) throw new Error('CC5_TOOLHOST_PROFILE_INVALID')
    if (options?.computerPort && onPermission && !disallowed.has('Computer') &&
        !disallowed.has('mcp__ocbridge__Computer') && !disallowed.has('*')) {
      this.computerPort = desktopComputerPort(this.env, options.computerPort)
      if (this.computerPort) enabledTools.push(DESKTOP_COMPUTER_TOOL)
    }
    this.toolList = enabledTools
    this.allowedToolNames = new Set(enabledTools.map((t) => t.name))
    this.readyPromise = this.initializeRoots()
  }

  private async initializeRoots(): Promise<void> {
    const resolved: string[] = []
    for (const root of this.rawRoots) {
      const real = await resolveExistingOrAncestorRealpath(root)
      if (!resolved.includes(real)) resolved.push(real)
    }
    this.resolvedRoots = resolved
    this.resolvedCwd = resolved[0] ?? this.rawCwd
  }

  private resolveGuarded(rawPath: unknown, mustExist: boolean, fieldName = 'file_path') {
    return resolveGuardedWorkspacePath(rawPath, {
      resolvedCwd: this.resolvedCwd,
      resolvedRoots: this.resolvedRoots,
      platform: this.platform,
      mustExist,
      fieldName,
    })
  }

  private async requestPermission(
    toolName: string,
    toolUseId: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<
    | { readonly allowed: true; readonly input: Record<string, unknown> }
    | { readonly allowed: false; readonly message: string }
  > {
    if (!this.onPermission) return { allowed: true, input }
    if (signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
    let reply: Record<string, unknown>
    try {
      reply = await new Promise<Record<string, unknown>>((resolvePerm, rejectPerm) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          rejectPerm(new Error('CC5_TOOLHOST_CALL_CANCELLED'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        this.onPermission!({ tool_name: toolName, tool_use_id: toolUseId, input }).then(
          (res) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolvePerm(res)
          },
          (err) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            rejectPerm(err instanceof Error ? err : new Error('Permission rejected'))
          },
        )
      })
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.message === 'CC5_TOOLHOST_CALL_CANCELLED')) {
        throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
      }
      return {
        allowed: false,
        message: err instanceof Error ? err.message : `Permission denied for ${toolName}`,
      }
    }
    if (signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
    if (reply?.behavior !== 'allow') {
      const msg =
        typeof reply?.message === 'string' && reply.message.trim().length > 0
          ? reply.message.trim()
          : `Permission denied for ${toolName}`
      return { allowed: false, message: msg }
    }
    return { allowed: true, input: isRecord(reply.updatedInput) ? reply.updatedInput : input }
  }

  private async runRead(args: Record<string, unknown>): Promise<Cc5ToolResult> {
    const { targetPath } = await this.resolveGuarded(args.file_path, true)
    const st = await lstat(targetPath)
    if (!st.isFile()) return textResult(`Path is not a regular file: ${String(args.file_path)}`, true)
    const raw = await readFile(targetPath)
    if (raw.subarray(0, Math.min(raw.length, 4096)).includes(0)) {
      return textResult(`Binary file cannot be read as UTF-8 text: ${String(args.file_path)}`, true)
    }
    const offset =
      typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset >= 1
        ? args.offset
        : 1
    const limit =
      typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit >= 1
        ? Math.min(args.limit, DEFAULT_READ_LIMIT_LINES)
        : DEFAULT_READ_LIMIT_LINES
    const lines = raw.toString('utf8').split(/\r?\n/)
    const startIdx = offset - 1
    if (startIdx >= lines.length) return textResult('')
    const endIdx = Math.min(lines.length, startIdx + limit)
    const outLines: string[] = []
    let bytes = 0
    let truncated = false
    for (let i = startIdx; i < endIdx; i++) {
      const formatted = `${i + 1}\t${lines[i]!}`
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1
      if (bytes + lineBytes > this.maxReadBytes) {
        truncated = true
        break
      }
      outLines.push(formatted)
      bytes += lineBytes
    }
    if (truncated || endIdx < lines.length) {
      outLines.push(`[truncated: showing lines ${offset}-${offset + outLines.length - 1} of ${lines.length}]`)
    }
    return textResult(outLines.join('\n'))
  }

  private async runWrite(
    args: Record<string, unknown>,
    toolUseId: string,
    signal: AbortSignal,
  ): Promise<Cc5ToolResult> {
    if (typeof args.content !== 'string') return textResult('Invalid content: expected string', true)
    await this.resolveGuarded(args.file_path, false)
    const perm = await this.requestPermission('Write', toolUseId, args, signal)
    if (!perm.allowed) return textResult(perm.message, true)
    const effective = perm.input
    if (typeof effective.content !== 'string') return textResult('Invalid content: expected string', true)
    const { targetPath } = await this.resolveGuarded(effective.file_path, false)
    const parentDir = dirname(targetPath)
    await mkdir(parentDir, { recursive: true })
    const realParent = await realpath(parentDir)
    if (!isPathWithinAnyRoot(realParent, this.resolvedRoots, this.platform)) {
      return textResult('Workspace boundary violation: parent escaped workspace', true)
    }
    await writeFile(targetPath, effective.content, 'utf8')
    return textResult(`Wrote ${Buffer.byteLength(effective.content, 'utf8')} bytes to ${targetPath}`)
  }

  private async runEdit(
    args: Record<string, unknown>,
    toolUseId: string,
    signal: AbortSignal,
  ): Promise<Cc5ToolResult> {
    if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
      return textResult('Invalid Edit arguments: old_string and new_string must be strings', true)
    }
    if (args.old_string.length === 0) {
      return textResult('Invalid Edit arguments: old_string must not be empty', true)
    }
    if (args.old_string === args.new_string) {
      return textResult('Invalid Edit arguments: new_string must differ from old_string', true)
    }
    await this.resolveGuarded(args.file_path, true)
    const perm = await this.requestPermission('Edit', toolUseId, args, signal)
    if (!perm.allowed) return textResult(perm.message, true)
    const effective = perm.input
    const oldStr = effective.old_string
    const newStr = effective.new_string
    const replaceAll = effective.replace_all === true
    if (typeof oldStr !== 'string' || typeof newStr !== 'string' || oldStr.length === 0) {
      return textResult('Invalid Edit arguments: old_string and new_string must be strings', true)
    }
    const { targetPath } = await this.resolveGuarded(effective.file_path, true)
    const st = await lstat(targetPath)
    if (!st.isFile()) return textResult(`Path is not a regular file: ${String(effective.file_path)}`, true)
    const current = await readFile(targetPath, 'utf8')
    const parts = current.split(oldStr)
    const occurrences = parts.length - 1
    if (occurrences === 0) return textResult('Edit failed: old_string not found in file', true)
    if (occurrences > 1 && !replaceAll) {
      return textResult(
        `Edit failed: old_string matched ${occurrences} times; provide more context or set replace_all: true`,
        true,
      )
    }
    const updated = replaceAll
      ? parts.join(newStr)
      : `${parts[0]!}${newStr}${parts.slice(1).join(oldStr)}`
    await writeFile(targetPath, updated, 'utf8')
    return textResult(
      `Edited ${targetPath} (${replaceAll ? occurrences : 1} replacement${replaceAll && occurrences > 1 ? 's' : ''})`,
    )
  }

  private async runGlob(args: Record<string, unknown>, signal: AbortSignal): Promise<Cc5ToolResult> {
    if (typeof args.pattern !== 'string' || args.pattern.trim().length === 0) {
      return textResult('Invalid Glob pattern: must be a non-empty string', true)
    }
    const baseDir =
      args.path !== undefined
        ? (await this.resolveGuarded(args.path, true, 'path')).targetPath
        : this.resolvedCwd
    if (!(await lstat(baseDir)).isDirectory()) {
      return textResult(`Glob path is not a directory: ${String(args.path ?? baseDir)}`, true)
    }
    const regex = globToRegExp(args.pattern.trim())
    const { files, truncated } = await walkWorkspaceFiles(baseDir, {
      resolvedRoots: this.resolvedRoots,
      platform: this.platform,
      maxFiles: DEFAULT_MAX_GLOB_VISITED,
      signal,
    })
    const matched: string[] = []
    let capped = truncated
    for (const file of files) {
      if (regex.test(toPosixPath(relative(baseDir, file)))) {
        matched.push(file)
        if (matched.length >= this.maxGlobResults) {
          capped = true
          break
        }
      }
    }
    matched.sort()
    if (matched.length === 0) return textResult('No files matched')
    if (capped) matched.push(`[truncated at ${matched.length} results]`)
    return textResult(matched.join('\n'))
  }

  private async runGrep(args: Record<string, unknown>, signal: AbortSignal): Promise<Cc5ToolResult> {
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
      return textResult('Invalid Grep pattern: must be a non-empty string', true)
    }
    let regex: RegExp
    try {
      regex = new RegExp(args.pattern, args['-i'] === true || args.case_insensitive === true ? 'i' : '')
    } catch (err) {
      return textResult(`Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`, true)
    }
    const outputMode =
      args.output_mode === 'content' || args.output_mode === 'count'
        ? args.output_mode
        : 'files_with_matches'
    const headLimit =
      typeof args.head_limit === 'number' && Number.isInteger(args.head_limit) && args.head_limit >= 1
        ? Math.min(args.head_limit, this.maxGrepMatches)
        : Math.min(250, this.maxGrepMatches)
    const globRegex =
      typeof args.glob === 'string' && args.glob.trim().length > 0
        ? globToRegExp(args.glob.includes('/') ? args.glob.trim() : `**/${args.glob.trim()}`)
        : null

    const target =
      args.path !== undefined
        ? (await this.resolveGuarded(args.path, true, 'path')).targetPath
        : this.resolvedCwd
    const targetStat = await lstat(target)
    const baseDir = targetStat.isDirectory() ? target : dirname(target)
    const files = targetStat.isDirectory()
      ? (
          await walkWorkspaceFiles(target, {
            resolvedRoots: this.resolvedRoots,
            platform: this.platform,
            maxFiles: this.maxGrepFiles,
            signal,
          })
        ).files
      : [target]

    const linesOut: string[] = []
    for (const file of files) {
      if (signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
      if (linesOut.length >= headLimit) break
      const rel = toPosixPath(relative(baseDir, file))
      if (globRegex && !globRegex.test(rel)) continue
      let fileStat: Awaited<ReturnType<typeof lstat>>
      try {
        fileStat = await lstat(file)
      } catch {
        continue
      }
      if (!fileStat.isFile() || fileStat.size > this.maxGrepFileBytes) continue
      let buf: Buffer
      try {
        buf = await readFile(file)
      } catch {
        continue
      }
      if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue
      const contentLines = buf.toString('utf8').split(/\r?\n/)
      let matchCount = 0
      for (let i = 0; i < contentLines.length; i++) {
        const line = contentLines[i]!
        if (!regex.test(line)) continue
        matchCount += 1
        if (outputMode === 'files_with_matches') {
          linesOut.push(file)
          break
        }
        if (outputMode === 'content') {
          linesOut.push(`${rel}:${i + 1}:${line}`)
          if (linesOut.length >= headLimit) break
        }
      }
      if (outputMode === 'count' && matchCount > 0) linesOut.push(`${rel}:${matchCount}`)
    }
    return textResult(linesOut.length === 0 ? 'No matches found' : linesOut.join('\n'))
  }

  private async runBash(
    args: Record<string, unknown>,
    toolUseId: string,
    inflight: InflightToolCall,
  ): Promise<Cc5ToolResult> {
    if (typeof args.command !== 'string' || args.command.trim().length === 0) {
      return textResult('Invalid Bash command: must be a non-empty string', true)
    }
    if (args.cwd !== undefined) {
      const guarded = await this.resolveGuarded(args.cwd, true, 'cwd')
      if (!(await lstat(guarded.targetPath)).isDirectory()) {
        return textResult('Invalid cwd: not a directory', true)
      }
    }
    const perm = await this.requestPermission('Bash', toolUseId, args, inflight.controller.signal)
    if (!perm.allowed) return textResult(perm.message, true)

    const effective = perm.input
    const command = typeof effective.command === 'string' ? effective.command : ''
    if (command.trim().length === 0) {
      return textResult('Invalid Bash command: must be a non-empty string', true)
    }
    let cwd = this.resolvedCwd
    if (effective.cwd !== undefined) {
      const guarded = await this.resolveGuarded(effective.cwd, true, 'cwd')
      if (!(await lstat(guarded.targetPath)).isDirectory()) {
        return textResult('Invalid cwd: not a directory', true)
      }
      cwd = guarded.targetPath
    }
    const rawTimeout =
      typeof effective.timeout === 'number' && Number.isFinite(effective.timeout) && effective.timeout > 0
        ? Math.trunc(effective.timeout)
        : this.defaultBashTimeoutMs
    const timeoutMs = Math.max(100, Math.min(rawTimeout, this.maxBashTimeoutMs))
    const shell = await resolveShellInvocation(command, this.env, this.platform)
    if (inflight.controller.signal.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')

    const childEnv = desktopShellEnvironment(this.env)
    const maxOutputBytes = Math.min(DEFAULT_MAX_BASH_OUTPUT_BYTES, this.maxResultBytes)

    return await new Promise<Cc5ToolResult>((resolveExec, rejectExec) => {
      const child = spawn(shell.bin, [...shell.args], {
        cwd,
        env: childEnv,
        detached: this.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      inflight.child = child

      const chunks: Buffer[] = []
      let capturedBytes = 0
      let outputTruncated = false
      let timedOut = false
      let settled = false

      const appendChunk = (chunk: Buffer): void => {
        if (capturedBytes >= maxOutputBytes) {
          outputTruncated = true
          return
        }
        const remaining = maxOutputBytes - capturedBytes
        chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining))
        capturedBytes += Math.min(chunk.length, remaining)
        if (chunk.length > remaining) outputTruncated = true
      }

      child.stdout?.on('data', appendChunk)
      child.stderr?.on('data', appendChunk)

      const cleanup = () => {
        clearTimeout(timer)
        inflight.controller.signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        killProcessTree(child, this.platform)
        if (settled) return
        settled = true
        cleanup()
        rejectExec(new Error('CC5_TOOLHOST_CALL_CANCELLED'))
      }
      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child, this.platform)
      }, timeoutMs)
      timer.unref()

      inflight.controller.signal.addEventListener('abort', onAbort, { once: true })
      child.once('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        resolveExec(textResult(`Failed to spawn shell: ${err.message}`, true))
      })
      child.once('close', (code, signalName) => {
        if (settled) return
        settled = true
        cleanup()
        let out = Buffer.concat(chunks).toString('utf8')
        if (outputTruncated) out += '\n[output truncated]'
        if (timedOut) {
          resolveExec(textResult(`Command timed out after ${timeoutMs}ms${out ? `\n${out}` : ''}`, true))
          return
        }
        if (code !== 0) {
          const suffix =
            signalName !== null
              ? `Command terminated by signal ${signalName}`
              : `Exit code: ${String(code)}`
          resolveExec(textResult(out ? `${out}\n${suffix}` : suffix, true))
          return
        }
        resolveExec(textResult(out))
      })
    })
  }

  waitReady(): Promise<void> {
    return this.readyPromise
  }

  async tools(): Promise<Cc5HostTool[]> {
    await this.readyPromise
    return structuredClone([...this.toolList])
  }

  cancel(toolUseId: string, reason = 'cancelled'): boolean {
    const entry = this.inflight.get(toolUseId)
    if (!entry) return false
    if (entry.child) killProcessTree(entry.child, this.platform)
    if (!entry.controller.signal.aborted) entry.controller.abort(new Error(reason))
    return true
  }

  cancelToolCall(toolUseId: string, reason = 'cancelled'): boolean {
    return this.cancel(toolUseId, reason)
  }

  async execute(
    name: string,
    args: unknown,
    identity: { nativeSessionId: string; turnKey: string; toolUseId: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<Cc5ToolResult> {
    if (this.closing) throw new Error('CC5_TOOLHOST_CLOSED_OR_BUSY')
    await this.readyPromise
    if (this.closing) throw new Error('CC5_TOOLHOST_CLOSED_OR_BUSY')
    if (options?.signal?.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
    if (!this.allowedToolNames.has(name)) {
      return textResult(`Tool not available in desktop execution environment: ${name}`, true)
    }
    if (this.inflight.has(identity.toolUseId)) throw new Error('CC5_TOOLHOST_CLOSED_OR_BUSY')
    const argRecord = isRecord(args) ? args : {}
    const controller = new AbortController()
    const entry: InflightToolCall = { controller }
    this.inflight.set(identity.toolUseId, entry)
    const onExternalAbort = () => {
      this.cancel(identity.toolUseId, 'cancelled')
    }
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      let rawResult: Cc5ToolResult
      try {
        if (name === 'Read') rawResult = await this.runRead(argRecord)
        else if (name === 'Write') rawResult = await this.runWrite(argRecord, identity.toolUseId, controller.signal)
        else if (name === 'Edit') rawResult = await this.runEdit(argRecord, identity.toolUseId, controller.signal)
        else if (name === 'Glob') rawResult = await this.runGlob(argRecord, controller.signal)
        else if (name === 'Grep') rawResult = await this.runGrep(argRecord, controller.signal)
        else if (name === 'Bash') rawResult = await this.runBash(argRecord, identity.toolUseId, entry)
        else if (name === 'Computer' && this.computerPort && this.onPermission) {
          rawResult = await runDesktopComputer(this.computerPort, argRecord, identity, controller.signal,
            async (input, signal) => {
              const decision = await this.requestPermission('Computer', identity.toolUseId, input, signal)
              // The parent has frozen the operation. A reviewer can allow or
              // deny that exact action, not edit it or attach extra arguments.
              return decision.allowed && Object.keys(decision.input).length === 2 &&
                decision.input.computerReason === input.computerReason && decision.input.summary === input.summary
            })
        }
        else rawResult = textResult(`Unsupported tool: ${name}`, true)
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.message === 'CC5_TOOLHOST_CALL_CANCELLED')
        ) {
          throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
        }
        rawResult = textResult(err instanceof Error ? err.message : String(err), true)
      }
      const bounded = boundCc5ToolResult(rawResult, this.maxResultBytes)
      assertCc5ToolResult(bounded, this.maxResultBytes)
      return structuredClone(bounded)
    } finally {
      options?.signal?.removeEventListener('abort', onExternalAbort)
      this.inflight.delete(identity.toolUseId)
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    const entries = [...this.inflight.values()]
    this.inflight.clear()
    for (const entry of entries) {
      if (entry.child) killProcessTree(entry.child, this.platform)
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error('CC5_TOOLHOST_STOPPED_DURING_EXECUTION'))
      }
    }
    this.closePromise = Promise.all(
      entries
        .map((e) => e.child)
        .filter((c): c is ChildProcess => Boolean(c && c.exitCode === null && c.signalCode === null))
        .map(
          (child) =>
            new Promise<void>((resolveExit) => {
              const t = setTimeout(resolveExit, 1_500)
              t.unref()
              child.once('close', () => {
                clearTimeout(t)
                resolveExit()
              })
            }),
        ),
    ).then(() => undefined)
    return this.closePromise
  }
}
