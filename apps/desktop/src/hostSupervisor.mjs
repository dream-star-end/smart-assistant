import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElectronToHost, HostToElectron, HOST_IPC_VERSION, isIpcRecord } from './host/ipc.mjs'
import { normalizeDesktopPermissionMode } from './host/desktopGatewayProfile.mjs'
import { killProcessTree } from './host/gatewayProcess.mjs'
import { spawnHostProcess } from './host/hostTransport.mjs'
import { TunnelState } from './tunnel/tunnelClient.mjs'
import { loadDesktopHostConfig, readDesktopHostConfigFromEnv } from './desktopBootstrap.mjs'

export { loadDesktopHostConfig, readDesktopHostConfigFromEnv }

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_HOST_ENTRY = path.join(HERE, 'host', 'hostMain.mjs')

const MAX_RESTARTS = 5
const RESTART_WINDOW_MS = 10 * 60 * 1000

function normalizeWorkspaceRoots(roots) {
  if (!Array.isArray(roots)) return []
  return roots
    .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
}

function isIgnorableIpcError(err) {
  if (!err || typeof err !== 'object') return false
  const code = err.code
  return code === 'EPIPE' || code === 'ERR_IPC_CHANNEL_CLOSED' || code === 'EBADF' || code === 'ECONNRESET'
}

export function createUtilityProcessGatewayBroker(utilityProcess, attachComputer) {
  if (!utilityProcess || typeof utilityProcess.fork !== 'function') return null
  return {
    spawn({ entryPath, env = {}, cwd } = {}) {
      if (typeof entryPath !== 'string' || !entryPath) {
        const err = new Error('gateway entryPath required')
        err.code = 'GATEWAY_ENTRY_MISSING'
        throw err
      }
      const childEnv = { ...env }
      // Only a bundled Gateway with a live, private parent port may offer
      // Computer. Never inherit this capability from a shell or project.
      for (const name of Object.keys(childEnv)) {
        if (name.toUpperCase() === 'OC_DESKTOP_COMPUTER_USE') Reflect.deleteProperty(childEnv, name)
      }
      const computer = typeof attachComputer === 'function' && childEnv.OPENCLAUDE_DESKTOP_EXEC_ENV === '1'
      if (computer) childEnv.OC_DESKTOP_COMPUTER_USE = '1'
      Reflect.deleteProperty(childEnv, 'ELECTRON_RUN_AS_NODE')
      Reflect.deleteProperty(childEnv, 'OPENCLAUDE_TRUST_BRIDGE_IP')
      Reflect.deleteProperty(childEnv, 'OC_BRIDGE_NONCE')
      const proc = utilityProcess.fork(entryPath, [], {
        env: childEnv,
        cwd: cwd || undefined,
        serviceName: 'clarvy-gateway',
        stdio: 'pipe',
      })
      let detachComputer
      if (computer) {
        try {
          detachComputer = attachComputer(proc)
        } catch (error) {
          proc.kill()
          throw error
        }
      }
      const disconnect = () => {
        const fn = detachComputer
        detachComputer = undefined
        fn?.()
      }
      proc.once('exit', disconnect)
      proc.stdout?.on?.('data', () => {})
      proc.stderr?.on?.('data', () => {})
      return {
        get pid() {
          return proc.pid ?? null
        },
        kill() {
          disconnect()
          try { proc.kill() } catch { /* */ }
        },
        onExit(cb) {
          if (typeof cb !== 'function') return
          proc.once('exit', (code) => {
            cb({ code: typeof code === 'number' ? code : null, signal: null })
          })
        },
      }
    },
  }
}

export function createHostSupervisor({
  execPath = process.execPath,
  hostEntry = DEFAULT_HOST_ENTRY,
  env = process.env,
  identityLoader,
  config,
  workspacesPath,
  workspaceRoots,
  utilityProcess,
  gatewayBroker,
  forkImpl,
  versions = process.versions,
  onState,
  onError,
  onHostError,
  onGatewayState,
  onRuntimeProgress,
  onMessage,
  onFallback,
  onApprovalRequest,
  onApprovalResolved,
  attachComputer,
  now = () => Date.now(),
  restartWindowMs = RESTART_WINDOW_MS,
  maxRestarts = MAX_RESTARTS,
  stopTimeoutMs = 5_000,
} = {}) {
  let child = null
  let transportKind = null
  let stopped = true
  let tunnelState = TunnelState.OFFLINE
  let lastStatus = null
  let lastError = null
  let pendingIdentity = null
  let pendingConfig = config ? { ...config } : null
  let currentWorkspaceRoots = Array.isArray(workspaceRoots)
    ? normalizeWorkspaceRoots(workspaceRoots)
    : Array.isArray(config?.workspaceRoots)
      ? normalizeWorkspaceRoots(config.workspaceRoots)
      : null
  const effectiveWorkspacesPath = typeof workspacesPath === 'string' && workspacesPath
    ? workspacesPath
    : (typeof config?.workspacesPath === 'string' && config.workspacesPath ? config.workspacesPath : undefined)
  const effectiveGatewayBroker = gatewayBroker || createUtilityProcessGatewayBroker(utilityProcess, attachComputer)
  let activeGateway = null
  const restartTimes = []
  let restartTimer = null
  let handshakeComplete = false

  function killActiveGateway(reason) {
    const current = activeGateway
    activeGateway = null
    if (!current) return
    try { current.handle?.kill?.() } catch { /* */ }
    if (reason) {
      onGatewayState?.({ running: false, error: reason === 'stop' ? undefined : reason })
    }
  }

  function buildStartConfig() {
    if (!pendingConfig && !effectiveWorkspacesPath && currentWorkspaceRoots === null) return null
    return {
      ...(pendingConfig || {}),
      ...(effectiveWorkspacesPath ? { workspacesPath: effectiveWorkspacesPath } : {}),
      ...(currentWorkspaceRoots !== null ? { workspaceRoots: currentWorkspaceRoots.slice() } : {}),
      ...(effectiveGatewayBroker ? { useGatewayBroker: true } : {}),
    }
  }

  function send(message) {
    const target = child
    if (!target) return false
    if (target.connected === false || target.exitCode != null || target.signalCode != null || target.killed === true) {
      return false
    }
    try {
      if (typeof target.send === 'function') {
        if (typeof target.connected === 'boolean') {
          target.send(message, (err) => {
            if (err && !isIgnorableIpcError(err)) {
              onError?.({ code: err.code || 'IPC_SEND_ERROR', message: err.message || String(err) })
            }
          })
        } else {
          target.send(message)
        }
        return true
      }
      if (typeof target.postMessage === 'function') {
        target.postMessage(message)
        return true
      }
    } catch (err) {
      if (!isIgnorableIpcError(err)) {
        onError?.({ code: err.code || 'IPC_SEND_ERROR', message: err.message || String(err) })
      }
      return false
    }
    return false
  }

  function handleStartGateway(raw) {
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : ''
    killActiveGateway()
    if (!effectiveGatewayBroker || typeof effectiveGatewayBroker.spawn !== 'function') {
      const message = 'gateway broker unavailable'
      onGatewayState?.({ running: false, error: message })
      send({
        type: ElectronToHost.GATEWAY_EVENT,
        event: 'error',
        requestId,
        message,
      })
      return
    }
    try {
      const handle = effectiveGatewayBroker.spawn({
        entryPath: raw.entryPath,
        env: raw.env && typeof raw.env === 'object' ? raw.env : {},
        cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : undefined,
      })
      const entry = { requestId, handle, bootId: raw.env?.OC_DESKTOP_BOOT_ID, stopping: false }
      activeGateway = entry
      const port = Number(raw.env?.OPENCLAUDE_GATEWAY_PORT) || undefined
      onGatewayState?.({ running: true, executionReady: false, port })
      send({
        type: ElectronToHost.GATEWAY_EVENT,
        event: 'started',
        requestId,
        pid: handle?.pid ?? null,
      })
      if (typeof handle?.onExit === 'function') {
        handle.onExit((info = {}) => {
          if (activeGateway !== entry) return
          activeGateway = null
          const code = typeof info.code === 'number' ? info.code : null
          const signal = typeof info.signal === 'string' ? info.signal : null
          onGatewayState?.({
            running: false,
            port,
            ...(code && code !== 0 ? { error: `gateway exited with code ${code}` } : {}),
          })
          send({
            type: ElectronToHost.GATEWAY_EVENT,
            event: 'exited',
            requestId,
            pid: handle?.pid ?? null,
            code,
            signal,
          })
        })
      }
    } catch (err) {
      const message = err?.message || String(err)
      onGatewayState?.({ running: false, error: message })
      send({
        type: ElectronToHost.GATEWAY_EVENT,
        event: 'error',
        requestId,
        message,
      })
    }
  }

  function handleStopGateway(raw) {
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : ''
    if (activeGateway?.requestId === requestId) {
      if (activeGateway.stopping) return
      activeGateway.stopping = true
      onGatewayState?.({ running: false, executionReady: false })
      // Wait for the actual OS exit notification instead of allowing a new
      // process to race a live listener on the same port.
      try { activeGateway.handle.kill() } catch { /* Host has a bounded drain */ }
      return
    }
    send({
      type: ElectronToHost.GATEWAY_EVENT,
      event: 'exited',
      requestId,
      code: 0,
      signal: null,
    })
  }

  function handleMessage(raw) {
    if (!isIpcRecord(raw)) return
    onMessage?.(raw)
    if (raw.type === HostToElectron.READY) {
      send({ type: ElectronToHost.HELLO, v: HOST_IPC_VERSION })
      return
    }
    if (raw.type === HostToElectron.HELLO_OK) {
      // The initial HELLO and the reply to READY can both be acknowledged.
      // Starting twice races two gateways against the same local ports.
      if (handshakeComplete) return
      if (raw.v !== HOST_IPC_VERSION) {
        onHostError?.({ code: 'DESKTOP_IPC_VERSION', message: '本机组件版本不一致，请更新并重启桌面端。' })
        return
      }
      handshakeComplete = true
      if (pendingIdentity && pendingConfig) {
        send({
          type: ElectronToHost.START,
          identity: pendingIdentity,
          config: buildStartConfig(),
        })
      } else if (currentWorkspaceRoots !== null) {
        send({
          type: ElectronToHost.SET_WORKSPACE,
          roots: currentWorkspaceRoots.slice(),
        })
      }
      return
    }
    if (raw.type === HostToElectron.START_GATEWAY || raw.type === 'START_GATEWAY') {
      handleStartGateway(raw)
      return
    }
    if (raw.type === HostToElectron.STOP_GATEWAY || raw.type === 'STOP_GATEWAY') {
      handleStopGateway(raw)
      return
    }
    if (raw.type === HostToElectron.GATEWAY_STATE) {
      if (raw.executionReady && effectiveGatewayBroker &&
          (!activeGateway || activeGateway.stopping || !activeGateway.bootId || activeGateway.bootId !== raw.bootId)) return
      onGatewayState?.({
        running: raw.running === true,
        executionReady: raw.executionReady === true && raw.running === true && !raw.degraded && !raw.error,
        code: raw.code,
        port: raw.port,
        degraded: raw.degraded,
        error: raw.error,
      })
      return
    }
    if (raw.type === HostToElectron.STATE) {
      tunnelState = raw.state || tunnelState
      onState?.(tunnelState)
      return
    }
    if (raw.type === HostToElectron.STARTED || raw.type === HostToElectron.STATUS) {
      if (raw.type === HostToElectron.STARTED) lastError = null
      lastStatus = raw
      if (raw.tunnelState) {
        tunnelState = raw.tunnelState
        onState?.(tunnelState)
      }
      // STARTED/STATUS describe the Host, not the boot receipt. A positive
      // snapshot can neither promote nor overwrite a verified gateway.
      if (raw.started === false || raw.degraded || raw.lastError) {
        onGatewayState?.({ running: false, executionReady: false, port: raw.ports?.gateway,
          degraded: Boolean(raw.degraded), error: raw.lastError || undefined })
      }
      return
    }
    if (raw.type === HostToElectron.DEGRADED) {
      tunnelState = TunnelState.DEGRADED
      onState?.(tunnelState)
      onGatewayState?.({ running: true, degraded: true, error: raw.reason })
      return
    }
    if (raw.type === HostToElectron.FALLBACK) {
      onFallback?.(raw)
    }
    if (raw.type === HostToElectron.APPROVAL_REQUEST) {
      onApprovalRequest?.(raw)
    }
    if (raw.type === HostToElectron.APPROVAL_RESOLVED) {
      onApprovalResolved?.(raw)
    }
    if (raw.type === HostToElectron.RUNTIME_PROGRESS) {
      onRuntimeProgress?.(raw)
      return
    }
    if (raw.type === HostToElectron.ERROR) {
      const normalizedError = {
        code: typeof raw.code === 'string' && raw.code ? raw.code : 'HOST_ERROR',
        message: typeof raw.message === 'string' && raw.message ? raw.message : '本机服务出现异常，请稍后重试',
        ...(typeof raw.detail === 'string' && raw.detail ? { detail: raw.detail } : {}),
      }
      lastError = normalizedError
      onError?.(raw)
      onHostError?.(normalizedError)
      if (normalizedError.code === 'HOST_RESTART_LIMIT' || normalizedError.code === 'UPDATE_REQUIRED') {
        onFallback?.({ reason: normalizedError.code })
      }
    }
  }

  function spawnHost() {
    const spawned = spawnHostProcess({
      hostEntry,
      execPath,
      env,
      utilityProcess,
      forkImpl,
      versions,
    })
    handshakeComplete = false
    child = spawned.child
    transportKind = spawned.kind
    child.stderr?.on?.('data', () => {})
    child.stdout?.on?.('data', () => {})
    child.on?.('error', (err) => {
      if (isIgnorableIpcError(err) || stopped || child !== spawned.child) return
      const normalizedError = {
        code: err?.code || 'HOST_CHILD_ERROR',
        message: err?.message || String(err),
      }
      lastError = normalizedError
      onError?.(normalizedError)
      onHostError?.(normalizedError)
    })
    child.on('message', raw => {
      if (!stopped && child === spawned.child) handleMessage(raw)
    })
    child.on('exit', (code, signal) => {
      if (child !== spawned.child) return
      child = null
      killActiveGateway('host_exit')
      if (stopped) return
      tunnelState = TunnelState.OFFLINE
      onState?.(tunnelState)
      const t = now()
      restartTimes.push(t)
      while (restartTimes.length && t - restartTimes[0] > restartWindowMs) restartTimes.shift()
      if (restartTimes.length > maxRestarts) {
        tunnelState = TunnelState.OFFLINE
        onState?.(tunnelState)
        const err = {
          code: 'HOST_RESTART_LIMIT',
          message: '本机服务多次异常退出，已暂时切回云端模式',
          detail: 'host crashed too many times',
        }
        lastError = err
        onError?.(err)
        onHostError?.(err)
        onFallback?.({ reason: 'host_unavailable' })
        return
      }
      const delay = Math.min(8_000, 400 * 2 ** Math.max(0, restartTimes.length - 1))
      restartTimer = setTimeout(() => {
        restartTimer = null
        if (!stopped) spawnHost()
      }, delay)
      restartTimer.unref?.()
      void code
      void signal
    })
    sendHello(child)
  }

  function sendHello(target) {
    if (!target || target.connected === false || target.exitCode != null || target.killed === true) return
    try {
      if (typeof target.send === 'function') {
        if (typeof target.connected === 'boolean') {
          target.send({ type: ElectronToHost.HELLO, v: HOST_IPC_VERSION }, () => {})
        } else {
          target.send({ type: ElectronToHost.HELLO, v: HOST_IPC_VERSION })
        }
      } else if (typeof target.postMessage === 'function') {
        target.postMessage({ type: ElectronToHost.HELLO, v: HOST_IPC_VERSION })
      }
    } catch { /* */ }
  }

  async function start() {
    stopped = false
    lastError = null
    if (typeof identityLoader === 'function') {
      try {
        pendingIdentity = await identityLoader()
      } catch {
        pendingIdentity = null
      }
    }
    if (stopped) return // a profile switch may have stopped us during keychain I/O
    if (!pendingConfig) pendingConfig = config ? { ...config } : readDesktopHostConfigFromEnv(env)
    spawnHost()
  }

  async function sendEnrollResult(identity, nextConfig) {
    pendingIdentity = identity
    if (nextConfig) pendingConfig = { ...(pendingConfig || {}), ...nextConfig }
    if (!child) {
      if (!stopped) spawnHost()
      return
    }
    send({
      type: ElectronToHost.ENROLL_RESULT,
      identity,
      config: buildStartConfig(),
    })
  }

  function setWorkspace(roots, { hotOnly = false } = {}) {
    const normalized = normalizeWorkspaceRoots(roots)
    currentWorkspaceRoots = normalized
    pendingConfig = { ...(pendingConfig || {}), workspaceRoots: normalized }
    return send({
      type: ElectronToHost.SET_WORKSPACE,
      roots: normalized,
      ...(hotOnly ? { hotOnly: true } : {}),
    })
  }

  async function stop() {
    stopped = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    killActiveGateway('stop')
    const current = child
    if (!current) {
      tunnelState = TunnelState.OFFLINE
      return
    }
    // Electron utilityProcess has neither Node exit field. Undefined means
    // unknown, not exited. STOPPED is an IPC acknowledgement, not process exit.
    if (current.exitCode == null && current.signalCode == null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (current.pid) killProcessTree(current.pid)
          try { current.kill?.('SIGKILL') } catch { /* */ }
          resolve()
        }, stopTimeoutMs)
        current.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        send({ type: ElectronToHost.SHUTDOWN })
      })
    }
    killActiveGateway('stop')
    child = null
    tunnelState = TunnelState.OFFLINE
  }

  function sendPower(event) {
    return send({ type: ElectronToHost.POWER_EVENT, event })
  }

  function sendApprovalResult(id, approved, options = {}) {
    const scope = options?.scope === 'session' ? 'session' : undefined
    return send({
      type: ElectronToHost.APPROVAL_RESULT,
      id,
      approved: approved === true,
      ...(scope ? { scope } : {}),
    })
  }

  function sendApprovalResponse(resp, approvedArg, options) {
    if (resp && typeof resp === 'object') {
      return sendApprovalResult(resp.id, resp.approved === true, { scope: resp.scope })
    }
    return sendApprovalResult(resp, approvedArg, options)
  }

  function setApprovalMode({ allowRemoteApproval = false, permissionMode = pendingConfig?.permissionMode } = {}) {
    const mode = {
      allowRemoteApproval: allowRemoteApproval === true,
      permissionMode: normalizeDesktopPermissionMode(permissionMode),
    }
    pendingConfig = { ...(pendingConfig || {}), ...mode }
    return send({ type: ElectronToHost.SET_APPROVAL_MODE, ...mode })
  }

  function isRunning() {
    return Boolean(child && !stopped)
  }

  function getStatus() {
    return {
      state: tunnelState,
      running: isRunning(),
      pid: child?.pid ?? null,
      lastStatus,
      lastError,
      workspaceRoots: currentWorkspaceRoots ? currentWorkspaceRoots.slice() : [],
      transportKind,
    }
  }

  return {
    start,
    stop,
    setConfig(next) {
      if (!next || typeof next !== 'object') return
      pendingConfig = { ...(pendingConfig || {}), ...next }
      if (Array.isArray(next.workspaceRoots)) {
        currentWorkspaceRoots = normalizeWorkspaceRoots(next.workspaceRoots)
      }
    },
    setWorkspace,
    sendEnrollResult,
    sendPower,
    sendPowerEvent: sendPower,
    sendApprovalResult,
    sendApprovalResponse,
    setApprovalMode,
    getStatus,
    isRunning,
    get state() {
      return tunnelState
    },
    get pid() {
      return child?.pid ?? null
    },
    get lastStatus() {
      return lastStatus
    },
    get lastError() {
      return lastError
    },
    get child() {
      return child
    },
    get transportKind() {
      return transportKind
    },
  }
}
