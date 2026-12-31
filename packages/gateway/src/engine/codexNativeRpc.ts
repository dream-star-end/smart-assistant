/** One bounded, non-conversational app-server per native catalog operation. */
import childProcess from 'node:child_process'
import { CODEX_RELAY_PREFIX } from '@openclaude/protocol'
import { studioConfigKey } from './codexNativeStudio.js'
import { nativeCodexHome } from '../gatewayRuntimeSettings.js'
import { buildCodexTelemetryHardeningArgs } from './codexShared.js'

const methods = [
  'plugin/skill/read',
  'plugin/list', 'plugin/read', 'plugin/install', 'plugin/uninstall', 'plugin/installed',
  'skills/list', 'skills/config/write', 'app/list', 'app/installed', 'mcpServerStatus/list', 'config/value/write',
] as const
type Method = typeof methods[number]
export type CodexNativeRpc = (method: Method, params: Record<string, unknown>) => Promise<unknown>

export const SVG_PLUGIN_ID = 'Plugin_13c5903473e081919917a1070fad1dd1'
export const SVG_MARKET = 'openai-curated-remote'
export const SAFE_SVG_SKILL = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/

// The image mounts this per-user volume and pins the same loopback address in
// /etc/codex/managed_config.toml. Never fall back to a host's HOME / OAuth.
const home = '/home/agent/.codex'
const workspace = '/home/agent/.openclaude/workspace'
const relay = `http://127.0.0.1:18789${CODEX_RELAY_PREFIX}/backend-api/codex`
const maxFrame = 4 * 1024 * 1024
const maxBytes = 16 * 1024 * 1024
const maxConcurrent = 4
let active = 0

function launch() {
  // Never load a project's startup config or run a project-local executable.
  // The workspace participates only in metadata discovery via "cwds".
  const args = [
    'app-server', '--stdio', ...buildCodexTelemetryHardeningArgs(relay),
    ...[
      'mcp_servers={}', 'features.hooks=false', 'features.skill_mcp_dependency_install=false',
      'features.shell_tool=false', 'features.unified_exec=false', 'features.browser_use=false',
      'features.computer_use=false', 'sandbox_mode="read-only"', 'approval_policy="never"',
    ].flatMap(setting => ['-c', setting]),
  ]
  return childProcess.spawn('/usr/local/bin/codex', args, {
    cwd: '/', detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      HOME: '/home/agent', CODEX_HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0',
    },
  })
}

type Waiter = { resolve: (result: unknown) => void; reject: (error: Error) => void }

export async function withCodexNativeRpc<T>(
  cwd: string,
  run: (rpc: CodexNativeRpc) => Promise<T>,
  timeoutMs = 20_000,
): Promise<T> {
  if (nativeCodexHome() !== home || cwd !== workspace) throw new Error('CODEX_NATIVE_UNAVAILABLE')
  if (active >= maxConcurrent) throw new Error('CODEX_NATIVE_BUSY')
  let child: ReturnType<typeof launch>
  try { child = launch() } catch { throw new Error('CODEX_NATIVE_UNAVAILABLE') }
  active++
  const pending = new Map<number, Waiter>()
  let serial = 0
  let total = 0
  let buffer = ''
  let stopped = false
  let closed = false
  let reap: NodeJS.Timeout | undefined
  const kill = () => {
    // Group includes both the npm launcher and the native executable.
    if (!closed && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
  function stop(code: string) {
    if (stopped) return
    stopped = true
    clearTimeout(deadline)
    for (const waiter of pending.values()) waiter.reject(new Error(code))
    pending.clear()
    child.stdin.end()
    if (!closed) {
      if (code === 'CODEX_NATIVE_TIMEOUT' || code === 'CODEX_NATIVE_LIMIT') kill()
      else reap = setTimeout(kill, 750).unref()
    }
  }
  // Optional readers may shorten the deadline, never extend it. Expiry also
  // reaps the subprocess rather than leaving an outstanding catalog request.
  const deadline = setTimeout(() => stop('CODEX_NATIVE_TIMEOUT'), Math.min(timeoutMs, 20_000))
  child.once('close', () => {
    closed = true
    active--
    clearTimeout(reap)
    stop('CODEX_NATIVE_CLOSED')
  })
  child.on('error', () => stop('CODEX_NATIVE_UNAVAILABLE'))
  child.stdin.on('error', () => stop('CODEX_NATIVE_CLOSED'))
  child.stdout.on('error', () => stop('CODEX_NATIVE_CLOSED'))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (stopped) return
    total += Buffer.byteLength(chunk)
    if (total > maxBytes) return stop('CODEX_NATIVE_LIMIT')
    buffer += chunk
    for (;;) {
      const next = buffer.indexOf('\n')
      if (next < 0) {
        if (buffer.length > maxFrame) stop('CODEX_NATIVE_LIMIT')
        return
      }
      if (next > maxFrame) return stop('CODEX_NATIVE_LIMIT')
      const line = buffer.slice(0, next)
      buffer = buffer.slice(next + 1)
      let msg: Record<string, unknown>
      try { msg = JSON.parse(line) } catch { return stop('CODEX_NATIVE_PROTOCOL') }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return stop('CODEX_NATIVE_PROTOCOL')
      if ('method' in msg) {
        // Never confuse a server request with a response of the same numeric ID.
        if ('id' in msg) return stop('CODEX_NATIVE_APPROVAL_REQUIRED')
        continue
      }
      if (typeof msg.id !== 'number') return stop('CODEX_NATIVE_PROTOCOL')
      const waiter = pending.get(msg.id)
      if (!waiter || ('result' in msg) === ('error' in msg)) return stop('CODEX_NATIVE_PROTOCOL')
      pending.delete(msg.id)
      // Upstream errors can include relay URLs, account details and local paths.
      if ('error' in msg) waiter.reject(new Error('CODEX_NATIVE_RPC_ERROR'))
      else waiter.resolve(msg.result)
    }
  })

  const request = (method: Method | 'initialize', params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (stopped) return reject(new Error('CODEX_NATIVE_CLOSED'))
      if (pending.size >= 16 || serial >= 256) return reject(new Error('CODEX_NATIVE_LIMIT'))
      const id = ++serial
      const line = JSON.stringify({ id, method, params })
      if (line.length > 16_384) return reject(new Error('CODEX_NATIVE_LIMIT'))
      pending.set(id, { resolve, reject })
      child.stdin.write(line + '\n')
    })
  try {
    const init = await request('initialize', { clientInfo: { name: 'clarvy-native-catalog', version: '1.0.0' } })
    if (stopped || !init || typeof init !== 'object' || !('codexHome' in init) || init.codexHome !== home) {
      throw new Error('CODEX_NATIVE_UNAVAILABLE')
    }
    child.stdin.write('{"method":"initialized","params":{}}\n')
    return await run(async (method, params) => {
      if (!methods.includes(method) || 'threadId' in params) throw new Error('CODEX_NATIVE_METHOD_DENIED')
      if (method === 'config/value/write') {
        const { keyPath, value } = params
        if (typeof keyPath !== 'string' || (!studioConfigKey(keyPath) && !/^plugins\."[a-z0-9][a-z0-9_-]{0,99}@openai-curated"\.enabled$/.test(keyPath))
          || typeof value !== 'boolean' || Object.keys(params).length !== 2) throw new Error('CODEX_NATIVE_METHOD_DENIED')
        return request(method, { keyPath, value, mergeStrategy: 'replace' })
      }
      if (method === 'plugin/skill/read') {
        if (Object.keys(params).length !== 3 || params.remoteMarketplaceName !== SVG_MARKET ||
            params.remotePluginId !== SVG_PLUGIN_ID || typeof params.skillName !== 'string' ||
            !SAFE_SVG_SKILL.test(params.skillName)) throw new Error('CODEX_NATIVE_METHOD_DENIED')
      }
      if (method === 'plugin/list' || method === 'plugin/installed' || method === 'skills/list') {
        return request(method, { ...params, cwds: [cwd] })
      }
      if (method === 'mcpServerStatus/list') {
        return request(method, { serverName: 'codex_apps', detail: 'toolsAndAuthOnly' })
      }
      return request(method, params)
    })
  } finally {
    stop('CODEX_NATIVE_CLOSED')
  }
}
