/**
 * Local Agent Host entry. Spawned by Electron utilityProcess or Node fork.
 * Identity and tokens arrive over IPC only — never argv/env.
 */
import crypto from 'node:crypto'
import { createHostRuntime } from './runtime.mjs'
import { desktopStartupFailure } from './desktopExecution.mjs'
import { ElectronToHost, HostToElectron, HOST_IPC_VERSION, isIpcRecord } from './ipc.mjs'
import { announceHostReady, detectHostIpcChannel } from './ipcChannel.mjs'
import { createHostLogger, resolveLogsDirectory } from './log.mjs'

function makeHostLog() {
  try {
    return createHostLogger({
      directory: resolveLogsDirectory({ env: process.env, platform: process.platform }),
    })
  } catch {
    return { error() {}, warn() {}, info() {}, debug() {} }
  }
}
const hostLog = makeHostLog()

function watchParent(shutdown) {
  const startPpid = process.ppid
  const timer = setInterval(() => {
    if (process.ppid === 1 || process.ppid !== startPpid) shutdown('parent_gone')
  }, 5000)
  timer.unref?.()
  return () => clearInterval(timer)
}

function assertNoIdentityInProcess() {
  const argv = process.argv.join(' ')
  if (argv.includes('oc-v3.') || argv.includes('BEGIN CERTIFICATE') || argv.includes('oc-dv.')) {
    throw new Error('identity material must not appear on argv')
  }
}

async function main() {
  const channel = detectHostIpcChannel(process)
  if (!channel) {
    hostLog.error('host_ipc_missing', { errCode: 'NO_IPC' })
    console.error('hostMain requires an IPC channel')
    process.exit(2)
  }
  assertNoIdentityInProcess()

  const send = (message) => {
    try { channel.send(message) } catch { /* */ }
  }

  let runtime = null
  let shuttingDown = false
  let pendingWorkspaceRoots = null
  const brokerSessions = new Map()

  function createIpcGatewayBroker() {
    return {
      spawn({ entryPath, env, cwd, signal }) {
        const requestId = `gw-${crypto.randomBytes(8).toString('hex')}`
        const session = {
          requestId,
          pid: null,
          exited: false,
          exitInfo: null,
          exitListeners: [],
          resolveStart: null,
          rejectStart: null,
          timer: null,
        }
        brokerSessions.set(requestId, session)
        // A cancelled startup may have already created a utilityProcess in
        // Electron. Only stop this request, never its replacement.
        function cancelStart() {
          if (!session.rejectStart) return
          clearTimeout(session.timer)
          brokerSessions.delete(requestId)
          send({ type: HostToElectron.STOP_GATEWAY, requestId })
          session.rejectStart(signal?.reason || Object.assign(new Error('本机服务启动超时，请重试'), {
            code: 'GATEWAY_BROKER_TIMEOUT',
          }))
        }
        const startedPromise = new Promise((resolve, reject) => {
          session.resolveStart = resolve
          session.rejectStart = reject
          session.timer = setTimeout(cancelStart, 15_000)
          signal?.addEventListener('abort', cancelStart, { once: true })
          session.timer.unref?.()
        })
        send({
          type: HostToElectron.START_GATEWAY,
          requestId,
          entryPath,
          env,
          ...(cwd ? { cwd } : {}),
        })
        return startedPromise.finally(() => signal?.removeEventListener('abort', cancelStart)).then(() => ({
          get pid() {
            return session.pid
          },
          kill() {
            send({ type: HostToElectron.STOP_GATEWAY, requestId })
          },
          onExit(cb) {
            if (typeof cb !== 'function') return
            if (session.exited) {
              cb(session.exitInfo || { code: null, signal: null })
              return
            }
            session.exitListeners.push(cb)
          },
        }))
      },
    }
  }

  function handleGatewayEvent(raw) {
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : ''
    const session = requestId ? brokerSessions.get(requestId) : null
    if (!session) return
    if (raw.event === 'started') {
      if (session.timer) {
        clearTimeout(session.timer)
        session.timer = null
      }
      session.pid = typeof raw.pid === 'number' ? raw.pid : null
      const resolve = session.resolveStart
      session.resolveStart = null
      session.rejectStart = null
      resolve?.()
      return
    }
    if (raw.event === 'error') {
      if (session.timer) {
        clearTimeout(session.timer)
        session.timer = null
      }
      brokerSessions.delete(requestId)
      const err = new Error(raw.message || 'gateway broker error')
      err.code = 'GATEWAY_BROKER_ERROR'
      const reject = session.rejectStart
      session.resolveStart = null
      session.rejectStart = null
      if (reject) {
        reject(err)
        return
      }
      session.exited = true
      session.exitInfo = { code: 1, signal: null }
      const listeners = session.exitListeners.splice(0)
      for (const cb of listeners) cb(session.exitInfo)
      return
    }
    if (raw.event === 'exited') {
      if (session.timer) {
        clearTimeout(session.timer)
        session.timer = null
      }
      brokerSessions.delete(requestId)
      const info = {
        code: typeof raw.code === 'number' ? raw.code : null,
        signal: typeof raw.signal === 'string' ? raw.signal : null,
      }
      if (session.rejectStart) {
        const reject = session.rejectStart
        session.resolveStart = null
        session.rejectStart = null
        const failure = desktopStartupFailure(info.code)
        reject(failure
          ? Object.assign(new Error(failure.message), { code: failure.code })
          : new Error(`gateway exited before ready (code=${info.code})`))
      }
      if (!session.exited) {
        session.exited = true
        session.exitInfo = info
        const listeners = session.exitListeners.splice(0)
        for (const cb of listeners) cb(info)
      }
    }
  }

  const ipcGatewayBroker = createIpcGatewayBroker()

  const shutdown = async (reason) => {
    if (shuttingDown) return
    shuttingDown = true
    try { await runtime?.stop(reason) } catch { /* */ }
    try { hostLog.flushSync?.() } catch { /* */ }
    send({ type: HostToElectron.STOPPED, reason })
    process.exit(0)
  }

  watchParent(shutdown)
  channel.onDisconnect(() => shutdown('ipc_disconnect'))
  try { process.stdin.unref() } catch { /* */ }

  channel.onMessage(async (raw) => {
    if (!isIpcRecord(raw)) return
    try {
      if (raw.type === ElectronToHost.HELLO) {
        send({ type: HostToElectron.HELLO_OK, v: HOST_IPC_VERSION, pid: process.pid })
        return
      }
      if (raw.type === ElectronToHost.STATUS) {
        send({ type: HostToElectron.STATUS, ...(runtime?.status() ?? { started: false, tunnelState: 'offline' }) })
        return
      }
      if (raw.type === ElectronToHost.STOP || raw.type === ElectronToHost.SHUTDOWN) {
        await shutdown(raw.type)
        return
      }
      if (raw.type === ElectronToHost.POWER_EVENT) {
        runtime?.handlePower(raw.event)
        return
      }
      if (raw.type === ElectronToHost.GATEWAY_EVENT || raw.type === 'GATEWAY_EVENT') {
        handleGatewayEvent(raw)
        return
      }
      if (raw.type === ElectronToHost.SET_WORKSPACE || raw.type === 'SET_WORKSPACE') {
        const roots = Array.isArray(raw.roots)
          ? raw.roots.filter((r) => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
          : []
        const hotOnly = raw.hotOnly === true
        pendingWorkspaceRoots = roots
        let result = { roots, hotApplied: true, restartDeferred: false }
        if (runtime) {
          result = (await runtime.setWorkspace(roots, { hotOnly })) || result
        }
        send({
          type: HostToElectron.WORKSPACE_UPDATED,
          roots,
          hotApplied: result.hotApplied === true,
          restartDeferred: result.restartDeferred === true,
        })
        return
      }
      if (raw.type === ElectronToHost.APPROVAL_RESULT) {
        if (raw.approved === true) {
          runtime?.approve(raw.id, raw.scope === 'session' ? { scope: 'session' } : undefined)
        } else {
          runtime?.deny(raw.id)
        }
        return
      }
      if (raw.type === ElectronToHost.SET_APPROVAL_MODE || raw.type === 'SET_APPROVAL_MODE') {
        // Supervisor replays both options in START on startup or restart.
        runtime?.setRemoteApprovalAllowed(raw.allowRemoteApproval === true)
        runtime?.setPermissionMode(raw.permissionMode)
        return
      }
      if (raw.type === ElectronToHost.START || raw.type === ElectronToHost.ENROLL_RESULT) {
        const identity = raw.identity
        const config = raw.config || {}
        if (!identity) {
          send({
            type: HostToElectron.ERROR,
            code: 'NO_IDENTITY',
            message: '尚未完成本机设备配对，请先登录或重新连接',
            detail: 'identity required',
          })
          return
        }
        if (runtime) {
          try { await runtime.stop('restarting') } catch { /* */ }
        }
        const effectiveRoots = Array.isArray(config.workspaceRoots) && config.workspaceRoots.length > 0
          ? config.workspaceRoots
          : (pendingWorkspaceRoots || [])
        runtime = createHostRuntime({
          registerOrigin: config.registerOrigin,
          egressOrigin: config.egressOrigin,
          spkiPin: config.spkiPin,
          deviceCaPem: config.deviceCaPem,
          localProofHash: config.localProofHash,
          keyringFp: config.keyringFp || '',
          authorityKeyring: config.authorityKeyring || '',
          gatewayCommand: config.gatewayCommand,
          gatewayArgs: config.gatewayArgs || [],
          gatewayEntry: config.gatewayEntry,
          gatewayBroker: config.useGatewayBroker ? ipcGatewayBroker : undefined,
          gatewayExtraEnv: config.gatewayExtraEnv || {},
          gatewayPort: config.gatewayPort,
          egressPort: config.egressPort,
          masterPort: config.masterPort,
          claudeCodePath: config.claudeCodePath,
          claudeCodeEntry: config.claudeCodeEntry,
          claudeCodeRuntime: config.claudeCodeRuntime,
          runtimeManifestUrl: config.runtimeManifestUrl,
          runtimeManifestToken: config.runtimeManifestToken,
          publicOrigin: config.publicOrigin,
          masterHttps: config.masterHttps,
          workspaceRoots: effectiveRoots,
          workspacesPath: config.workspacesPath,
          refreshLeadMs: config.refreshLeadMs,
          onState: (state) => send({ type: HostToElectron.STATE, state }),
          onGatewayState: (gwState) => send({ type: HostToElectron.GATEWAY_STATE, ...gwState }),
          onRuntimeProgress: (progress) => send({ type: HostToElectron.RUNTIME_PROGRESS, ...progress }),
          onDegraded: (info) => send({ type: HostToElectron.DEGRADED, ...info }),
          onUpdateRequired: (info) => send({ type: HostToElectron.ERROR, code: 'UPDATE_REQUIRED', ...info }),
          onApprovalRequest: (info) => send({ type: HostToElectron.APPROVAL_REQUEST, ...info }),
          onApprovalResolved: (info) => send({ type: HostToElectron.APPROVAL_RESOLVED, ...info }),
          allowRemoteApproval: config.allowRemoteApproval === true,
          permissionMode: config.permissionMode,
          onFallback: (info) => send({ type: HostToElectron.FALLBACK, ...info }),
          onEvent: (event, extra) => {
            if (event === 'workspace_denied') hostLog.warn('workspace_denied', extra)
          },
        })
        const st = await runtime.start(identity)
        send({ type: HostToElectron.STARTED, ...st })
        return
      }
    } catch (err) {
      // A superseded workspace/identity startup cannot fail its replacement.
      if (err?.code === 'GATEWAY_STOPPED') return
      send({
        type: HostToElectron.ERROR,
        code: err.code || 'HOST_ERROR',
        message: err.message || String(err),
      })
    }
  })

  announceHostReady(channel)
  process.on('SIGTERM', () => { void shutdown('sigterm') })
  process.on('SIGINT', () => { void shutdown('sigint') })
}

void main()
