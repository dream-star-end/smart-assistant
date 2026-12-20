import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FORBIDDEN_GATEWAY_ENV, LOCAL_BRIDGE_HEADER_CANON, createLahToken, stripForbiddenGatewayEnv } from './tokens.mjs'
import { DESKTOP_EXEC_ENV_ENGINES, buildDesktopExecGatewayEnv } from './desktopGatewayProfile.mjs'

export const GATEWAY_PORT = 18789
export const FILE_PROXY_CAP = 'file-proxy-v1'
export const DESKTOP_ENGINES = DESKTOP_EXEC_ENV_ENGINES
export const BUNDLED_GATEWAY_REL_PATH = path.join('dist', 'desktop-gateway', 'index.mjs')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DESKTOP_ROOT = path.resolve(HERE, '../..')

export function resolveBundledGatewayEntry({
  baseDir = DEFAULT_DESKTOP_ROOT,
  env = process.env,
  resourcesPath = process.resourcesPath,
  existsSync = fs.existsSync,
} = {}) {
  const searched = []
  const explicit = typeof env?.OPENCLAUDE_GATEWAY_ENTRY === 'string' ? env.OPENCLAUDE_GATEWAY_ENTRY.trim() : ''
  if (explicit) {
    searched.push(explicit)
    if (existsSync(explicit)) {
      return { entryPath: explicit, source: 'env', searched }
    }
  }
  const candidates = []
  if (typeof baseDir === 'string' && baseDir) {
    if (/(?:^|[\\/])app\.asar(?:[\\/]|$)/.test(baseDir) && !baseDir.includes('app.asar.unpacked')) {
      candidates.push(path.join(baseDir.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), BUNDLED_GATEWAY_REL_PATH))
    }
    candidates.push(path.join(baseDir, BUNDLED_GATEWAY_REL_PATH))
  }
  if (typeof resourcesPath === 'string' && resourcesPath) {
    candidates.push(path.join(resourcesPath, 'app.asar.unpacked', BUNDLED_GATEWAY_REL_PATH))
    candidates.push(path.join(resourcesPath, BUNDLED_GATEWAY_REL_PATH))
  }
  const seen = new Set(searched)
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    searched.push(candidate)
    if (existsSync(candidate)) {
      return { entryPath: candidate, source: 'bundled', searched }
    }
  }
  return { entryPath: null, source: null, searched }
}

function killProcessTree(pid, signal = 'SIGTERM') {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
      killer.unref?.()
    } catch { /* */ }
    return
  }
  try { process.kill(-pid, signal) } catch { /* */ }
  try { process.kill(pid, signal) } catch { /* */ }
}

function isLahCcbToken(value) {
  return typeof value === 'string' && /^oc-lah\.[0-9a-f]{64}$/i.test(value)
}

export function buildCcbGatewayEnv({
  lahToken,
  egressProxyPort = 18791,
  claudeCodePath,
  claudeCodeEntry,
  claudeCodeRuntime,
}) {
  const env = {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${egressProxyPort}`,
    ANTHROPIC_AUTH_TOKEN: isLahCcbToken(lahToken) ? lahToken : createLahToken(),
    OPENCLAUDE_ENGINES: DESKTOP_ENGINES,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: '2',
  }
  if (claudeCodePath) env.OPENCLAUDE_CLAUDE_CODE_PATH = claudeCodePath
  if (claudeCodeEntry) env.OPENCLAUDE_CLAUDE_CODE_ENTRY = claudeCodeEntry
  if (claudeCodeRuntime) env.OPENCLAUDE_CLAUDE_CODE_RUNTIME = claudeCodeRuntime
  return env
}

export function buildGatewayEnv({
  baseEnv = process.env,
  localBridgeToken,
  lahGwToken,
  lahToken,
  masterProxyPort,
  egressProxyPort = 18791,
  gatewayBind = '127.0.0.1',
  gatewayPort = GATEWAY_PORT,
  claudeCodePath,
  claudeCodeEntry,
  claudeCodeRuntime,
  authorityKeyring,
  containerId,
  userId,
  extraEnv = {},
}) {
  const resolvedMasterPort = Number(masterProxyPort) || 18792
  const env = stripForbiddenGatewayEnv({
    ...baseEnv,
    ...extraEnv,
    OPENCLAUDE_LOCAL_BRIDGE_TOKEN: localBridgeToken,
    OPENCLAUDE_GATEWAY_BIND: gatewayBind,
    OPENCLAUDE_GATEWAY_PORT: String(gatewayPort),
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${resolvedMasterPort}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: lahGwToken,
    ...buildCcbGatewayEnv({
      lahToken,
      egressProxyPort,
      claudeCodePath,
      claudeCodeEntry,
      claudeCodeRuntime,
    }),
    ...buildDesktopExecGatewayEnv({
      masterProxyPort: resolvedMasterPort,
      localBridgeToken,
      engines: DESKTOP_ENGINES,
    }),
  })
  for (const key of FORBIDDEN_GATEWAY_ENV) delete env[key]
  // These values are supplied by Host from the authenticated desktop control
  // plane.  They are deliberately applied *after* stripForbiddenGatewayEnv so
  // user-controlled base/extra env cannot impersonate a container identity.
  const cid = Number(containerId)
  const uid = Number(userId)
  if (Number.isSafeInteger(cid) && cid > 0 && Number.isSafeInteger(uid) && uid > 0 &&
      typeof authorityKeyring === 'string' && authorityKeyring.trim()) {
    env.OC_CONTAINER_ID = String(cid)
    env.OC_USER_ID = String(uid)
    env.OC_MODEL_AUTHORITY = '1'
    env.OC_MODEL_AUTHORITY_KEYRING = authorityKeyring.trim()
  }
  Reflect.deleteProperty(env, 'ANTHROPIC_API_KEY')
  return env
}

export function assertGatewayEnvSafe(env, { allowTrustedAuthority = false } = {}) {
  for (const key of FORBIDDEN_GATEWAY_ENV) {
    if (allowTrustedAuthority && (key === 'OC_CONTAINER_ID' || key === 'OC_USER_ID' ||
        key === 'OC_MODEL_AUTHORITY' || key === 'OC_MODEL_AUTHORITY_KEYRING')) continue
    if (Object.prototype.hasOwnProperty.call(env, key) && env[key] != null && env[key] !== '') {
      throw new Error(`gateway env must not contain ${key}`)
    }
  }
  if (allowTrustedAuthority && Object.prototype.hasOwnProperty.call(env, 'OC_MODEL_AUTHORITY')) {
    if (env.OC_MODEL_AUTHORITY !== '1' || !/^[1-9][0-9]*$/.test(String(env.OC_CONTAINER_ID || '')) ||
        !/^[1-9][0-9]*$/.test(String(env.OC_USER_ID || '')) ||
        typeof env.OC_MODEL_AUTHORITY_KEYRING !== 'string' || !env.OC_MODEL_AUTHORITY_KEYRING.trim()) {
      throw new Error('trusted model authority env is incomplete')
    }
  }
  if (typeof env.OPENCLAUDE_V3_CONTAINER_TOKEN === 'string' && env.OPENCLAUDE_V3_CONTAINER_TOKEN.startsWith('oc-v3.')) {
    throw new Error('gateway env must not contain oc-v3')
  }
  if (Object.prototype.hasOwnProperty.call(env, 'ANTHROPIC_API_KEY') && env.ANTHROPIC_API_KEY) {
    throw new Error('gateway env must not contain ANTHROPIC_API_KEY')
  }
  if (env.ANTHROPIC_AUTH_TOKEN && !isLahCcbToken(env.ANTHROPIC_AUTH_TOKEN)) {
    throw new Error('ANTHROPIC_AUTH_TOKEN must use oc-lah. prefix')
  }
  if (typeof env.ANTHROPIC_BASE_URL === 'string' && /oc-v3\./.test(env.ANTHROPIC_BASE_URL)) {
    throw new Error('gateway env must not contain oc-v3')
  }
  if (typeof env.OPENCLAUDE_REMOTE_RELAY_URL === 'string' && env.OPENCLAUDE_REMOTE_RELAY_URL.length > 0) {
    if (/oc-v3\./.test(env.OPENCLAUDE_REMOTE_RELAY_URL)) {
      throw new Error('gateway env must not contain oc-v3')
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+\/internal\/v3\/remote-relay$/.test(env.OPENCLAUDE_REMOTE_RELAY_URL)) {
      throw new Error('OPENCLAUDE_REMOTE_RELAY_URL must target loopback masterProxy')
    }
  }
}

function getJson(url, headers = {}, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, raw, headers: res.headers })
      })
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      reject(new Error('healthz timeout'))
    })
    req.on('error', reject)
  })
}

export function healthzHasFileProxy(raw) {
  if (typeof raw !== 'string') return false
  if (raw.includes(FILE_PROXY_CAP)) return true
  try {
    const json = JSON.parse(raw)
    const caps = json.capabilities || json.caps || json.features
    if (Array.isArray(caps)) return caps.includes(FILE_PROXY_CAP)
  } catch { /* */ }
  return false
}

export function createGatewayProcess({
  command,
  args = [],
  execPath,
  gatewayEntry,
  broker,
  gatewayBroker,
  resolveEntry = resolveBundledGatewayEntry,
  baseEnv = process.env,
  versions = process.versions,
  localBridgeToken,
  lahGwToken,
  lahToken,
  masterProxyPort,
  egressProxyPort = 18791,
  gatewayPort = GATEWAY_PORT,
  claudeCodePath,
  claudeCodeEntry,
  claudeCodeRuntime,
  authorityKeyring,
  containerId,
  userId,
  extraEnv = {},
  cwd,
  healthzPath = '/healthz',
  healthzTimeoutMs = 8_000,
  restartBackoffMs = 400,
  maxBackoffMs = 8_000,
  onDegraded,
  onExit,
  onSpawn,
  onGatewayState,
}) {
  const effectiveBroker = broker || gatewayBroker || null
  let child = null
  let brokerHandle = null
  let brokerExited = false
  let brokerExitWaiters = []
  let stopped = true
  let degraded = false
  let degradedReason = null
  let restartTimer = null
  let backoff = restartBackoffMs
  let lastEnv = null
  let currentCwd = cwd
  let currentExtraEnv = { ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) }
  const spawnLog = []

  function resolveEntryPath() {
    if (typeof gatewayEntry === 'string' && gatewayEntry.trim()) {
      return gatewayEntry.trim()
    }
    const resolved = resolveEntry({ env: baseEnv })
    if (resolved?.entryPath) return resolved.entryPath
    const searched = Array.isArray(resolved?.searched) ? resolved.searched.join(', ') : BUNDLED_GATEWAY_REL_PATH
    const err = new Error(`Bundled desktop gateway entry not found (${BUNDLED_GATEWAY_REL_PATH}); searched: ${searched}`)
    err.code = 'GATEWAY_ENTRY_MISSING'
    throw err
  }

  function scheduleRestart() {
    if (stopped || restartTimer) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (stopped) return
      backoff = Math.min(maxBackoffMs, backoff * 2)
      void Promise.resolve()
        .then(() => spawnChild())
        .then(() => waitHealthy())
        .catch((err) => {
          onGatewayState?.({ running: false, port: gatewayPort, error: err?.message || String(err) })
        })
    }, backoff)
    restartTimer.unref?.()
  }

  async function waitHealthy() {
    const deadline = Date.now() + healthzTimeoutMs
    let lastErr = null
    while (Date.now() < deadline) {
      if (stopped) throw new Error('gateway stopped')
      try {
        const result = await getJson(`http://127.0.0.1:${gatewayPort}${healthzPath}`, {
          [LOCAL_BRIDGE_HEADER_CANON]: localBridgeToken,
        })
        if (result.status === 200) {
          if (healthzHasFileProxy(result.raw)) {
            degraded = true
            degradedReason = 'file-proxy-v1'
            onDegraded?.({ reason: 'file-proxy-v1', body: result.raw.slice(0, 200) })
          } else {
            degraded = false
            degradedReason = null
          }
          onGatewayState?.({ running: true, port: gatewayPort, degraded })
          return result
        }
        lastErr = new Error(`healthz HTTP ${result.status}`)
      } catch (err) {
        lastErr = err
      }
      await new Promise((r) => setTimeout(r, 80))
    }
    const err = lastErr || new Error('gateway healthz failed')
    onGatewayState?.({ running: false, port: gatewayPort, error: err.message })
    throw err
  }

  async function spawnChild() {
    const env = buildGatewayEnv({
      baseEnv,
      localBridgeToken,
      lahGwToken,
      lahToken,
      masterProxyPort,
      egressProxyPort,
      gatewayPort,
      claudeCodePath,
      claudeCodeEntry,
      claudeCodeRuntime,
      authorityKeyring,
      containerId,
      userId,
      extraEnv: currentExtraEnv,
    })
    assertGatewayEnvSafe(env, { allowTrustedAuthority: true })
    lastEnv = env

    if (!command && effectiveBroker && typeof effectiveBroker.spawn === 'function') {
      const entryPath = resolveEntryPath()
      brokerExited = false
      brokerExitWaiters = []
      const handle = await effectiveBroker.spawn({
        entryPath,
        env,
        cwd: currentCwd || undefined,
      })
      brokerHandle = handle
      const pid = handle?.pid ?? null
      spawnLog.push({ pid, at: Date.now(), mode: 'broker', entryPath, envKeys: Object.keys(env).sort() })
      onSpawn?.({ pid, env, mode: 'broker', entryPath })
      handle?.onExit?.((info = {}) => {
        const code = info.code ?? null
        const signal = info.signal ?? null
        if (brokerHandle === handle) {
          brokerExited = true
          brokerHandle = null
        }
        const waiters = brokerExitWaiters
        brokerExitWaiters = []
        for (const resolve of waiters) resolve()
        onExit?.({ code, signal, pid })
        onGatewayState?.({
          running: false,
          port: gatewayPort,
          ...(code && code !== 0 ? { error: `gateway exited (${code})` } : {}),
        })
        scheduleRestart()
      })
      return handle
    }

    let cmd = command || execPath
    let childArgs = args
    if (!cmd) {
      const entryPath = resolveEntryPath()
      if (versions && typeof versions.electron === 'string' && versions.electron) {
        const err = new Error('Gateway requires broker in Electron packaged mode (runAsNode fuse is off)')
        err.code = 'GATEWAY_BROKER_REQUIRED'
        throw err
      }
      cmd = process.execPath
      childArgs = [entryPath, ...args]
    }

    const spawned = spawn(cmd, childArgs, {
      env,
      cwd: currentCwd || undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    child = spawned
    spawnLog.push({ pid: spawned.pid, at: Date.now(), mode: 'spawn', envKeys: Object.keys(env).sort() })
    onSpawn?.({ pid: spawned.pid, env, mode: 'spawn' })
    spawned.on('exit', (code, signal) => {
      onExit?.({ code, signal, pid: spawned.pid })
      if (child === spawned) child = null
      onGatewayState?.({
        running: false,
        port: gatewayPort,
        ...(code && code !== 0 ? { error: `gateway exited (${code})` } : {}),
      })
      scheduleRestart()
    })
    spawned.stderr?.on('data', () => {})
    spawned.stdout?.on('data', () => {})
    return spawned
  }

  async function stop() {
    stopped = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (brokerHandle) {
      const currentHandle = brokerHandle
      const exited = brokerExited
        ? Promise.resolve()
        : new Promise((resolve) => {
            brokerExitWaiters.push(resolve)
          })
      try { await currentHandle.kill?.() } catch { /* */ }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 600))])
      brokerHandle = null
      brokerExited = true
      brokerExitWaiters = []
    }
    const current = child
    const pid = current?.pid
    if (pid) {
      const exited = new Promise((resolve) => {
        if (!current.exitCode && current.exitCode !== 0 && current.killed !== true) {
          current.once('exit', () => resolve())
        } else resolve()
      })
      if (process.platform === 'win32') {
        killProcessTree(pid)
        try { current.kill() } catch { /* */ }
      } else {
        try { process.kill(-pid, 'SIGTERM') } catch { /* */ }
        try { current.kill('SIGTERM') } catch { /* */ }
      }
      const timer = new Promise((r) => setTimeout(r, 400))
      await Promise.race([exited, timer])
      if (current.exitCode == null && !current.killed) {
        if (process.platform === 'win32') killProcessTree(pid)
        else {
          try { process.kill(-pid, 'SIGKILL') } catch { /* */ }
          try { current.kill('SIGKILL') } catch { /* */ }
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 200))])
      }
    }
    child = null
    onGatewayState?.({ running: false, port: gatewayPort })
  }

  async function start() {
    stopped = false
    backoff = restartBackoffMs
    try {
      await spawnChild()
      await waitHealthy()
    } catch (err) {
      onGatewayState?.({ running: false, port: gatewayPort, error: err?.message || String(err) })
      throw err
    }
  }

  function updateSpawnOptions({ cwd: nextCwd, extraEnv: nextExtraEnv } = {}) {
    if (nextCwd !== undefined) currentCwd = nextCwd
    if (nextExtraEnv && typeof nextExtraEnv === 'object') {
      currentExtraEnv = { ...nextExtraEnv }
    }
  }

  async function restart() {
    await stop()
    await start()
  }

  return {
    get pid() {
      return brokerHandle?.pid ?? child?.pid ?? null
    },
    get degraded() {
      return degraded
    },
    get degradedReason() {
      return degradedReason
    },
    get lastEnv() {
      return lastEnv
    },
    get spawnLog() {
      return spawnLog.slice()
    },
    start,
    stop,
    restart,
    updateSpawnOptions,
    waitHealthy,
    killProcessTree,
  }
}

export { killProcessTree }
