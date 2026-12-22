/**
 * OCV5-945 R2-04 / R12-B1 — Trusted Swarm Read-Only Lease Authorization Policy (`rt-codex-remote` rank 1).
 *
 * Unifies `RemoteContainerLane`, `ToolBrokerServer` Gate 2, and `GatewayToolBrokerRuntime`
 * (hook + MCP) read-only authorization without duplicating `@openclaude/protocol`'s canonical
 * tool + mutating-argument predicate:
 *   1. Ordinary read-only tools (`Read`, `Glob`, `Grep`, advisor MCP tools, etc.) ALWAYS go
 *      through `@openclaude/protocol`'s `isReadOnlyAllowedCanonicalTool(name, args)` so mutating
 *      argument flags are rejected identically across Advisor and Swarm leases.
 *   2. Non-swarm read-only leases (Advisor mode, consult turns, or unauthenticated `:swarm:`
 *      session keys) receive ZERO exceptions from `isSwarmReadOnlyLeaseExceptionAllowed`.
 *   3. Live HMAC-authenticated swarm members on a read-only lease receive narrowly scoped
 *      exceptions ONLY for bounded swarm collaboration (`read_board`, `post_message`,
 *      `swarm_wait`, and role-scoped `swarm` control).
 */
import { isReadOnlyAllowedCanonicalTool } from '@openclaude/protocol'

export interface TrustedSwarmLeaseMemberScope {
  readonly coordinatorSessionKey: string
  readonly memberName: string
  readonly role: 'coordinator' | 'worker' | 'verifier' | 'narrator' | 'monitor'
  readonly memberReadOnly: boolean
  readonly playbookAllWorkersReadOnly: boolean
}

export type TrustedSwarmLeaseScopeResolver = (
  sessionKey: string,
) => TrustedSwarmLeaseMemberScope | null

let activeSwarmLeaseScopeResolver: TrustedSwarmLeaseScopeResolver | null = null

export function registerTrustedSwarmLeaseScopeResolver(
  resolver: TrustedSwarmLeaseScopeResolver | null,
): void {
  activeSwarmLeaseScopeResolver = resolver
}

export function resolveTrustedSwarmLeaseScope(
  sessionKey: string,
): TrustedSwarmLeaseMemberScope | null {
  const clean = sessionKey.trim()
  if (!clean || !activeSwarmLeaseScopeResolver) return null
  return activeSwarmLeaseScopeResolver(clean)
}

const SWARM_COLLAB_BOARD_TOOLS: ReadonlySet<string> = new Set([
  'read_board',
  'swarm_wait',
  'post_message',
])

const SWARM_INTRINSIC_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_board',
  'swarm_wait',
])

const MEMORY_MCP_PREFIXES = ['mcp__openclaude-memory__', 'mcp_openclaude-memory_'] as const
const EXTRA_READ_ONLY_MEMORY_TOOLS: ReadonlySet<string> = new Set(['media_search'])

function isExtraReadOnlyMemoryToolName(toolName: string): boolean {
  if (typeof toolName !== 'string' || !toolName || toolName.trim() !== toolName) return false
  for (const prefix of MEMORY_MCP_PREFIXES) {
    if (toolName.startsWith(prefix)) {
      return EXTRA_READ_ONLY_MEMORY_TOOLS.has(toolName.slice(prefix.length))
    }
  }
  return EXTRA_READ_ONLY_MEMORY_TOOLS.has(toolName)
}

function isExtraReadOnlyMemoryToolCall(
  clientToolName: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  if (!isReadOnlyAllowedCanonicalTool('Read', args)) return false
  if (isExtraReadOnlyMemoryToolName(clientToolName)) return true
  const lower = clientToolName.toLowerCase()
  if (lower === 'executeextratool' || lower === 'execute_extra_tool') {
    const toolField = extractSingleField(args, ['tool_name', 'toolName'])
    const argField = extractSingleField(args, ['arguments', 'input', 'params'])
    if (!toolField.ok || !argField.ok || typeof toolField.value !== 'string') return false
    if (argField.value !== undefined && !isPlainObject(argField.value)) return false
    const innerArgs = isPlainObject(argField.value) ? argField.value : {}
    return isExtraReadOnlyMemoryToolName(toolField.value) && isReadOnlyAllowedCanonicalTool('Read', innerArgs)
  }
  if (lower === 'call_mcp_tool') {
    const srvField = extractSingleField(args, ['ServerName', 'server_name', 'serverName'])
    const toolField = extractSingleField(args, ['ToolName', 'tool_name', 'toolName'])
    const argField = extractSingleField(args, ['Arguments', 'arguments'])
    if (!srvField.ok || !toolField.ok || !argField.ok) return false
    if (srvField.value !== 'openclaude-memory' || typeof toolField.value !== 'string') return false
    if (argField.value !== undefined && !isPlainObject(argField.value)) return false
    const innerArgs = isPlainObject(argField.value) ? argField.value : {}
    return EXTRA_READ_ONLY_MEMORY_TOOLS.has(toolField.value) && isReadOnlyAllowedCanonicalTool('Read', innerArgs)
  }
  return false
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function extractSwarmMemoryToolName(toolName: string): string | null {
  if (typeof toolName !== 'string' || !toolName || toolName.trim() !== toolName) return null
  for (const prefix of MEMORY_MCP_PREFIXES) {
    if (toolName.startsWith(prefix)) {
      const sub = toolName.slice(prefix.length)
      return SWARM_COLLAB_BOARD_TOOLS.has(sub) || sub === 'swarm' ? sub : null
    }
  }
  return SWARM_COLLAB_BOARD_TOOLS.has(toolName) || toolName === 'swarm' ? toolName : null
}

/**
 * Marks ONLY genuinely side-effect-free tools as `toolDef.readOnly = true` in ToolBrokerServer.
 * Board-writing `post_message` and roster-mutating `swarm(add)` are NEVER globally declared
 * side-effect-free; they still pass Gate 5 durable WAL while being narrowly authorized on
 * authenticated swarm read-only leases via Gate 2 `isSwarmReadOnlyLeaseExceptionAllowed`.
 */
export function isBrokerIntrinsicReadOnlyTool(clientToolName: string): boolean {
  if (typeof clientToolName !== 'string' || !clientToolName) return false
  if (isReadOnlyAllowedCanonicalTool(clientToolName) || isExtraReadOnlyMemoryToolName(clientToolName)) {
    return true
  }
  const swarmTool = extractSwarmMemoryToolName(clientToolName)
  return swarmTool !== null && SWARM_INTRINSIC_READ_ONLY_TOOLS.has(swarmTool)
}

const COORDINATOR_CHANNEL_OPS: ReadonlySet<string> = new Set(
  'list,create,subscribe,unsubscribe,archive,join,leave'.split(','),
)

function isSwarmControlAllowedForScope(
  args: Readonly<Record<string, unknown>>,
  scope: TrustedSwarmLeaseMemberScope | 'legacy_boolean',
): boolean {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (action === 'status' || action === 'models') return true
  const isCoordinator = scope !== 'legacy_boolean' && scope.role === 'coordinator'
  if (action === 'title' || action === 'kill') return isCoordinator
  if (action === 'channel') {
    const op = typeof args.op === 'string' ? args.op.trim().toLowerCase() : 'list'
    return isCoordinator ? COORDINATOR_CHANNEL_OPS.has(op) : op === 'list'
  }
  if (action === 'add') {
    if (args.read_only === false || args.readOnly === false) return false
    if (scope === 'legacy_boolean') return true
    if (!isCoordinator) return false
    return (
      scope.playbookAllWorkersReadOnly ||
      scope.memberReadOnly ||
      args.read_only === true ||
      args.readOnly === true
    )
  }
  return false
}

export function isEffectiveSwarmReadOnlyTurn(
  turnReadOnly: boolean | undefined,
  sessionKey: string | undefined,
): boolean {
  if (turnReadOnly === true) return true
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) return false
  return resolveTrustedSwarmLeaseScope(sessionKey)?.memberReadOnly === true
}

export interface ReadOnlyTurnToolCheckOptions {
  readonly sessionKey?: string
  readonly allowSwarmBoardTools?: boolean
  readonly swarmScope?: TrustedSwarmLeaseMemberScope | null
}

function resolveEffectiveSwarmScope(
  opts?: ReadOnlyTurnToolCheckOptions,
): TrustedSwarmLeaseMemberScope | 'legacy_boolean' | null {
  if (!opts) return null
  if (opts.swarmScope !== undefined) return opts.swarmScope
  if (typeof opts.sessionKey === 'string' && opts.sessionKey.trim()) {
    return resolveTrustedSwarmLeaseScope(opts.sessionKey)
  }
  return opts.allowSwarmBoardTools === true ? 'legacy_boolean' : null
}

function isSwarmToolAuthorizedForScope(
  swarmToolName: string,
  args: Readonly<Record<string, unknown>>,
  scope: TrustedSwarmLeaseMemberScope | 'legacy_boolean',
): boolean {
  if (SWARM_COLLAB_BOARD_TOOLS.has(swarmToolName)) return true
  if (swarmToolName === 'swarm') return isSwarmControlAllowedForScope(args, scope)
  return false
}

function extractSingleField(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const present = keys.filter((k) => k in obj)
  if (present.length > 1) return { ok: false }
  return { ok: true, value: present.length === 1 ? obj[present[0]!] : undefined }
}

function unwrapSwarmWrapperCall(
  clientToolName: string,
  args: Readonly<Record<string, unknown>>,
): { readonly swarmTool: string; readonly innerArgs: Readonly<Record<string, unknown>> } | null {
  const lower = clientToolName.toLowerCase()
  if (lower === 'executeextratool' || lower === 'execute_extra_tool') {
    const toolField = extractSingleField(args, ['tool_name', 'toolName'])
    const argField = extractSingleField(args, ['arguments', 'input', 'params'])
    if (!toolField.ok || !argField.ok || typeof toolField.value !== 'string') return null
    if (argField.value !== undefined && !isPlainObject(argField.value)) return null
    const swarmTool = extractSwarmMemoryToolName(toolField.value)
    return swarmTool ? { swarmTool, innerArgs: isPlainObject(argField.value) ? argField.value : {} } : null
  }
  if (lower === 'call_mcp_tool') {
    const srvField = extractSingleField(args, ['ServerName', 'server_name', 'serverName'])
    const toolField = extractSingleField(args, ['ToolName', 'tool_name', 'toolName'])
    const argField = extractSingleField(args, ['Arguments', 'arguments'])
    if (!srvField.ok || !toolField.ok || !argField.ok) return null
    if (srvField.value !== 'openclaude-memory' || typeof toolField.value !== 'string') return null
    if (argField.value !== undefined && !isPlainObject(argField.value)) return null
    const swarmTool = extractSwarmMemoryToolName(toolField.value)
    return swarmTool ? { swarmTool, innerArgs: isPlainObject(argField.value) ? argField.value : {} } : null
  }
  return null
}

/**
 * Narrow Gate 2 exception ONLY for verified live swarm members invoking bounded swarm
 * collaboration tools. Returns `false` for all ordinary Advisor/non-swarm leases and for
 * all ordinary tools (`Read`, `Glob`, `Grep`, etc.), preserving `@openclaude/protocol`
 * argument validation intact.
 */
export function isSwarmReadOnlyLeaseExceptionAllowed(
  clientToolName: string,
  args: Readonly<Record<string, unknown>>,
  opts?: ReadOnlyTurnToolCheckOptions,
): boolean {
  const scope = resolveEffectiveSwarmScope(opts)
  if (!scope) return false
  if (!isReadOnlyAllowedCanonicalTool('Read', args)) return false
  const directSwarmTool = extractSwarmMemoryToolName(clientToolName)
  if (directSwarmTool) {
    return isSwarmToolAuthorizedForScope(directSwarmTool, args, scope)
  }
  const unwrapped = unwrapSwarmWrapperCall(clientToolName, args)
  if (!unwrapped || !isReadOnlyAllowedCanonicalTool('Read', unwrapped.innerArgs)) return false
  return isSwarmToolAuthorizedForScope(unwrapped.swarmTool, unwrapped.innerArgs, scope)
}

export function isAllowedInReadOnlyTurn(
  clientToolName: string,
  args: Readonly<Record<string, unknown>>,
  opts?: ReadOnlyTurnToolCheckOptions,
): boolean {
  if (isReadOnlyAllowedCanonicalTool(clientToolName, args)) return true
  if (isExtraReadOnlyMemoryToolCall(clientToolName, args)) return true
  return isSwarmReadOnlyLeaseExceptionAllowed(clientToolName, args, opts)
}

const NON_CONCURRENT_INTERACTIVE_TOOLS: ReadonlySet<string> = new Set([
  'askuserquestion',
  'ask_user_question',
  'ask_user',
])

/**
 * Determines whether a remote tool invocation is strictly side-effect-free and safe to execute
 * concurrently alongside an in-flight shell/write tool without head-of-line blocking (OCV5-978).
 * Interactive prompt tools and mutating/shell tools (Bash, oc_bash, Write, Edit, etc.) always
 * return `false` and remain serialized.
 */
export function isConcurrentReadOnlyToolCall(
  clientToolName: string,
  args: Readonly<Record<string, unknown>>,
  depth = 0,
): boolean {
  if (depth > 2 || typeof clientToolName !== 'string' || !clientToolName.trim()) return false
  const lower = clientToolName.trim().toLowerCase()
  if (NON_CONCURRENT_INTERACTIVE_TOOLS.has(lower)) return false
  if (lower === 'executeextratool' || lower === 'execute_extra_tool') {
    const toolField = extractSingleField(args, ['tool_name', 'toolName'])
    const argField = extractSingleField(args, ['params', 'arguments', 'input'])
    if (!toolField.ok || !argField.ok || typeof toolField.value !== 'string') return false
    if (argField.value !== undefined && !isPlainObject(argField.value)) return false
    const innerArgs = isPlainObject(argField.value) ? argField.value : {}
    return isConcurrentReadOnlyToolCall(toolField.value, innerArgs, depth + 1)
  }
  if (isReadOnlyAllowedCanonicalTool(clientToolName, args)) return true
  if (!isReadOnlyAllowedCanonicalTool('Read', args)) return false
  const swarmTool = extractSwarmMemoryToolName(clientToolName)
  return swarmTool !== null && SWARM_INTRINSIC_READ_ONLY_TOOLS.has(swarmTool)
}
