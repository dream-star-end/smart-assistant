/** Tool-only execution endpoint for the bound personal CC5 web session.
 * The gateway authenticates the session/turn and journals each attempt before
 * this private stdio process receives it. This endpoint never starts a model loop.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { ToolUseContext } from '../Tool.js'
import type { Message } from '../types/message.js'

export const CC5_TOOL_PROFILE = 'full'
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
function readBoundedEnvLimit(key: string, fallback: number, ceiling: number): number {
  const raw = process.env[key]?.trim()
  if (!raw || !/^[1-9][0-9]{0,8}$/.test(raw)) return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= fallback && parsed <= ceiling ? parsed : fallback
}
/** Defaults stay pinned to legacy v1/v2 limits (128 KiB / 96 KiB); v4 lanes opt in up to 4 MiB. */
let maxResultBytes = readBoundedEnvLimit('OC_CC5_TOOL_RESULT_MAX_BYTES', 131072, 4 * 1024 * 1024)
let maxInputBytes = readBoundedEnvLimit('OC_CC5_TOOL_INPUT_MAX_BYTES', 98304, 4 * 1024 * 1024)
function refreshBoundedEnvLimits(): void {
  maxResultBytes = readBoundedEnvLimit('OC_CC5_TOOL_RESULT_MAX_BYTES', 131072, 4 * 1024 * 1024)
  maxInputBytes = readBoundedEnvLimit('OC_CC5_TOOL_INPUT_MAX_BYTES', 98304, 4 * 1024 * 1024)
}
const MAX_PROFILE_BYTES = 65536
const MAX_STANDBY_BIND_LINE_BYTES = 256 * 1024
const MAX_ENV_OVERRIDE_KEYS = 128
const MAX_ENV_OVERRIDE_VALUE_BYTES = 16 * 1024
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const BLOCKED_ENV_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
])
const FORCED_STANDBY_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
}
const MAX_TOOLS = 128
/** Inside the gateway's 11-minute tools/call bound. */
const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/
/** Tools this host cannot serve: they need its own interactive UI, or (Agent) a model loop it never runs.
 * Permission prompts (AskUserQuestion) go to the client; delegation is mcp__openclaude-memory__delegate_task. */
const INTERACTIVE_TOOLS: ReadonlySet<string> = new Set([
  'Agent',
  'EnterPlanMode',
  'ExitPlanMode',
  'SendMessage',
  'CronCreate',
  'CronDelete',
  'CronList',
  'RemoteTrigger',
])
/** High-value platform MCP tools listed eagerly so remote models see job_id continuation
 * and remote Antigravity swarm orchestration tools upfront (swarm tools are only registered
 * by openclaude-memory when OPENCLAUDE_REMOTE_SWARM_ENABLED=1, so non-swarm sessions pay zero cost). */
const CC5_EAGER_MCP_TOOLS: ReadonlySet<string> = new Set([
  'mcp__openclaude-memory__oc_bash',
  'mcp__openclaude-memory__swarm',
  'mcp__openclaude-memory__post_message',
  'mcp__openclaude-memory__read_board',
  'mcp__openclaude-memory__swarm_wait',
])
const CC5_READ_ONLY_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'SearchExtraTools',
  'WebFetch',
  'WebSearch',
  'LSP',
])
const CC5_READ_ONLY_MEMORY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'mcp__openclaude-memory__skill_list',
  'mcp__openclaude-memory__skill_search',
  'mcp__openclaude-memory__skill_view',
  'mcp__openclaude-memory__list_reminders',
  'mcp__openclaude-memory__task_list',
  'mcp__openclaude-memory__task_get',
  'mcp__openclaude-memory__project_search',
  'mcp__openclaude-memory__oc_grep',
  'mcp__openclaude-memory__oc_glob',
  'mcp__openclaude-memory__read_board',
  'mcp__openclaude-memory__swarm_wait',
])

export function isCc5ToolConcurrencySafe(
  name: string,
  input: Record<string, unknown>,
  tools?: readonly {
    name: string
    isReadOnly?: (i: never) => boolean
    isConcurrencySafe?: (i: never) => boolean
  }[],
): boolean {
  if (CC5_READ_ONLY_BUILTIN_TOOLS.has(name)) return true
  if (CC5_READ_ONLY_MEMORY_MCP_TOOLS.has(name)) return true
  if (name === 'ExecuteExtraTool') {
    const innerName = typeof input.tool_name === 'string' ? input.tool_name : ''
    if (!innerName) return false
    if (CC5_READ_ONLY_MEMORY_MCP_TOOLS.has(innerName)) return true
    if (innerName.startsWith('mcp__')) {
      const innerTool = tools?.find(t => t.name === innerName)
      if (innerTool) {
        try {
          return (
            Boolean(innerTool.isReadOnly?.({} as never)) &&
            Boolean(innerTool.isConcurrencySafe?.({} as never))
          )
        } catch {
          return false
        }
      }
    }
    return false
  }
  if (name.startsWith('mcp__')) {
    const mcpTool = tools?.find(t => t.name === name)
    if (mcpTool) {
      try {
        return (
          Boolean(mcpTool.isReadOnly?.({} as never)) &&
          Boolean(mcpTool.isConcurrencySafe?.({} as never))
        )
      } catch {
        return false
      }
    }
  }
  return false
}

export function isCc5AssistantOrchestratorEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR === '1'
}

export function selectCc5HostTools<T extends { readonly name: string; readonly isMcp?: boolean }>(
  assembledTools: readonly T[],
  opts: {
    readonly assistantOrchestrator: boolean
    readonly advisorParent?: boolean
    readonly toolSearch: boolean
    readonly isDeferredTool: (tool: T) => boolean
    readonly searchToolName: string
  },
): { readonly tools: T[]; readonly listedTools: T[] } {
  const nonInteractive = assembledTools.filter(
    tool => !INTERACTIVE_TOOLS.has(tool.name),
  )
  if (opts.assistantOrchestrator) {
    // Assistant orchestrator sessions forbid all native tools (including SearchExtraTools /
    // ExecuteExtraTool) at PreToolUse; expose only connected MCP tools eagerly so remote models
    // can invoke every whitelisted orchestrator tool directly without a SearchExtraTools deadlock.
    const mcpOnly = nonInteractive.filter(
      tool => tool.isMcp === true || tool.name.startsWith('mcp__'),
    )
    return { tools: mcpOnly, listedTools: mcpOnly }
  }
  const listedTools = opts.toolSearch
    ? nonInteractive.filter(
        tool =>
          !opts.isDeferredTool(tool) ||
          tool.name === opts.searchToolName ||
          (opts.advisorParent && tool.name === 'mcp__openclaude-memory__consult_advisor') ||
          CC5_EAGER_MCP_TOOLS.has(tool.name),
      )
    : nonInteractive.filter(tool => tool.name !== opts.searchToolName)
  return { tools: nonInteractive, listedTools }
}

function requireHost(value: unknown): asserts value {
  if (!value) throw new Error('CC5_TOOL_HOST_REQUEST_REJECTED')
}
export interface Cc5HostProfile {
  advisorParent?: true
  version: 1
  cwd: string
  mcpConfigPath: string | null
  settingsPath: string | null
  disallowedTools: string[]
}
const PROFILE_KEYS = 'cwd,disallowedTools,mcpConfigPath,settingsPath,version'

function readAbsolutePath(value: unknown): string | null {
  requireHost(
    value === null ||
      (typeof value === 'string' && value.length > 0 && isAbsolute(value)),
  )
  return value
}
export function parseCc5HostProfile(value: unknown): Cc5HostProfile {
  requireHost(value && typeof value === 'object' && !Array.isArray(value))
  const profile = value as Record<string, unknown>
  const advisorParent = Object.hasOwn(profile, 'advisorParent')
  requireHost(!advisorParent || profile.advisorParent === true)
  requireHost(
    Object.keys(profile).sort().join(',') === (advisorParent ? `advisorParent,${PROFILE_KEYS}` : PROFILE_KEYS) &&
      profile.version === 1,
  )
  requireHost(typeof profile.cwd === 'string' && isAbsolute(profile.cwd))
  const disallowedTools = profile.disallowedTools
  requireHost(
    Array.isArray(disallowedTools) &&
      disallowedTools.length <= 256 &&
      disallowedTools.every(
        name =>
          typeof name === 'string' && name.length > 0 && name.length <= 512,
      ),
  )
  requireHost(Buffer.byteLength(JSON.stringify(profile)) <= MAX_PROFILE_BYTES)
  return {
    version: 1,
    ...(advisorParent ? { advisorParent: true as const } : {}),
    cwd: profile.cwd as string,
    mcpConfigPath: readAbsolutePath(profile.mcpConfigPath),
    settingsPath: readAbsolutePath(profile.settingsPath),
    disallowedTools: disallowedTools as string[],
  }
}
export function readCc5HostProfile(path: string): Cc5HostProfile {
  requireHost(isAbsolute(path))
  let text: string
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const meta = fstatSync(fd)
    requireHost(
      meta.isFile() &&
        meta.uid === process.getuid?.() &&
        (meta.mode & 0o077) === 0 &&
        meta.size <= MAX_PROFILE_BYTES,
    )
    const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    requireHost(read <= MAX_PROFILE_BYTES)
    text = buffer.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('CC5_TOOL_HOST_REQUEST_REJECTED')
  }
  return parseCc5HostProfile(value)
}

export const CC5_TOOL_HOST_STANDBY_FLAG = '--standby'
export const CC5_STANDBY_READY_METHOD = 'openclaude/standby_ready'
export const CC5_STANDBY_BIND_METHOD = 'openclaude/bind_profile'

export function isCc5ToolHostStandbyCommand(args: readonly string[]): boolean {
  return (
    args.length === 5 &&
    args[0] === 'mcp' &&
    args[1] === 'serve' &&
    args[2] === '--tool-profile' &&
    args[3] === CC5_TOOL_PROFILE &&
    args[4] === CC5_TOOL_HOST_STANDBY_FLAG
  )
}

/** A reserved profile must never fall through to the credential-bearing CLI.
 * Ordinary commands return false; malformed or expanded profile commands fail
 * before main/init (including their preAction hook) can be imported.
 */
export function isCc5ToolHostCommand(args: readonly string[]): boolean {
  if (
    !args.some(
      arg =>
        arg.startsWith('--tool-profile') ||
        arg.startsWith('--tool-allowlist') ||
        arg.startsWith('--standby'),
    )
  )
    return false
  const isProfileCommand =
    args.length === 6 &&
    args[0] === 'mcp' &&
    args[1] === 'serve' &&
    args[2] === '--tool-profile' &&
    args[3] === CC5_TOOL_PROFILE &&
    args[4] === '--host-profile' &&
    isAbsolute(args[5])
  requireHost(isProfileCommand || isCc5ToolHostStandbyCommand(args))
  return true
}

export interface Cc5StandbyBindRequest {
  readonly id: string | number
  readonly profilePath: string
  readonly envOverrides?: Record<string, string>
}

export function parseCc5StandbyEnvOverrides(
  value: unknown,
): Record<string, string> {
  if (value === undefined) return {}
  requireHost(value && typeof value === 'object' && !Array.isArray(value))
  const entries = Object.entries(value as Record<string, unknown>)
  requireHost(entries.length <= MAX_ENV_OVERRIDE_KEYS)
  const sanitized: Record<string, string> = {}
  for (const [key, rawVal] of entries) {
    requireHost(
      ENV_KEY_PATTERN.test(key) &&
        typeof rawVal === 'string' &&
        !rawVal.includes('\0') &&
        Buffer.byteLength(rawVal, 'utf8') <= MAX_ENV_OVERRIDE_VALUE_BYTES,
    )
    if (BLOCKED_ENV_OVERRIDE_KEYS.has(key)) continue
    if (Object.prototype.hasOwnProperty.call(FORCED_STANDBY_ENV, key)) continue
    sanitized[key] = rawVal as string
  }
  return sanitized
}

export function applyCc5StandbyEnvOverrides(
  overrides: Readonly<Record<string, string>>,
  targetEnv: NodeJS.ProcessEnv = process.env,
): void {
  const sanitized = parseCc5StandbyEnvOverrides(overrides)
  for (const [key, val] of Object.entries(sanitized)) {
    targetEnv[key] = val
  }
  delete targetEnv.NODE_OPTIONS
  for (const [key, val] of Object.entries(FORCED_STANDBY_ENV)) {
    targetEnv[key] = val
  }
  if (targetEnv === process.env) {
    refreshBoundedEnvLimits()
  }
}

export function parseCc5BindProfileRequest(
  value: unknown,
): Cc5StandbyBindRequest {
  requireHost(value && typeof value === 'object' && !Array.isArray(value))
  const row = value as Record<string, unknown>
  requireHost(
    row.jsonrpc === '2.0' &&
      row.method === CC5_STANDBY_BIND_METHOD &&
      (typeof row.id === 'string' ||
        (typeof row.id === 'number' && Number.isSafeInteger(row.id))) &&
      row.params &&
      typeof row.params === 'object' &&
      !Array.isArray(row.params),
  )
  const params = row.params as Record<string, unknown>
  const paramKeys = Object.keys(params)
  requireHost(
    paramKeys.every(
      key => key === 'profilePath' || key === 'envOverrides',
    ) &&
      typeof params.profilePath === 'string' &&
      params.profilePath.length > 0 &&
      isAbsolute(params.profilePath),
  )
  const envOverrides =
    params.envOverrides !== undefined
      ? parseCc5StandbyEnvOverrides(params.envOverrides)
      : undefined
  return {
    id: row.id as string | number,
    profilePath: params.profilePath as string,
    ...(envOverrides !== undefined ? { envOverrides } : {}),
  }
}
interface HostCall {
  name: string
  arguments?: unknown
  _meta?: Record<string, unknown>
}
export interface Cc5HostInvocation {
  name: string
  input: Record<string, unknown>
  nativeSessionId: string
  toolUseId: string
  turnKey: string
  signal: AbortSignal
}
interface HostRuntime {
  execute(input: Cc5HostInvocation): Promise<CallToolResult>
  close(): Promise<void>
}

function readArguments(value: unknown): Record<string, unknown> {
  const input = structuredClone(value === undefined ? {} : value)
  requireHost(input && typeof input === 'object' && !Array.isArray(input))
  requireHost(Buffer.byteLength(JSON.stringify(input)) <= maxInputBytes)
  return input as Record<string, unknown>
}

export interface Cc5ToolDispatcherOptions {
  readonly isConcurrentSafe?: (
    name: string,
    input: Record<string, unknown>,
  ) => boolean
  readonly maxConcurrent?: number
}

/** At most one mutating pipeline at a time; optional read-only concurrency allows
 * inspection tools (`Read`/`Grep`/`Glob`/`SearchExtraTools`/read-only MCP) to run
 * alongside a long-running mutating tool without head-of-line blocking.
 * Cancellation revokes per-call or whole-host execution; a used ID stays burned.
 */
export function createCc5ToolDispatcher(
  runtime: HostRuntime,
  listed: ReadonlySet<string>,
  options?: Cc5ToolDispatcherOptions,
) {
  const abort = new AbortController()
  const used = new Set<string>()
  const maxConcurrent = Math.max(
    1,
    Math.floor(options?.maxConcurrent ?? (options?.isConcurrentSafe ? 8 : 1)),
  )
  let session: string | undefined
  const activeCalls = new Set<Promise<CallToolResult>>()
  let activeMutatingLive = false
  let drainingMutating: Promise<void> | undefined
  let closing: Promise<void> | undefined
  return {
    call(raw: HostCall, callSignal?: AbortSignal): Promise<CallToolResult> {
      requireHost(
        !abort.signal.aborted &&
          activeCalls.size < maxConcurrent &&
          typeof raw.name === 'string' &&
          listed.has(raw.name),
      )
      const meta = structuredClone(raw._meta)
      requireHost(
        meta &&
          Object.keys(meta).sort().join(',') ===
            'claudecode/toolUseId,openclaude/nativeSessionId,openclaude/turnKey',
      )
      const nativeSessionId = meta['openclaude/nativeSessionId']
      const toolUseId = meta['claudecode/toolUseId']
      const turnKey = meta['openclaude/turnKey']
      requireHost(
        typeof nativeSessionId === 'string' &&
          UUID.test(nativeSessionId) &&
          (!session || session === nativeSessionId) &&
          typeof toolUseId === 'string' &&
          toolUseId.length > 0 &&
          Buffer.byteLength(toolUseId) <= 65536 &&
          typeof turnKey === 'string' &&
          turnKey.length > 0 &&
          turnKey.length <= 512 &&
          !used.has(toolUseId) &&
          used.size < 10000,
      )
      const name = raw.name
      const input = readArguments(raw.arguments)
      const concurrentSafe = Boolean(options?.isConcurrentSafe?.(name, input))
      requireHost(concurrentSafe || !activeMutatingLive)
      session ??= nativeSessionId
      used.add(toolUseId)
      let releasedMutatingSlot = false
      const releaseMutatingSlot = () => {
        if (!concurrentSafe && !releasedMutatingSlot) {
          releasedMutatingSlot = true
          activeMutatingLive = false
        }
      }
      const priorMutatingDrain = concurrentSafe ? undefined : drainingMutating
      if (!concurrentSafe) {
        activeMutatingLive = true
      }
      const invocationAbort = new AbortController()
      const onHostClose = () => {
        releaseMutatingSlot()
        invocationAbort.abort(abort.signal.reason ?? 'cc5-tool-host-closed')
      }
      const onCallCancel = () => {
        releaseMutatingSlot()
        invocationAbort.abort(callSignal?.reason ?? 'cc5-tool-call-cancelled')
      }
      abort.signal.addEventListener('abort', onHostClose, { once: true })
      callSignal?.addEventListener('abort', onCallCancel, { once: true })
      if (abort.signal.aborted) onHostClose()
      else if (callSignal?.aborted) onCallCancel()

      const running = Promise.resolve()
        .then(async () => {
          requireHost(!abort.signal.aborted)
          if (priorMutatingDrain) {
            await new Promise<void>(resolve => {
              let done = false
              const finish = () => {
                if (done) return
                done = true
                clearTimeout(timer)
                invocationAbort.signal.removeEventListener('abort', finish)
                resolve()
              }
              const timer = setTimeout(finish, 5000)
              timer.unref?.()
              if (invocationAbort.signal.aborted) {
                finish()
                return
              }
              invocationAbort.signal.addEventListener('abort', finish, {
                once: true,
              })
              void priorMutatingDrain.then(finish, finish)
            })
          }
          requireHost(!abort.signal.aborted)
          if (invocationAbort.signal.aborted) {
            return {
              content: [{ type: 'text' as const, text: '[cc5 tool cancelled]' }],
              isError: true,
            }
          }
          const result = await runtime.execute({
            name,
            input,
            nativeSessionId,
            toolUseId,
            turnKey,
            signal: invocationAbort.signal,
          })
          requireHost(
            Array.isArray(result.content) && typeof result.isError === 'boolean',
          )
          if (Buffer.byteLength(JSON.stringify(result)) > maxResultBytes)
            throw new Error('CC5_TOOL_HOST_RESULT_LIMIT')
          return result
        })
        .finally(() => {
          abort.signal.removeEventListener('abort', onHostClose)
          callSignal?.removeEventListener('abort', onCallCancel)
          activeCalls.delete(running)
          releaseMutatingSlot()
        })
      if (!concurrentSafe) {
        const drainPromise = running.then(
          () => {},
          () => {},
        )
        drainingMutating = drainPromise
        void drainPromise.finally(() => {
          if (drainingMutating === drainPromise) {
            drainingMutating = undefined
          }
        })
      }
      activeCalls.add(running)
      void running.catch(() => {})
      return running
    },
    close(): Promise<void> {
      if (closing) return closing
      abort.abort('cc5-tool-host-closed')
      closing = (async () => {
        await Promise.allSettled([...activeCalls])
        await runtime.close()
      })()
      return closing
    },
  }
}

async function preloadCc5ToolHostModules() {
  const [
    bootstrap,
    shell,
    config,
    settingsCache,
    pluginHooks,
    hooksSnapshot,
    mcpConfig,
    mcpClient,
    permissionSetup,
    appStateStore,
    storeMod,
    toolsMod,
    apiMod,
    searchExtraToolsMod,
    searchPromptMod,
    searchConstantsMod,
    fileStateCacheMod,
    permissionsMod,
    permissionSchemaMod,
    toolOrchestrationMod,
    messagesMod,
    sandboxMod,
    cleanupMod,
    mcpServerMod,
    mcpStdioMod,
    mcpTypesMod,
  ] = await Promise.all([
    import('../bootstrap/state.js'),
    import('../utils/Shell.js'),
    import('../utils/config.js'),
    import('../utils/settings/settingsCache.js'),
    import('../utils/plugins/loadPluginHooks.js'),
    import('../utils/hooks/hooksConfigSnapshot.js'),
    import('../services/mcp/config.js'),
    import('../services/mcp/client.js'),
    import('../utils/permissions/permissionSetup.js'),
    import('../state/AppStateStore.js'),
    import('../state/store.js'),
    import('../tools.js'),
    import('../utils/api.js'),
    import('../utils/searchExtraTools.js'),
    import('@claude-code-best/builtin-tools/tools/SearchExtraToolsTool/prompt.js'),
    import('@claude-code-best/builtin-tools/tools/SearchExtraToolsTool/constants.js'),
    import('../utils/fileStateCache.js'),
    import('../utils/permissions/permissions.js'),
    import('../utils/permissions/PermissionPromptToolResultSchema.js'),
    import('../services/tools/toolOrchestration.js'),
    import('../utils/messages.js'),
    import('../utils/sandbox/sandbox-adapter.js'),
    import('../utils/cleanupRegistry.js'),
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ])
  return {
    bootstrap,
    shell,
    config,
    settingsCache,
    pluginHooks,
    hooksSnapshot,
    mcpConfig,
    mcpClient,
    permissionSetup,
    appStateStore,
    storeMod,
    toolsMod,
    apiMod,
    searchExtraToolsMod,
    searchPromptMod,
    searchConstantsMod,
    fileStateCacheMod,
    permissionsMod,
    permissionSchemaMod,
    toolOrchestrationMod,
    messagesMod,
    sandboxMod,
    cleanupMod,
    mcpServerMod,
    mcpStdioMod,
    mcpTypesMod,
  }
}

type PreloadedCc5ToolHostModules = Awaited<
  ReturnType<typeof preloadCc5ToolHostModules>
>

interface StandbyLineResult {
  readonly line: string
  readonly remainder: Buffer
}

function waitForSingleStandbyBindLine(): Promise<StandbyLineResult | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false
    const finish = (
      fn: () => void,
    ) => {
      if (settled) return
      settled = true
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', onEnd)
      process.stdin.removeListener('error', onError)
      process.removeListener('SIGTERM', onSignal)
      process.removeListener('SIGINT', onSignal)
      fn()
    }
    const onEnd = () => finish(() => resolve(null))
    const onSignal = () => finish(() => resolve(null))
    const onError = () =>
      finish(() => reject(new Error('CC5_TOOL_HOST_REQUEST_REJECTED')))
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      const newlineIndex = buf.indexOf(0x0a)
      if (newlineIndex >= 0) {
        const linePart = buf.subarray(0, newlineIndex)
        const remainder = buf.subarray(newlineIndex + 1)
        if (totalBytes + linePart.length > MAX_STANDBY_BIND_LINE_BYTES) {
          process.stdin.pause()
          finish(() => reject(new Error('CC5_TOOL_HOST_REQUEST_REJECTED')))
          return
        }
        chunks.push(linePart)
        process.stdin.pause()
        const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '')
        finish(() => resolve({ line, remainder }))
        return
      }
      totalBytes += buf.length
      if (totalBytes > MAX_STANDBY_BIND_LINE_BYTES) {
        process.stdin.pause()
        finish(() => reject(new Error('CC5_TOOL_HOST_REQUEST_REJECTED')))
        return
      }
      chunks.push(buf)
    }
    process.stdin.on('data', onData)
    process.stdin.once('end', onEnd)
    process.stdin.once('error', onError)
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
    process.stdin.resume()
  })
}

/** Called only by the explicit full-tool `mcp serve` profile. Its launcher must
 * set background disabling before loading the CLI (Bash caches it on import).
 */
export async function startCc5ToolHost(profilePath: string): Promise<void> {
  const profile = readCc5HostProfile(profilePath)
  requireHost(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === '1')
  const preloaded = await preloadCc5ToolHostModules()
  await bootCc5ToolHostWithProfile(profile, preloaded)
}

/** Standby mode: preloads all heavy static modules while idle, emits a single
 * `openclaude/standby_ready` notification, and waits for one `openclaude/bind_profile`
 * request before binding the session profile and attaching StdioServerTransport.
 */
export async function startCc5ToolHostStandby(): Promise<void> {
  requireHost(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === '1')
  let earlyStopped = false
  const onEarlyStop = () => {
    earlyStopped = true
  }
  process.once('SIGTERM', onEarlyStop)
  process.once('SIGINT', onEarlyStop)
  process.stdin.once('end', onEarlyStop)
  let preloaded: PreloadedCc5ToolHostModules
  try {
    preloaded = await preloadCc5ToolHostModules()
  } finally {
    process.removeListener('SIGTERM', onEarlyStop)
    process.removeListener('SIGINT', onEarlyStop)
    process.stdin.removeListener('end', onEarlyStop)
  }
  if (earlyStopped || process.stdin.readableEnded) return
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: CC5_STANDBY_READY_METHOD })}\n`,
  )
  const received = await waitForSingleStandbyBindLine()
  if (!received) return
  let parsedRow: unknown
  try {
    parsedRow = JSON.parse(received.line)
  } catch {
    process.exitCode = 1
    throw new Error('CC5_TOOL_HOST_REQUEST_REJECTED')
  }
  const rawId =
    parsedRow &&
    typeof parsedRow === 'object' &&
    !Array.isArray(parsedRow) &&
    (typeof (parsedRow as Record<string, unknown>).id === 'string' ||
      typeof (parsedRow as Record<string, unknown>).id === 'number')
      ? ((parsedRow as Record<string, unknown>).id as string | number)
      : undefined
  try {
    const req = parseCc5BindProfileRequest(parsedRow)
    applyCc5StandbyEnvOverrides(req.envOverrides ?? {}, process.env)
    const profile = readCc5HostProfile(req.profilePath)
    await bootCc5ToolHostWithProfile(profile, preloaded, {
      bindAckId: req.id,
      stdinRemainder: received.remainder,
    })
  } catch (error) {
    if (rawId !== undefined) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: rawId,
          error: { code: -32600, message: 'CC5_TOOL_HOST_REQUEST_REJECTED' },
        })}\n`,
      )
    }
    throw error
  }
}

async function bootCc5ToolHostWithProfile(
  profile: Cc5HostProfile,
  mods: PreloadedCc5ToolHostModules,
  standbyBind?: {
    readonly bindAckId: string | number
    readonly stdinRemainder: Buffer
  },
): Promise<void> {
  const { bootstrap } = mods
  bootstrap.enableToolOnlyMode()
  bootstrap.setIsInteractive(false)
  bootstrap.setOriginalCwd(profile.cwd)
  bootstrap.setProjectRoot(profile.cwd)
  mods.shell.setCwd(profile.cwd)
  mods.config.enableConfigs()
  if (profile.settingsPath) {
    bootstrap.setFlagSettingsPath(profile.settingsPath)
    mods.settingsCache.resetSettingsCache()
  }
  await mods.pluginHooks.loadPluginHooks()
  mods.hooksSnapshot.captureHooksConfigSnapshot()
  // MCP servers only read the explicit config path and the cwd/settings already in place above, so
  // their boot can overlap the permission context. The pool is assembled from the same two values
  // as before, in the same order.
  const mcpPrefetch = profile.mcpConfigPath
    ? connectCc5McpTools(profile.mcpConfigPath, mods)
    : undefined
  mcpPrefetch?.catch(() => {})
  const assistantOrchestrator = isCc5AssistantOrchestratorEnv(process.env)
  const { toolPermissionContext } =
    await mods.permissionSetup.initializeToolPermissionContext({
      allowedToolsCli: [],
      disallowedToolsCli: profile.disallowedTools,
      baseToolsCli: assistantOrchestrator ? [''] : [],
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      addDirs: [],
    })
  // Prompts are answered by the client (canUseTool below); CCB's own headless auto-reject would deny them first.
  const permissionContext = toolPermissionContext
  const store = mods.storeMod.createStore({
    ...mods.appStateStore.getDefaultAppState(),
    toolPermissionContext: permissionContext,
  })
  const { clients, tools: mcpTools } = mcpPrefetch
    ? await mcpPrefetch
    : { clients: [], tools: [] }
  const assembledTools = mods.toolsMod.assembleToolPool(
    store.getState().toolPermissionContext,
    mcpTools,
  )
  const { toolToAPISchema } = mods.apiMod
  const { isSearchExtraToolsEnabled } = mods.searchExtraToolsMod
  const { isDeferredTool } = mods.searchPromptMod
  const { SEARCH_EXTRA_TOOLS_TOOL_NAME } = mods.searchConstantsMod
  const agents: [] = []
  const model = 'claude-sonnet-5'
  const getToolPermissionContext = async () =>
    store.getState().toolPermissionContext
  const nonInteractiveForSearch = assembledTools.filter(
    tool => !INTERACTIVE_TOOLS.has(tool.name),
  )
  const toolSearch = assistantOrchestrator
    ? false
    : await isSearchExtraToolsEnabled(
        model,
        nonInteractiveForSearch,
        getToolPermissionContext,
        agents,
        'cc5-tool-host',
      )
  const { tools, listedTools } = selectCc5HostTools(assembledTools, {
    advisorParent: profile.advisorParent,
    assistantOrchestrator,
    toolSearch,
    isDeferredTool,
    searchToolName: SEARCH_EXTRA_TOOLS_TOOL_NAME,
  })
  const listedSchemas = await Promise.all(
    listedTools.map(async tool => {
      const schema = (await toolToAPISchema(tool, {
        getToolPermissionContext,
        tools,
        agents,
        model,
      })) as {
        name?: unknown
        description?: unknown
        input_schema?: unknown
      }
      requireHost(
        typeof schema.name === 'string' &&
          typeof schema.description === 'string' &&
          schema.input_schema &&
          typeof schema.input_schema === 'object' &&
          !Array.isArray(schema.input_schema),
      )
      return {
        name: schema.name,
        description: schema.description,
        inputSchema: schema.input_schema as Record<string, unknown>,
      }
    }),
  )
  requireHost(
    listedSchemas.length >= 1 &&
      listedSchemas.length <= MAX_TOOLS &&
      new Set(listedSchemas.map(schema => schema.name)).size ===
        listedSchemas.length &&
      listedSchemas.every(
        schema =>
          TOOL_NAME.test(schema.name) && schema.inputSchema.type === 'object',
      ),
  )
  const { createFileStateCacheWithSizeLimit } = mods.fileStateCacheMod
  const { hasPermissionsToUseTool } = mods.permissionsMod
  const {
    outputSchema: permissionOutputSchema,
    permissionPromptToolResultToPermissionDecision,
  } = mods.permissionSchemaMod
  const { ResultSchema } = mods.mcpTypesMod
  // Set once the MCP server exists: a prompt is a client request inside the pending tools/call.
  let askClient: ((params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) | undefined
  type CanUseTool = typeof hasPermissionsToUseTool
  const canUseTool: CanUseTool = async (...args) => {
    const decision = await hasPermissionsToUseTool(...args)
    if (decision.behavior !== 'ask') return decision
    const [tool, input, toolUseContext, , toolUseID] = args
    let reply: unknown
    try {
      // The same can_use_tool payload a local CCB writes to stdout; the gateway answers it with its card.
      reply = await askClient?.({ tool_name: tool.name, input, tool_use_id: toolUseID },
        toolUseContext.abortController.signal)
    } catch {}
    const parsed = permissionOutputSchema().safeParse(reply)
    return permissionPromptToolResultToPermissionDecision(parsed.success ? parsed.data
      : { behavior: 'deny', message: 'The user did not answer this permission request.', toolUseID },
      tool, input, toolUseContext)
  }
  const { runTools } = mods.toolOrchestrationMod
  const { createAssistantMessage } = mods.messagesMod
  const { SandboxManager } = mods.sandboxMod
  if (
    SandboxManager.getSandboxUnavailableReason() &&
    SandboxManager.isSandboxRequired()
  )
    throw new Error('CC5_TOOL_HOST_SANDBOX_REQUIRED')
  if (SandboxManager.isSandboxingEnabled())
    await SandboxManager.initialize(async () => false)
  const { runCleanupFunctions } = mods.cleanupMod
  let inProgress = new Set<string>()
  let responseLength = 0
  let nativeSessionId: string | undefined
  let context: ToolUseContext = {
    abortController: new AbortController(),
    options: {
      commands: [],
      tools,
      debug: false,
      verbose: false,
      mainLoopModel: 'claude-sonnet-5',
      thinkingConfig: { type: 'disabled' },
      mcpClients: clients,
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    getAppState: store.getState,
    setAppState: store.setState,
    messages: [],
    readFileState: createFileStateCacheWithSizeLimit(100),
    requireCanUseTool: true,
    setInProgressToolUseIDs: update => {
      inProgress = update(inProgress)
    },
    setResponseLength: update => {
      responseLength = update(responseLength)
    },
    updateFileHistoryState: update =>
      store.setState(state => ({
        ...state,
        fileHistory: update(state.fileHistory),
      })),
    updateAttributionState: update =>
      store.setState(state => ({
        ...state,
        attribution: update(state.attribution),
      })),
  }
  const dispatcher = createCc5ToolDispatcher(
    {
      async execute(call) {
        if (!nativeSessionId) {
          nativeSessionId = call.nativeSessionId
          bootstrap.switchSession(
            nativeSessionId as Parameters<typeof bootstrap.switchSession>[0],
          )
        }
        const block: ToolUseBlock = {
          type: 'tool_use',
          id: call.toolUseId,
          name: call.name,
          input: call.input,
        }
        const assistant = createAssistantMessage({ content: [block] })
        const callAbort = new AbortController()
        let callMessages = [...context.messages.slice(-62), assistant]
        context = { ...context, messages: [...context.messages.slice(-62), assistant] }
        let callContext: ToolUseContext = {
          ...context,
          abortController: callAbort,
          messages: callMessages,
        }
        const onAbort = () =>
          callAbort.abort(call.signal.reason ?? 'cc5-tool-call-cancelled')
        call.signal.addEventListener('abort', onAbort, { once: true })
        if (call.signal.aborted) onAbort()
        let result: CallToolResult | undefined
        // A tool's follow-up user messages (a skill's body, ExecuteExtraTool's "not discovered yet") are what a
        // local model reads next; here they travel inside this call's result, after the tool's own content.
        const followUp: string[] = []
        try {
          for await (const update of runTools(
            [block],
            [assistant],
            canUseTool,
            callContext,
          )) {
            callContext = {
              ...update.newContext,
              abortController: callAbort,
              messages: callMessages,
            }
            if (!update.message) continue
            callMessages = [...callMessages, update.message]
            callContext = { ...callContext, messages: callMessages }
            context = {
              ...context,
              messages: [...context.messages.slice(-62), update.message],
            }
            const message = update.message as Message & {
              message?: {
                content?: Array<{
                  type: string
                  tool_use_id?: string
                  content?: unknown
                  is_error?: boolean
                }>
              }
            }
            if (message.type === 'user' && typeof message.message?.content === 'string')
              followUp.push(message.message.content)
            for (const item of Array.isArray(message.message?.content)
              ? message.message.content
              : []) {
              if (message.type === 'user' && item.type === 'text' && typeof (item as { text?: unknown }).text === 'string')
                followUp.push((item as { text: string }).text)
              if (
                item.type !== 'tool_result' ||
                item.tool_use_id !== call.toolUseId
              )
                continue
              requireHost(!result)
              result = {
                content: toMcpContent(item.content),
                isError: item.is_error === true,
              }
            }
          }
        } finally {
          call.signal.removeEventListener('abort', onAbort)
        }
        if (!result && call.signal.aborted) {
          return {
            content: [{ type: 'text' as const, text: '[cc5 tool cancelled]' }],
            isError: true,
          }
        }
        requireHost(result)
        if (followUp.length > 0)
          result = { ...result, content: [...result.content, ...followUp.map(text => ({ type: 'text' as const, text }))] }
        const failed = result.isError === true
        const sourcePath =
          (call.name === 'Read' || call.name === 'Write') &&
          typeof call.input.file_path === 'string'
            ? call.input.file_path
            : undefined
        return boundCc5ToolResultSize(result, sourcePath).catch(() => ({
          content: [
            {
              type: 'text' as const,
              text: '[cc5 tool result omitted: too large to transfer]',
            },
          ],
          isError: failed,
        }))
      },
      async close() {
        context.abortController.abort('cc5-tool-host-closed')
        for (const client of clients) {
          if (client.type === 'connected')
            await client.cleanup().catch(() => {})
        }
        await SandboxManager.reset()
        await runCleanupFunctions()
      },
    },
    new Set(listedSchemas.map(schema => schema.name)),
    {
      maxConcurrent: 8,
      isConcurrentSafe: (name, input) =>
        isCc5ToolConcurrencySafe(name, input, tools),
    },
  )
  const { Server } = mods.mcpServerMod
  const { StdioServerTransport } = mods.mcpStdioMod
  const { CallToolRequestSchema, ListToolsRequestSchema } = mods.mcpTypesMod
  const server = new Server(
    { name: 'openclaude-cc5-tool-host', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  askClient = (params, signal) => server.request({ method: 'openclaude/can_use_tool', params }, ResultSchema,
    { signal, timeout: PERMISSION_TIMEOUT_MS })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listedSchemas,
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    dispatcher.call(request.params, extra.signal),
  )
  let shutdown: Promise<void> | undefined
  const close = () =>
    (shutdown ??= dispatcher.close().finally(async () => {
      await server.close()
      process.removeListener('SIGTERM', onSignal)
      process.removeListener('SIGINT', onSignal)
      process.stdin.removeListener('end', onSignal)
    }))
  const onSignal = () => {
    void close().catch(() => {
      process.exitCode = 1
    })
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  process.stdin.once('end', onSignal)
  try {
    if (standbyBind && standbyBind.stdinRemainder.length > 0) {
      process.stdin.unshift(standbyBind.stdinRemainder)
    }
    await server.connect(new StdioServerTransport())
    if (standbyBind) {
      // `waitForSingleStandbyBindLine` paused stdin while binding; StdioServerTransport.start()
      // only attaches a 'data' listener and does not call resume(), so resume explicitly here.
      process.stdin.resume()
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: standbyBind.bindAckId,
          result: { bound: true },
        })}\n`,
      )
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** The same client code a local chat uses for --mcp-config: parse the file,
 * then let CCB connect every server and build the MCP tool objects. */
async function connectCc5McpTools(
  mcpConfigPath: string,
  mods: PreloadedCc5ToolHostModules,
) {
  const { parseMcpConfigFromFilePath } = mods.mcpConfig
  const parsed = parseMcpConfigFromFilePath({
    filePath: mcpConfigPath,
    expandVars: true,
    scope: 'dynamic',
  })
  requireHost(parsed.config && parsed.errors.length === 0)
  const { prefetchAllMcpResources } = mods.mcpClient
  const { clients, tools } = await prefetchAllMcpResources(
    parsed.config.mcpServers,
  )
  return { clients, tools }
}

function toMcpContent(value: unknown): CallToolResult['content'] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  requireHost(Array.isArray(value))
  return value.map(block => {
    requireHost(block && typeof block === 'object')
    if (block.type === 'text' && typeof block.text === 'string')
      return { type: 'text' as const, text: block.text }
    requireHost(
      block.type === 'image' &&
        block.source?.type === 'base64' &&
        typeof block.source.media_type === 'string' &&
        typeof block.source.data === 'string',
    )
    return {
      type: 'image' as const,
      mimeType: block.source.media_type,
      data: block.source.data,
    }
  })
}

/** Keep an oversized tool result under maxResultBytes without turning image
 * data into text: text blocks keep their head plus a truncation note, image
 * blocks are recompressed into the remaining byte budget (split proportionally
 * when there are several), and any image that cannot fit is replaced by a
 * placeholder. Image failures degrade that one block; they never fail a turn. */
export async function boundCc5ToolResultSize(
  result: CallToolResult,
  sourcePath?: string,
): Promise<CallToolResult> {
  const isError = result.isError === true
  if (resultBytes({ content: result.content, isError }) <= maxResultBytes)
    return result
  const originalBytes = resultBytes({ content: result.content, isError })
  const note = `\n\n[cc5 tool result truncated: original ${originalBytes} bytes]`
  const content = (Array.isArray(result.content)
    ? result.content
    : []) as unknown as Array<Record<string, unknown>>
  const isImage = (
    block: Record<string, unknown>,
  ): block is { type: 'image'; mimeType?: string; data: string } =>
    block.type === 'image' && typeof block.data === 'string'
  const images = content.filter(isImage)
  if (images.length === 0) return truncateTextResult(content, isError, note)
  // Text keeps priority: when placeholders alone overflow, truncate the text.
  const placeheld = content.map(block =>
    isImage(block)
      ? textBlock(imageOmittedText(base64Bytes(block.data), sourcePath))
      : block,
  )
  if (
    resultBytes({ content: appendNote(placeheld, note), isError }) >
    maxResultBytes
  )
    return truncateTextResult(placeheld, isError, note)
  // Spend the remaining budget on the images, proportionally to their raw size.
  const reserved = resultBytes({
    content: appendNote(
      content.filter(block => !isImage(block)),
      note,
    ),
    isError,
  })
  const imageBudget = maxResultBytes - reserved
  const totalRaw = images.reduce(
    (sum, block) => sum + base64Bytes(block.data),
    0,
  )
  const boundedImages = new Map<
    Record<string, unknown>,
    Record<string, unknown>
  >()
  if (imageBudget > images.length * 256 && totalRaw > 0) {
    const { compressImageBuffer } = await import('../utils/imageResizer.js')
    for (const image of images) {
      const rawBytes = base64Bytes(image.data)
      const share = Math.floor(
        ((imageBudget - images.length * 256) * rawBytes) / totalRaw,
      )
      const maxBytes = Math.floor(((share * 3) / 4) * 0.95)
      try {
        const compressed = await compressImageBuffer(
          Buffer.from(image.data, 'base64'),
          Math.max(maxBytes, 1024),
          typeof image.mimeType === 'string' ? image.mimeType : undefined,
        )
        boundedImages.set(image, {
          type: 'image',
          mimeType: compressed.mediaType,
          data: compressed.base64,
        })
      } catch {
        boundedImages.set(
          image,
          textBlock(imageOmittedText(rawBytes, sourcePath)),
        )
      }
    }
  }
  const bounded = content.map(block =>
    isImage(block)
      ? (boundedImages.get(block) ??
        textBlock(imageOmittedText(base64Bytes(block.data), sourcePath)))
      : block,
  )
  let final = appendNote(bounded, note)
  // Compression can overshoot its share; drop the largest image until it fits.
  while (resultBytes({ content: final, isError }) > maxResultBytes) {
    const largest = final.reduce<{ index: number; length: number } | null>(
      (best, block, index) => {
        const length = isImage(block) ? block.data.length : 0
        return length > (best?.length ?? 0) ? { index, length } : best
      },
      null,
    )
    if (!largest || largest.length === 0)
      return truncateTextResult(bounded, isError, note)
    final = final.map((block, index) =>
      index === largest.index
        ? textBlock(
            imageOmittedText(base64Bytes(block.data as string), sourcePath),
          )
        : block,
    )
  }
  return { content: final as unknown as CallToolResult['content'], isError }
}

const imageOmittedText = (bytes: number, sourcePath?: string): string =>
  `[image omitted: original ${bytes} bytes, too large to transfer` +
  `${sourcePath ? `; source: ${sourcePath}` : ''}; read a smaller region or downscale]`

function resultBytes(result: { content: unknown; isError: boolean }): number {
  return Buffer.byteLength(
    JSON.stringify({ content: result.content, isError: result.isError }),
  )
}

function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

function textBlock(text: string): Record<string, unknown> {
  return { type: 'text', text }
}

function appendNote(
  content: Array<Record<string, unknown>>,
  note: string,
): Array<Record<string, unknown>> {
  const copy = content.map(block => ({ ...block }))
  for (let index = copy.length - 1; index >= 0; index--) {
    const block = copy[index]
    if (block.type === 'text' && typeof block.text === 'string') {
      copy[index] = textBlock(`${block.text}${note}`)
      return copy
    }
  }
  copy.push(textBlock(note.trimStart()))
  return copy
}

/** Cut a UTF-8 buffer at a whole-character boundary so the model never sees U+FFFD. */
function truncateUtf8(bytes: Buffer, length: number): string {
  let end = Math.min(length, bytes.length)
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

function truncateTextResult(
  content: Array<Record<string, unknown>>,
  isError: boolean,
  note: string,
): CallToolResult {
  const head = content
    .map(block =>
      typeof block.text === 'string' ? block.text : JSON.stringify(block),
    )
    .join('\n\n')
  const bytes = Buffer.from(head, 'utf8')
  const render = (length: number): CallToolResult => ({
    content: [{ type: 'text', text: `${truncateUtf8(bytes, length)}${note}` }],
    isError,
  })
  let low = 0
  let high = bytes.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (
      resultBytes({ content: render(middle).content, isError }) <=
      maxResultBytes
    )
      low = middle
    else high = middle - 1
  }
  return render(low)
}
