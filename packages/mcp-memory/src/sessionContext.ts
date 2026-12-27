/**
 * Per-connection MCP session context (OCV5-1153 / P1-5b).
 *
 * When `openclaude-memory` runs as one daemon shared by every engine session in a
 * container, nothing session-specific may live in `process.env` or module-level
 * state: Session A would read Session B's agent id, session key, token file or
 * skill-training run id. Every `OPENCLAUDE_*` identity value is therefore frozen
 * into one immutable `McpSessionContext` when the connection is established and
 * handed explicitly to every handler.
 *
 * Zero side effects, zero imports from the MCP SDK — safe to import from tests,
 * the daemon and the legacy single-session entry alike.
 */

import { dirname } from 'node:path'

export interface McpSessionContext {
  /** Frozen copy of the connecting client's environment (never the daemon's own). */
  readonly env: Readonly<NodeJS.ProcessEnv>
  /** Working directory of the connecting client process. */
  readonly cwd: string
  readonly agentId: string
  readonly sessionKey: string
  /** Delegation depth injected by the gateway; > 0 means sub-agent (no user surface). */
  readonly delegationDepth: number
  readonly engineId: string
  readonly advisorReadOnly: boolean
  readonly skillEvalMode: boolean
  /** Authoritative skill-training run id; empty in normal sessions. */
  readonly skillTrainRunId: string
  readonly gatewayPort: string
  readonly askUserMcpEscape: boolean
  /** Raw `OPENCLAUDE_MCP_MEMORY_DISABLE` value (parsed by the server). */
  readonly disabledToolsRaw: string | undefined
}

/**
 * Environment keys that are consumed by process-global code (`@openclaude/storage`
 * reads `OPENCLAUDE_HOME` etc. straight from `process.env`) and therefore cannot be
 * isolated per connection. Two clients may only share a daemon when their values
 * for ALL of these keys are identical — the stdio proxy folds them into the socket
 * name and the daemon re-verifies on handshake.
 */
export const DAEMON_GLOBAL_ENV_KEYS: readonly string[] = [
  'HOME',
  'OPENCLAUDE_HOME',
  'OPENCLAUDE_STATE_DIR',
  'OPENCLAUDE_RUNTIME_DIR',
  'OPENCLAUDE_BASELINE_SKILLS_DIR',
  'OPENCLAUDE_DEFAULT_AGENT_ID',
  'OPENCLAUDE_V3_MASTER_BASE_URL',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
  'OPENCLAUDE_V3_CONTAINER_TOKEN_FILE',
  'OC_USER_ID',
  'OC_MEMORY_POLICY_HOME',
  'OC_SESSIONS_STORE',
  'OC_BASH_REGISTRY_DIR',
  'NODE_OPTIONS',
  'NODE_PATH',
]

/** Keys a freshly spawned daemon inherits: process-global ones + minimal runtime basics. */
export const DAEMON_INHERIT_ENV_KEYS: readonly string[] = [
  ...DAEMON_GLOBAL_ENV_KEYS,
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TZ',
  'USER',
  'LOGNAME',
  'SHELL',
]

function isEphemeralLaunchHome(home: string, openClaudeHome: string): boolean {
  const normHome = home.replace(/\/+$/, '')
  const normOcHome = openClaudeHome.replace(/\/+$/, '')
  return (
    normHome.startsWith(`${normOcHome}/antigravity-cli/launch/`) ||
    normHome.startsWith('/tmp/openclaude-')
  )
}

/**
 * Sanitised env for a freshly spawned daemon: process-global keys + runtime basics +
 * daemon tunables ONLY. Session identity (agent id, session key, token files,
 * train-run id …) must never become the daemon's ambient environment.
 */
export function buildDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const daemonEnv: NodeJS.ProcessEnv = {}
  for (const key of DAEMON_INHERIT_ENV_KEYS) {
    if (env[key] !== undefined) daemonEnv[key] = env[key]
  }
  const ocHome = env.OPENCLAUDE_HOME?.trim()
  if (ocHome && daemonEnv.HOME && isEphemeralLaunchHome(daemonEnv.HOME, ocHome)) {
    daemonEnv.HOME = dirname(ocHome)
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('OC_MCP_MEMORY_DAEMON')) daemonEnv[key] = env[key]
  }
  return daemonEnv
}

/**
 * Project one immutable client snapshot into the three distinct launch contracts.
 * The shared daemon must never inherit a client's identity. Only the trusted v1
 * hello and the isolated legacy child need that connection's full environment.
 */
export interface StdioLaunchSession {
  readonly daemonEnv: Readonly<NodeJS.ProcessEnv>
  helloFields(): { cwd: string; env: Record<string, string> }
  legacyChildOptions(): { cwd: string; env: NodeJS.ProcessEnv }
}

export function createStdioLaunchSession(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): StdioLaunchSession {
  const snapshot = Object.freeze({ ...env })
  return Object.freeze({
    daemonEnv: Object.freeze(buildDaemonEnv(snapshot)),
    helloFields: () => ({
      cwd,
      env: Object.fromEntries(
        Object.entries(snapshot).filter((e): e is [string, string] => typeof e[1] === 'string'),
      ),
    }),
    legacyChildOptions: () => ({
      cwd,
      env: { ...snapshot, OC_MCP_MEMORY_DAEMON: '0' },
    }),
  })
}

export function createMcpSessionContext(
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): McpSessionContext {
  const frozen: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...env })
  return Object.freeze({
    env: frozen,
    cwd,
    agentId: frozen.OPENCLAUDE_AGENT_ID ?? 'main',
    sessionKey: frozen.OPENCLAUDE_SESSION_KEY || '',
    delegationDepth: Math.max(
      0,
      Number.parseInt(frozen.OPENCLAUDE_DELEGATION_DEPTH || '0', 10) || 0,
    ),
    engineId: (frozen.OPENCLAUDE_ENGINE || '').trim().toLowerCase(),
    advisorReadOnly: frozen.OPENCLAUDE_ADVISOR_READ_ONLY === '1',
    skillEvalMode: (frozen.OPENCLAUDE_SKILL_EVAL_MODE ?? '').trim() === '1',
    skillTrainRunId: (frozen.OPENCLAUDE_SKILL_TRAIN_RUN_ID ?? '').trim(),
    gatewayPort: frozen.OPENCLAUDE_GATEWAY_PORT || '18789',
    askUserMcpEscape: frozen.OC_ASK_USER_MCP === '1',
    disabledToolsRaw: frozen.OPENCLAUDE_MCP_MEMORY_DISABLE,
  })
}

/** Remove every per-session identity key (any `OPENCLAUDE_` / `OC_` prefixed var that is not process-global). */
export function scrubSessionEnv(env: NodeJS.ProcessEnv): string[] {
  const keep = new Set(DAEMON_GLOBAL_ENV_KEYS)
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if ((key.startsWith('OPENCLAUDE_') || key.startsWith('OC_')) && !keep.has(key)) {
      // Daemon tunables are not session identity.
      if (key.startsWith('OC_MCP_MEMORY_DAEMON')) continue
      delete env[key]
      removed.push(key)
    }
  }
  return removed
}

/**
 * Bind the process entry only. The legacy child gets a frozen session, whereas
 * daemon startup must scrub the actual ambient environment, never a copy.
 * Socket overrides and idle timeout are not part of a client's fingerprint.
 */
export function bindMemoryStartup(env: NodeJS.ProcessEnv = process.env) {
  return {
    legacyContext: () => createMcpSessionContext(env, process.cwd()),
    socketOverrides: () => ({
      OC_MCP_MEMORY_DAEMON_DIR: env.OC_MCP_MEMORY_DAEMON_DIR,
      OC_MCP_MEMORY_DAEMON_SOCKET: env.OC_MCP_MEMORY_DAEMON_SOCKET,
    }),
    scrubSession: () => scrubSessionEnv(env),
    idleExitMs: () => Number.parseInt(env.OC_MCP_MEMORY_DAEMON_IDLE_MS ?? '', 10),
  }
}
