import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { isCodexManagedProbeModel } from '@openclaude/protocol'
import { asRecord } from './codexAppServerProtocol.js'
import type { CodexRpcTransportHost } from './codexRpcTransport.js'

/** No inherited provider environment, auth directory or journal override.
 * The launcher uses env -i; a new variable must be reviewed before use. */
export function isolatedWorkerHome(env: NodeJS.ProcessEnv, cwd: string | undefined) {
  const allowed = new Set(['HOME', 'OPENCLAUDE_HOME', 'CODEX_HOME', 'PATH', 'OC_SELFHOST_ENGINE_LOCAL_TURNS'])
  return Object.keys(env).every(k => allowed.has(k)) &&
    env.PATH === '/usr/local/bin:/usr/bin:/bin' && env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1' &&
    env.HOME === '/tmp' && env.OPENCLAUDE_HOME === '/tmp/probe' &&
    /^\/tmp\/oc-real-[\w-]+$/.test(env.CODEX_HOME ?? '') && env.CODEX_HOME === cwd
}

/** NOT a deployment switch. The qualification worker has no external network,
 * credentials, user volume or long-lived app-server. In particular this must
 * not become usable by setting an env var in an ordinary gateway. */
export function isolatedUltraRoute(r: CodexRpcTransportHost): string | undefined {
  try {
    const route = r.codexRouteConfig
    if (process.platform !== 'linux' || process.pid !== 1 || process.getuid?.() !== 1000 ||
        !isolatedWorkerHome(process.env, r.opts.cwd) || route?.modelProvider !== 'probe' ||
        Object.keys(route).some(k => k !== 'baseUrl' && k !== 'modelProvider') ||
        typeof route.baseUrl !== 'string') return
    const url = new URL(route.baseUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/v1') ||
        url.href !== route.baseUrl || Object.keys(networkInterfaces()).some(name => name !== 'lo')) return
    const status = readFileSync('/proc/self/status', 'utf8')
    if (!/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status)) return
    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line => line.split(' '))
    for (const path of ['/', '/opt/openclaude', '/etc/codex/requirements.toml', '/tmp']) {
      const rows = mounts.filter(row => row[4] === path)
      if (rows.length !== 1) return
      const row = rows[0]
      if (path === '/tmp' ? row[row.indexOf('-') + 1] !== 'tmpfs' : !row[5].split(',').includes('ro')) return
    }
    return r.codexRouteSignature()
  } catch { return }
}

/** A UI handle, not a bearer credential. Only the originating in-process
 * closure can redeem it; authorization is checked separately at each step. */
export function isolatedOffer(session: string, model: string, mode: 'team' | 'swarm') {
  const deadline = performance.now() + 30_000
  const offer = Object.freeze({ id: randomUUID(), session, model, mode, expiresAt: Date.now() + 30_000 })
  let spent = false
  return {
    offer,
    take(selection: unknown) {
      if (spent) return false
      spent = true
      const p = asRecord(selection)
      return p.kind === 'once' && p.id === offer.id && Object.keys(p).length === 2 &&
        Date.now() < offer.expiresAt && performance.now() < deadline
    },
  }
}

/** Trust only the actual app-server catalogue, not a picker, model prefix or a sibling variant. */
export function ultraInCatalogue(list: unknown, model: string): boolean {
  const data = asRecord(list).data
  if (!isCodexManagedProbeModel(model) || !Array.isArray(data)) return false
  const matches = data.filter(m => m?.model === model || m?.id === model)
  const m = matches[0]
  return matches.length === 1 && m.model === model && m.id === model && m.hidden === false &&
    m.multiAgentVersion === 'v2' && Array.isArray(m.supportedReasoningEfforts) &&
    m.supportedReasoningEfforts.some((v: unknown) => asRecord(v).reasoningEffort === 'ultra')
}

// 0.177.3 builds its own collaboration-mode message. Putting routing text
// into collaborationMode.settings alone does not reach the Responses body.
// Set it once on the disposable thread, never in a global instructions file.
export function ultraThreadParams(p: Record<string, unknown>) {
  if (p.developerInstructions != null && typeof p.developerInstructions !== 'string') {
    throw new Error('CODEX_MANAGED_ULTRA_MISMATCH')
  }
  return { ...p, ephemeral: true, developerInstructions: [
    p.developerInstructions,
    'Only split independent work when useful. For an anonymous same-model task use collaboration.spawn_agent',
    'with task_name, message and fork_turns="none" only. At most two direct tasks; no nested delegation.',
    'Named experts, other engines or other exact model IDs require the platform delegate_task route when authorized.',
    'If a required route is unavailable, say so. Never repeat a task via another route after denial, acceptance,',
    'cancellation or an uncertain result.',
  ].filter(Boolean).join(' ') }
}

/** Apply only to one verified turn/start. Never mutate persistent settings,
 * the runner's default, service tier, tool permissions or sandbox. */
export function ultraTurnParams(p: Record<string, unknown>) {
  const mode = asRecord(p.collaborationMode)
  const settings = asRecord(mode.settings)
  if (mode.mode !== 'default' || p.serviceTierForTurn !== 'default' ||
      typeof p.model !== 'string' || !isCodexManagedProbeModel(p.model) || settings.model !== p.model ||
      settings.reasoning_effort !== 'max' || (p.effort !== undefined && p.effort !== 'max') ||
      typeof settings.developer_instructions !== 'string') throw new Error('CODEX_MANAGED_ULTRA_MISMATCH')
  return { ...p, effort: 'ultra', collaborationMode: { ...mode, settings: { ...settings, reasoning_effort: 'ultra' } } }
}
