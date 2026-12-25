// OCV5-1591. Personal dogfood operator only. No network listener, credential
// handling, model turn, dynamic tool selector, or client-provided download URL.
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const LIVE = '/opt/openclaude/openclaude-v5-selfhost-live'
const PLUGIN = 'audiogen@openai-curated-remote'
const SERVER = 'codex_apps'
const GENERATE = 'sound.generate_audio'
const MAX_BYTES = 3 * 1024 * 1024
class SoundFailure extends Error {}
function requireState(ok, code) {
  if (!ok) throw new SoundFailure(code)
}

export function checkOperator(identity, machine) {
  requireState(machine === 'v3-dev-sg' && identity.flavor === 'selfhost' &&
    identity.deployEnv === 'dogfood' && identity.expectedHosts?.includes(machine), 'OWNER_ONLY')
}

export function parseRequest(data) {
  if (data?.op === 'status') return { op: 'status' }
  const { description, seconds } = data ?? {}
  requireState(data?.op === 'sfx' && typeof description === 'string' &&
    description.trim() && description.length <= 600 && Number.isInteger(seconds) &&
    seconds >= 1 && seconds <= 10, 'BAD_REQUEST')
  return { op: 'sfx', description: description.trim(), seconds }
}

// A short lived stdio client. Never expose raw RPC errors, logs or resource links.
// A permission request requires human action: abort rather than answering it.
function client() {
  const child = spawn('/usr/bin/codex', ['app-server', '--listen', 'stdio://'], {
    cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
  })
  let serial = 0
  let active
  let closed = false
  function close(code = 'CLIENT_CLOSED') {
    if (closed) return
    closed = true
    active?.fail(code)
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 1500)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
  child.on('error', () => close('CLIENT_UNAVAILABLE'))
  child.on('close', () => close())
  child.stdin.on('error', () => close())
  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + '\n')
  }
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method) {
      if (msg.id != null) close('INTERACTION_REQUIRED')
      return
    }
    if (!active || msg.id !== active.id) return
    if (msg.error || !msg.result) active.fail('CLIENT_RPC_ERROR')
    else active.done(msg.result)
  })
  async function rpc(method, params) {
    requireState(!closed && !active, 'CLIENT_CLOSED')
    const id = ++serial
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => close('CLIENT_TIMEOUT'),
        method === 'mcpServer/tool/call' ? 150000 : 35000)
      active = {
        id,
        fail(code) { clearTimeout(timer); active = null; reject(new SoundFailure(code)) },
        done(data) { clearTimeout(timer); active = null; resolve(data) },
      }
      send({ id, method, params })
    })
  }
  return { rpc, close, initialized: () => send({ method: 'initialized', params: {} }) }
}

export async function discover(rpc) {
  const installed = await rpc('plugin/installed', {})
  const plugin = installed.marketplaces?.find(m => m.name === 'openai-curated-remote')
    ?.plugins.find(p => p.id === PLUGIN)
  requireState(plugin?.installed && plugin.enabled && plugin.availability === 'AVAILABLE' &&
    plugin.interface?.developerName === 'OpenAI' && plugin.interface.displayName === 'Sound',
    'SOUND_UNAVAILABLE')
  const start = await rpc('thread/start', {
    ephemeral: true, cwd: '/', sandbox: 'read-only', approvalPolicy: 'on-request',
  })
  const threadId = start.thread?.id
  requireState(threadId, 'NO_THREAD')
  const apps = await rpc('app/installed', { threadId })
  const app = apps.apps?.find(a => a.runtimeName?.toLowerCase() === 'sound')
  requireState(app?.enabled && app.callable && app.id, 'SOUND_DISABLED')
  const registry = await rpc('mcpServerStatus/list', {
    threadId, serverName: SERVER, detail: 'toolsAndAuthOnly',
  })
  const server = registry.data?.find(s => s.name === SERVER)
  const tool = server?.tools?.[GENERATE]
  requireState(!server?.toolsError && tool?._meta?.connector_id === app.id &&
    tool.inputSchema?.properties?.caption && tool.inputSchema.properties.seconds,
    'TOOL_UNAVAILABLE')
  // The global CLI skill cache may still be cold. Read the installed plugin
  // by its canonical remote ID, not by its short name (different state).
  requireState(plugin.remotePluginId, 'SOUND_UNAVAILABLE')
  const { plugin: detail } = await rpc('plugin/read', {
    remoteMarketplaceName: 'openai-curated-remote', pluginName: plugin.remotePluginId,
  })
  requireState(detail?.summary?.remotePluginId === plugin.remotePluginId &&
    detail.summary.enabled && detail.apps?.some(a => a.id === app.id) &&
    detail.skills?.some(s => s.enabled && s.name === 'generate-audio'), 'SKILL_UNAVAILABLE')
  return { threadId, version: plugin.version }
}

export function pair(result) {
  requireState(!result?.isError && Array.isArray(result?.content), 'SOUND_REJECTED')
  const refs = result.content.filter(c => c.type === 'resource_link')
  const wav = refs.find(c => typeof c.name === 'string' && c.name.endsWith('.wav'))
  const dat = refs.find(c => wav && c.name === wav.name.slice(0, -4) + '.dat')
  requireState(wav && dat && refs.length === 2, 'INCOMPLETE_RESULT')
  return [wav, dat]
}

export async function download(ref, request = fetch) {
  const raw = ref._meta?.['openai/downloadUrl']
  requireState(typeof raw === 'string' && URL.canParse(raw), 'BAD_RESOURCE')
  const url = new URL(raw)
  requireState(url.protocol === 'https:' && url.hostname.endsWith('.oaiusercontent.com') &&
    !url.username && !url.password && !url.port && Number.isSafeInteger(ref.size) &&
    ref.size > 0 && ref.size <= MAX_BYTES, 'BAD_RESOURCE')
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(25000) })
  requireState(response.ok && response.body, 'DOWNLOAD_FAILED')
  let size = 0
  const chunks = []
  for await (const piece of response.body) {
    size += piece.length
    requireState(size <= ref.size, 'SIZE_MISMATCH')
    chunks.push(piece)
  }
  requireState(size === ref.size, 'SIZE_MISMATCH')
  return Buffer.concat(chunks, size).toString('base64')
}

// Exactly one generation. Fail closed on partial/pending results. Never accept
// a task id, authorization token, voice or file reference from the caller.
export async function run(input, rpc, fetchFile = download) {
  const job = parseRequest(input)
  const { threadId, version } = await discover(rpc)
  const info = { ok: true, plugin: PLUGIN, version, tool: GENERATE }
  if (job.op === 'status') return info
  const result = await rpc('mcpServer/tool/call', {
    threadId, server: SERVER, tool: GENERATE,
    arguments: {
      caption: { description: 'Nonmusical sound effect only; no speech or music. ' + job.description },
      seconds: job.seconds,
    },
  })
  const [wav, dat] = pair(result)
  const [audio, sidecar] = await Promise.all([fetchFile(wav), fetchFile(dat)])
  return { ...info, audio, sidecar }
}

export async function execute(input) {
  const api = client()
  try {
    await api.rpc('initialize', {
      clientInfo: { name: 'clarvy_sound', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    api.initialized()
    return await run(input, api.rpc)
  } finally {
    api.close()
  }
}

async function main() {
  checkOperator(JSON.parse(readFileSync(LIVE + '/flavor.manifest.json', 'utf8')), hostname())
  requireState(realpathSync(LIVE + '/scripts/host/oc-sound.mjs') ===
    fileURLToPath(import.meta.url), 'NOT_LIVE')
  let request = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    request += chunk
    requireState(request.length <= 4096, 'BAD_REQUEST')
  }
  return execute(parseRequest(JSON.parse(request)))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(result => console.log(JSON.stringify(result))).catch(err => {
    console.log(JSON.stringify({ ok: false, code: err instanceof SoundFailure ? err.message : 'SOUND_FAILED' }))
    process.exitCode = 1
  })
}
