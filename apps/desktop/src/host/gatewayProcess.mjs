import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FORBIDDEN_GATEWAY_ENV, randomHex, createLahToken, stripForbiddenGatewayEnv } from './tokens.mjs'
import { DESKTOP_EXEC_ENV_ENGINES, buildDesktopExecGatewayEnv, normalizeDesktopPermissionMode } from './desktopGatewayProfile.mjs'
import { desktopBaseEnvironment, desktopStartupFailure, verifyGatewayHealth } from './desktopExecution.mjs'

export const GATEWAY_PORT = 18789
export const FILE_PROXY_CAP = 'file-proxy-v1'
export const DESKTOP_ENGINES = DESKTOP_EXEC_ENV_ENGINES
export const BUNDLED_GATEWAY_REL_PATH = path.join('dist', 'desktop-gateway', 'index.mjs')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DESKTOP_ROOT = path.resolve(HERE, '../..')
const PACKAGED_ROOT = /(?:^|[\\/])app\.asar(?:\.unpacked)?(?:[\\/]|$)/i

export function resolveBundledGatewayEntry({
  baseDir = DEFAULT_DESKTOP_ROOT,
  env = process.env,
  resourcesPath = process.resourcesPath,
  existsSync = fs.existsSync,
} = {}) {
  const searched = []
  const explicit = typeof env?.OPENCLAUDE_GATEWAY_ENTRY === 'string' ? env.OPENCLAUDE_GATEWAY_ENTRY.trim() : ''
  // A developer override is not a replacement for the gateway in an installer.
  if (explicit && !PACKAGED_ROOT.test(baseDir)) {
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
      killer.once('error', () => { try { process.kill(pid) } catch { /* exited */ } })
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
  permissionMode,
  extraEnv = {},
}) {
  const resolvedMasterPort = Number(masterProxyPort) || 18792
  const env = stripForbiddenGatewayEnv({
    ...desktopBaseEnvironment(baseEnv),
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
  // Only the Host's selected mode is authoritative, never the shell or an
  // extra environment overlay. Windows folds variable names at process spawn.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'OC_DESKTOP_PERMISSION_MODE') delete env[key]
  }
  env.OC_DESKTOP_PERMISSION_MODE = normalizeDesktopPermissionMode(permissionMode)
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

function getJson(url, signal, deadline) {
  return new Promise((resolve, reject) => {
    // An idle timeout alone never fires on a trickling or oversized response.
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now())))
    const req = http.get(url, { agent: false, signal: AbortSignal.any([signal, timeout]) }, (res) => {
      const chunks = []
      let size = 0
      res.on('error', reject)
      res.on('data', c => {
        size += c.length
        if (size > 256 * 1024) return req.destroy(new Error('healthz too large'))
        chunks.push(c)
      })
      res.on('end', () => {
        resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8'), headers: res.headers })
      })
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
  getPermissionMode,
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
  // The bootstrap overlay also exposes OPENCLAUDE_GATEWAY_ENTRY as a command.
  // In an installed app neither representation can bypass the embedded bundle.
  const packaged = PACKAGED_ROOT.test(DEFAULT_DESKTOP_ROOT)
  const launchCommand = packaged ? undefined : command
  // Each process owns its boot proof, cancellation, and exit promise. A late
  // exit (or health response) must never mutate the state of a replacement.
  let active = null
  let draining = Promise.resolve()
  let generation = 0
  let degraded = false
  let degradedReason = null
  let restartTimer = null
  let backoff = restartBackoffMs
  let lastEnv = null
  let currentCwd = cwd
  let currentExtraEnv = { ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) }
  const spawnLog = []

  function resolveEntryPath() {
    if (!packaged && typeof gatewayEntry === 'string' && gatewayEntry.trim()) {
      return gatewayEntry.trim()
    }
    const resolved = resolveEntry({ env: baseEnv })
    if (resolved?.entryPath) return resolved.entryPath
    const searched = Array.isArray(resolved?.searched) ? resolved.searched.join(', ') : BUNDLED_GATEWAY_REL_PATH
    const err = new Error(`Bundled desktop gateway entry not found (${BUNDLED_GATEWAY_REL_PATH}); searched: ${searched}`)
    err.code = 'GATEWAY_ENTRY_MISSING'
    throw err
  }

  function unavailable(error) {
    onGatewayState?.({
      running: false, executionReady: false, port: gatewayPort, degraded,
      ...(error ? { code: error.code || 'GATEWAY_UNAVAILABLE', error: error.message } : {}),
    })
  }

  function scheduleRestart(owner) {
    if (generation !== owner || restartTimer) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (generation !== owner) return
      backoff = Math.min(maxBackoffMs, backoff * 2)
      // Only an unexpected exit *after* readiness may initiate recovery.
      // Failed preflight is terminal: retrying a broken profile won't fix it.
      void launch().catch(() => {})
    }, backoff)
    restartTimer.unref?.()
  }

  function exited(run, code, signal, spawnError) {
    if (run.finished) return
    run.finished = true
    run.resolveExit()
    if (active !== run) return
    const failure = desktopStartupFailure(code)
    const err = failure
      ? Object.assign(new Error(failure.message), { code: failure.code })
      : spawnError || Object.assign(new Error(`本机服务意外退出（${code ?? signal ?? 'unknown'}）`), { code: 'GATEWAY_EXITED' })
    run.abort.abort(err)
    onExit?.({ code, signal, pid: run.handle?.pid })
    if (run.ready && active === run) {
      active = null
      unavailable(err)
      if (!failure) scheduleRestart(run.id)
    }
  }

  async function terminate(run) {
    if (run.finished || !run.handle) return
    if (run.broker) {
      try { Promise.resolve(run.handle.kill()).catch(() => {}) } catch { /* already exited */ }
      await waitForExit(run, 600)
    } else if (run.handle.pid) {
      killProcessTree(run.handle.pid)
      await waitForExit(run, 400)
      // ChildProcess.killed means a signal was sent, not that it exited.
      if (!run.finished) {
        killProcessTree(run.handle.pid, 'SIGKILL')
        await waitForExit(run, 200)
      }
    }
  }

  async function waitForExit(run, ms) {
    let timer
    try {
      await Promise.race([run.exited, new Promise(resolve => { timer = setTimeout(resolve, ms) })])
    } finally {
      clearTimeout(timer)
    }
  }

  async function waitHealthy(run) {
    const signal = run.abort.signal
    const deadline = Date.now() + healthzTimeoutMs
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      let result
      try {
        // Do not send bridge credentials to an unverified listener.
        result = await getJson(`http://127.0.0.1:${gatewayPort}${healthzPath}`, signal, deadline)
      } catch {
        signal.throwIfAborted()
      }
      signal.throwIfAborted()
      if (result?.status === 200) {
        if (healthzHasFileProxy(result.raw)) {
          degraded = true
          degradedReason = FILE_PROXY_CAP
          onDegraded?.({ reason: FILE_PROXY_CAP })
          throw Object.assign(new Error('本机网关错误启用了云端文件代理，请重启客户端。'), { code: 'GATEWAY_FILE_PROXY' })
        }
        const check = verifyGatewayHealth(result.raw, run.bootId)
        if (!check.ok) throw Object.assign(new Error(check.message), { code: check.code })
        run.ready = true
        onGatewayState?.({ running: true, executionReady: true, bootId: run.bootId, port: gatewayPort, degraded: false })
        return result
      }
      const remaining = deadline - Date.now()
      if (remaining > 0) await delay(Math.min(80, remaining), undefined, { signal }).catch(() => signal.throwIfAborted())
    }
    throw Object.assign(new Error('本机网关自检超时，请重试。'), { code: 'GATEWAY_HEALTH_TIMEOUT' })
  }

  async function spawnChild(run) {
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
      permissionMode: getPermissionMode?.(),
      extraEnv: currentExtraEnv,
    })
    // Windows de-duplicates env keys case-insensitively at spawn.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'OC_DESKTOP_BOOT_ID') delete env[key]
    }
    env.OC_DESKTOP_BOOT_ID = run.bootId
    assertGatewayEnvSafe(env, { allowTrustedAuthority: true })
    lastEnv = env

    if (!launchCommand && effectiveBroker && typeof effectiveBroker.spawn === 'function') {
      const entryPath = resolveEntryPath()
      const signal = run.abort.signal
      run.broker = true
      const pending = Promise.resolve(effectiveBroker.spawn({
        entryPath, env, cwd: currentCwd || undefined, signal,
      })).then(async handle => {
        if (signal.aborted) {
          // Custom brokers may ignore cancellation and still return a process.
          await handle.kill()
          return
        }
        run.handle = handle
        handle.onExit(info => exited(run, info?.code ?? null, info?.signal ?? null))
      })
      await Promise.race([pending, run.cancelled])
      signal.throwIfAborted()
      const pid = run.handle.pid ?? null
      spawnLog.push({ pid, at: Date.now(), mode: 'broker', entryPath, envKeys: Object.keys(env).sort() })
      onSpawn?.({ pid, env, mode: 'broker', entryPath })
      return
    }

    let cmd = packaged ? undefined : launchCommand || execPath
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
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    run.handle = spawned
    spawned.once('error', err => exited(run, null, null, err))
    spawned.once('exit', (code, signal) => exited(run, code, signal))
    spawnLog.push({ pid: spawned.pid, at: Date.now(), mode: 'spawn', envKeys: Object.keys(env).sort() })
    onSpawn?.({ pid: spawned.pid, env, mode: 'spawn' })
  }

  async function failRun(run, err) {
    if (active === run) {
      active = null
      run.abort.abort(err)
      draining = terminate(run)
      unavailable(err)
      await draining
    }
    throw err
  }

  function launch() {
    const run = { id: ++generation, abort: new AbortController(), bootId: randomHex(16) }
    run.exited = new Promise(resolve => { run.resolveExit = resolve })
    run.cancelled = new Promise(resolve => run.abort.signal.addEventListener('abort', resolve, { once: true }))
    active = run
    degraded = false
    degradedReason = null
    run.starting = draining.then(async () => {
      run.abort.signal.throwIfAborted()
      const timer = setTimeout(() => {
        const error = Object.assign(new Error('本机服务启动超时，请重试。'), { code: 'GATEWAY_BROKER_TIMEOUT' })
        run.abort.abort(error)
      }, healthzTimeoutMs)
      try {
        await spawnChild(run)
      } finally {
        clearTimeout(timer)
      }
      return waitHealthy(run)
    }).catch(err => failRun(run, err))
    return run.starting
  }

  function stop() {
    generation++
    clearTimeout(restartTimer)
    restartTimer = null
    const run = active
    if (run) {
      active = null
      run.abort.abort(Object.assign(new Error('本机服务已停止'), { code: 'GATEWAY_STOPPED' }))
      if (run.handle) draining = terminate(run)
      unavailable()
    }
    return draining
  }

  function start() {
    if (active) return active.starting
    clearTimeout(restartTimer)
    restartTimer = null
    backoff = restartBackoffMs
    return launch()
  }

  function updateSpawnOptions({ cwd: nextCwd, extraEnv: nextExtraEnv } = {}) {
    if (nextCwd !== undefined) currentCwd = nextCwd
    if (nextExtraEnv && typeof nextExtraEnv === 'object') {
      currentExtraEnv = { ...nextExtraEnv }
    }
  }

  function restart() {
    stop()
    return start()
  }

  return {
    get pid() {
      return active?.handle?.pid ?? null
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
    waitHealthy() {
      const run = active
      if (!run) return Promise.reject(new Error('gateway stopped'))
      return run.ready ? waitHealthy(run).catch(err => failRun(run, err)) : run.starting
    },
    killProcessTree,
  }
}

export { killProcessTree }
