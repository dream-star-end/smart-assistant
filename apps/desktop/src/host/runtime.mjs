import { createIdentityBridge } from './identityBridge.mjs'
import { createTokenMinter } from './tokenMinter.mjs'
import { createEgressProxy, createMasterProxy, EGRESS_PROXY_PORT, MASTER_PROXY_PORT } from './localProxy.mjs'
import { createGatewayProcess, GATEWAY_PORT } from './gatewayProcess.mjs'
import { createMuxHttpForwarder } from './muxForward.mjs'
import { createLocalBridgeToken, createLahToken, createLahGwToken } from './tokens.mjs'
import { createTunnelClient, TunnelState } from '../tunnel/tunnelClient.mjs'
import { createApprovalController } from './workspace/approval.mjs'
import { createApprovalBridge } from './approvalBridge.mjs'
import { normalizeDesktopPermissionMode } from './desktopGatewayProfile.mjs'
import { fetchArtifact } from './runtime/fetchArtifact.mjs'
import {
  assertAuthorityKeyringFingerprint,
  normalizeAuthorityKeyring,
  resolveRuntimeManifest,
  shouldDownloadRuntimeArtifact,
} from './runtime/manifest.mjs'
import { applyWorkspaceToGatewaySpawn } from './workspace/applySpawn.mjs'
import { buildWorkspaceEnv } from './workspace/workspaceEnv.mjs'
import { snapshotWorkspace } from './workspace/snapshot.mjs'
import { createWorkspaceStore } from './workspace/workspaces.mjs'

// limit-registered: desktop.host.max_audit_entries
const MAX_AUDIT_ENTRIES = 500

export function createHostRuntime(opts = {}) {
  const {
    registerOrigin,
    egressOrigin,
    spkiPin,
    deviceCaPem,
    localProofHash,
    keyringFp = '',
    authorityKeyring = '',
    gatewayCommand,
    gatewayArgs = [],
    gatewayEntry,
    gatewayBroker,
    gatewayExtraEnv = {},
    claudeCodePath,
    claudeCodeEntry,
    claudeCodeRuntime,
    runtimeManifestUrl,
    runtimeManifestToken,
    publicOrigin,
    masterHttps,
    manifestFetchImpl,
    runtimeRoot,
    gatewayPort = GATEWAY_PORT,
    gatewayHealthzTimeoutMs,
    egressPort = EGRESS_PROXY_PORT,
    masterPort = MASTER_PROXY_PORT,
    refreshLeadMs,
    workspaceRoots = [],
    workspacesPath,
    now = () => Date.now(),
    onState,
    onGatewayState,
    onRuntimeProgress,
    onEvent,
    onDegraded,
    onUpdateRequired,
    onApprovalRequest,
    onApprovalResolved,
    allowRemoteApproval = false,
    onFallback,
  } = opts

  let identity = null
  let minter = null
  let egressProxy = null
  let masterProxy = null
  let gateway = null
  let tunnel = null
  let started = false
  let tokens = null
  let lastError = null
  let runtimeState = { stage: 'idle' }
  let approval = null
  let approvalBridge = null
  let remoteApprovalEnabled = allowRemoteApproval === true
  let permissionMode = normalizeDesktopPermissionMode(opts.permissionMode)
  let deferredRestartTimer = null
  let pendingWorkspaceRestart = false
  let currentWorkspaceRoots = Array.isArray(workspaceRoots)
    ? workspaceRoots.filter((r) => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
    : []
  const audit = []

  function clearDeferredRestart() {
    pendingWorkspaceRestart = false
    if (deferredRestartTimer) {
      clearInterval(deferredRestartTimer)
      deferredRestartTimer = null
    }
  }

  function emit(event, extra = {}) {
    if (audit.length >= MAX_AUDIT_ENTRIES) audit.shift()
    audit.push({ event, at: now(), ...extra })
    onEvent?.(event, extra)
  }

  function status() {
    return {
      started,
      tunnelState: tunnel?.state ?? TunnelState.OFFLINE,
      generation: identity?.getGeneration?.() ?? 0,
      containerId: identity?.getContainerId?.() ?? null,
      ports: {
        gateway: gatewayPort,
        egress: egressProxy?.port ?? egressPort,
        master: masterProxy?.port ?? masterPort,
      },
      degraded: Boolean(gateway?.degraded),
      degradedReason: gateway?.degradedReason ?? null,
      runtimeState: { ...runtimeState },
      lastError: lastError ? String(lastError.message || lastError) : null,
      proxyStats: {
        egress: egressProxy?.stats ?? null,
        master: masterProxy?.stats ?? null,
      },
    }
  }

  async function loadWorkspaceRoots() {
    if (Array.isArray(currentWorkspaceRoots) && currentWorkspaceRoots.length > 0) return currentWorkspaceRoots.slice()
    if (typeof workspacesPath !== 'string' || !workspacesPath) return []
    try {
      const store = createWorkspaceStore({ filePath: workspacesPath })
      const roots = await store.getRoots()
      currentWorkspaceRoots = Array.isArray(roots) ? roots.slice() : []
      return currentWorkspaceRoots.slice()
    } catch {
      return []
    }
  }

  async function snapshotRoots(roots) {
    for (const root of roots) {
      try {
        const snap = await snapshotWorkspace(root)
        emit('workspace_snapshot', { root, ok: snap.ok === true, warning: snap.warning || null, ref: snap.ref || null })
      } catch (err) {
        emit('workspace_snapshot', { root, ok: false, warning: err.message })
      }
    }
  }

  async function start(record) {
    if (started) await stop()
    lastError = null
    tokens = {
      localBridge: createLocalBridgeToken(),
      lah: createLahToken(),
      lahGw: createLahGwToken(),
    }
    identity = createIdentityBridge(record)
    minter = createTokenMinter({
      identity,
      registerOrigin,
      spkiPin,
      deviceCaPem,
      refreshLeadMs,
      now,
      onRotated: ({ reason, generation, sessionKeptAlive, certRenewed }) => {
        emit('token_rotated', { reason, generation, sessionKeptAlive: sessionKeptAlive === true })
        if (!tunnel || tunnel.stopped) return
        tunnel.syncGeneration?.(generation)
        if (reason === 'mint' || tunnel.isRefreshing) return
        if (sessionKeptAlive === true && tunnel.state === TunnelState.REGISTERED && !certRenewed) {
          return
        }
        // Token was already rotated by minter; reconnect with current token without double-refreshing.
        void tunnel.reconnectWithCurrentToken(reason)
      },
      onError: (err) => {
        lastError = err
        emit('token_error', { message: err.message })
      },
    })

    const proxyOpts = {
      identity,
      spkiPin,
      deviceCaPem,
      registerOrigin,
      egressOrigin,
      fallbackToEphemeral: true,
      onPortFallback: (info) => emit('proxy_port_fallback', info),
      onUnauth: (info) => emit('lah_proxy_unauth', info),
    }
    egressProxy = createEgressProxy({
      ...proxyOpts,
      port: egressPort,
      lahToken: tokens.lah,
    })
    masterProxy = createMasterProxy({
      ...proxyOpts,
      port: masterPort,
      lahGwToken: tokens.lahGw,
      localBridgeToken: tokens.localBridge,
    })
    try {
      await egressProxy.start()
      await masterProxy.start()
    } catch (err) {
      lastError = err
      await egressProxy.stop().catch(() => {})
      await masterProxy.stop().catch(() => {})
      const wrapped = new Error('本机通信端口启动失败，请关闭占用端口的程序后重试')
      wrapped.code = err.code || 'EADDRINUSE'
      wrapped.detail = `proxy bind failed: ${err.message}`
      wrapped.cause = err
      throw wrapped
    }

    const roots = await loadWorkspaceRoots()
    const workspaceEnv = buildWorkspaceEnv({ roots, platform: process.platform })
    const spawnOpts = applyWorkspaceToGatewaySpawn(workspaceEnv, { extraEnv: gatewayExtraEnv })

    approval = createApprovalController({
      prompt: async (request) => {
        onApprovalRequest?.({
          id: request.id,
          deadlineAt: request.deadlineAt,
          kind: request.kind,
          detail: request.detail,
          command: request.command,
        })
      },
      audit: (entry) => emit(entry.event, entry),
    })
    approvalBridge = createApprovalBridge({
      approval,
      workspaceRoots: roots,
      workspaceRoot: roots[0] || '',
      allowRemoteApproval: remoteApprovalEnabled,
      permissionMode,
      onRemoteResolved: (info) => onApprovalResolved?.(info),
      audit: (entry) => emit(entry.event, entry),
    })

    const forwarder = createMuxHttpForwarder({
      gatewayPort,
      localBridgeToken: tokens.localBridge,
      onGatewayFrame: (data, isBinary, { sendJson }) => {
        if (isBinary) return true
        const decision = approvalBridge.dispatchOutbound(data, { sendJson })
        void decision.completion?.catch((err) => {
          emit('approval_bridge_error', { message: err.message })
        })
        if (!decision.forward) return false
        // Only shared, still-pending approvals need a shorter expiry on web.
        return decision.intercepted ? Buffer.from(JSON.stringify(decision.frame)) : true
      },
      onClientFrame: (data, isBinary) => approvalBridge.inspectInbound(data, isBinary),
    })

    let resolvedClaudeCodePath = claudeCodePath
    let resolvedKeyringFp = keyringFp
    let resolvedAuthorityKeyring = authorityKeyring
    const reportRuntimeProgress = (progress) => {
      runtimeState = { ...progress }
      emit('runtime_progress', runtimeState)
      onRuntimeProgress?.(runtimeState)
    }
    let resolvedManifest = null
    try {
      resolvedManifest = await resolveRuntimeManifest({
        remoteUrl: runtimeManifestUrl,
        accessToken: runtimeManifestToken,
        publicOrigin: publicOrigin || registerOrigin,
        masterHttps,
        fetchImpl: manifestFetchImpl,
        env: opts.env || process.env,
      })
      if (typeof resolvedManifest?.keyring_fp === 'string' && resolvedManifest.keyring_fp.trim()) {
        resolvedKeyringFp = resolvedManifest.keyring_fp.trim()
      }
      if (typeof resolvedManifest?.authority_keyring === 'string' && resolvedManifest.authority_keyring.trim()) {
        resolvedAuthorityKeyring = assertAuthorityKeyringFingerprint(
          resolvedManifest.authority_keyring,
          resolvedManifest.keyring_fp || resolvedKeyringFp,
        )
      }
    } catch (err) {
      emit('runtime_unavailable', { reason: err.code || err.message })
      if (runtimeManifestUrl && !resolvedClaudeCodePath) {
        const wrapped = new Error('无法获取本机运行环境配置，请检查网络后重试')
        wrapped.code = err.code || 'RUNTIME_MANIFEST_FAILED'
        wrapped.detail = err.message || String(err)
        wrapped.cause = err
        reportRuntimeProgress({ stage: 'failed', code: wrapped.code, message: wrapped.message, detail: wrapped.detail })
        lastError = wrapped
        await egressProxy.stop().catch(() => {})
        await masterProxy.stop().catch(() => {})
        throw wrapped
      }
    }
    if (resolvedManifest && shouldDownloadRuntimeArtifact(resolvedManifest)) {
      try {
        const fetched = await fetchArtifact({
          url: resolvedManifest.selected.url,
          sha256: resolvedManifest.selected.sha256,
          entryRelativePath: resolvedManifest.selected.entry,
          spkiPin,
          publicOrigin: publicOrigin || registerOrigin,
          caPem: deviceCaPem,
          destRoot: runtimeRoot,
          onProgress: reportRuntimeProgress,
        })
        resolvedClaudeCodePath = fetched.path
        emit('runtime_ready', { source: resolvedManifest.source, sha256: resolvedManifest.selected.sha256 })
      } catch (err) {
        const hasChinese = /[\u4e00-\u9fa5]/.test(String(err?.message || ''))
        const userError = hasChinese
          ? err
          : Object.assign(new Error('本机运行环境准备失败，请检查网络后重试'), {
              code: err?.code || 'RUNTIME_DOWNLOAD_FAILED',
              detail: err?.message || String(err),
              cause: err,
            })
        reportRuntimeProgress({
          stage: 'failed',
          code: userError.code || 'RUNTIME_DOWNLOAD_FAILED',
          message: userError.message,
          ...(userError.detail ? { detail: userError.detail } : {}),
        })
        emit('runtime_unavailable', {
          reason: userError.code || userError.message,
          message: userError.message,
          ...(userError.detail ? { detail: userError.detail } : {}),
        })
        lastError = userError
        await egressProxy.stop().catch(() => {})
        await masterProxy.stop().catch(() => {})
        throw userError
      }
    } else if (resolvedManifest) {
      emit('runtime_unavailable', { reason: resolvedManifest.reason || 'placeholder-bake', source: resolvedManifest.source })
    }

    // Mint before spawning the gateway so its child receives the authenticated
    // container/user identity on the very first bridge connection.  Previously
    // mint happened after gateway.start(), guaranteeing a missing attestation.
    const minted = await minter.mint('mint')
    const containerId = Number(identity.getContainerId()) || Number(minted.container_id)
    const userId = Number(minted.user_id) || Number(identity.getUserId?.())
    resolvedAuthorityKeyring = normalizeAuthorityKeyring(resolvedAuthorityKeyring)
    if (!resolvedAuthorityKeyring || !Number.isSafeInteger(containerId) || containerId <= 0 ||
        !Number.isSafeInteger(userId) || userId <= 0) {
      emit('authority_unavailable', { reason: 'missing-desktop-model-authority-material' })
    }

    gateway = createGatewayProcess({
      command: gatewayCommand,
      args: gatewayArgs,
      gatewayEntry,
      broker: gatewayBroker,
      cwd: spawnOpts.cwd,
      localBridgeToken: tokens.localBridge,
      lahGwToken: tokens.lahGw,
      lahToken: tokens.lah,
      masterProxyPort: masterProxy.port,
      egressProxyPort: egressProxy.port,
      gatewayPort,
      ...(gatewayHealthzTimeoutMs != null ? { healthzTimeoutMs: gatewayHealthzTimeoutMs } : {}),
      claudeCodePath: resolvedClaudeCodePath,
      claudeCodeEntry,
      claudeCodeRuntime,
      authorityKeyring: resolvedAuthorityKeyring,
      // Bootstrap/recovery and the live approval bridge read one device mode.
      // Desktop turns use remote_pool + native tools, not a cloud CLI's flags.
      getPermissionMode: () => permissionMode,
      containerId,
      userId,
      extraEnv: spawnOpts.extraEnv,
      onGatewayState,
      onDegraded: (info) => {
        onDegraded?.(info)
        emit('gateway_degraded', info)
        onState?.(TunnelState.DEGRADED)
      },
      onExit: (info) => emit('gateway_exit', info),
    })
    try {
      await gateway.start()
      await snapshotRoots(roots)
      minter.start(minted.expires_in)
      tunnel = createTunnelClient({
        identity,
        registerOrigin,
        egressOrigin,
        spkiPin,
        deviceCaPem,
        containerId,
        localProofHash,
        keyringFp: resolvedKeyringFp,
        handler: forwarder.handler,
        onOpenWs: forwarder.onOpenWs,
        now,
        onState,
        onUpdateRequired,
        onEvent: (event, extra) => {
          emit(event, extra)
          if (extra?.code === 'KILLSWITCH' || extra?.mapped === 'KILLSWITCH') {
            onFallback?.({ reason: 'killswitch' })
          }
          if (event === 'stopped' && extra?.reason === 'flag_off') {
            onFallback?.({ reason: 'flag_off' })
          }
        },
        refreshToken: async ({ reason }) => minter.refresh(reason),
      })
      started = true
      tunnel.start()
      emit('started', { ports: status().ports })
      return status()
    } catch (err) {
      lastError = err
      await stop('start_failed')
      throw err
    }
  }

  async function stop(reason = 'stop') {
    started = false
    clearDeferredRestart()
    try { minter?.stop() } catch { /* */ }
    try { tunnel?.stop(reason) } catch { /* */ }
    try { await gateway?.stop() } catch { /* */ }
    try { await egressProxy?.stop() } catch { /* */ }
    try { await masterProxy?.stop() } catch { /* */ }
    identity?.clearSession?.()
    emit('stopped', { reason })
  }

  function scheduleDeferredGatewayRestart() {
    pendingWorkspaceRestart = true
    if (deferredRestartTimer) return
    deferredRestartTimer = setInterval(() => {
      if (!started || !gateway || !pendingWorkspaceRestart) {
        clearDeferredRestart()
        return
      }
      if (tunnel && tunnel.muxSize > 0) return
      clearDeferredRestart()
      void gateway.restart().then(() => {
        emit('workspace_restart_applied', { roots: currentWorkspaceRoots.slice() })
      }).catch((err) => {
        emit('workspace_restart_error', { message: err?.message || String(err) })
      })
    }, 1000)
    deferredRestartTimer.unref?.()
  }

  async function setWorkspace(nextRoots, { hotOnly = false } = {}) {
    const normalized = Array.isArray(nextRoots)
      ? nextRoots.filter((r) => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
      : []
    const prev = currentWorkspaceRoots
    const rootsChanged =
      prev.length !== normalized.length || prev.some((entry, idx) => entry !== normalized[idx])
    currentWorkspaceRoots = normalized
    approvalBridge?.setWorkspaceRoots?.(normalized)
    if (!approvalBridge?.setWorkspaceRoots) {
      approvalBridge?.setWorkspaceRoot?.(normalized[0] || '')
    }
    const workspaceEnv = buildWorkspaceEnv({ roots: normalized, platform: process.platform })
    const spawnOpts = applyWorkspaceToGatewaySpawn(workspaceEnv, { extraEnv: gatewayExtraEnv })
    emit('workspace_updated', { roots: normalized, hotOnly: hotOnly === true })
    if (gateway) {
      gateway.updateSpawnOptions?.({ cwd: spawnOpts.cwd, extraEnv: spawnOpts.extraEnv })
      if (started && !hotOnly && rootsChanged) {
        if (tunnel && tunnel.muxSize > 0) {
          scheduleDeferredGatewayRestart()
          emit('workspace_restart_deferred', { roots: normalized })
          void snapshotRoots(normalized).catch(() => {})
          return { roots: normalized, hotApplied: true, restartDeferred: true }
        }
        clearDeferredRestart()
        await gateway.restart()
        await snapshotRoots(normalized)
        return { roots: normalized, hotApplied: false, restartDeferred: false }
      }
    }
    if (started && normalized.length > 0) {
      const added = normalized.filter((entry) => !prev.includes(entry))
      if (added.length > 0) void snapshotRoots(added).catch(() => {})
    }
    return { roots: normalized, hotApplied: true, restartDeferred: false }
  }

  function handlePower(event) {
    if (!tunnel) return
    if (event === 'suspend') tunnel.onSuspend()
    else if (event === 'resume') tunnel.onResume()
    else if (event === 'network_change' || event === 'offline' || event === 'online') tunnel.onNetworkChange()
  }

  return {
    start,
    stop,
    status,
    setWorkspace,
    handlePower,
    approve(id, options) {
      return approval?.approve(id, options) ?? { ok: false, error: 'no-approval', approved: false }
    },
    deny(id) {
      return approval?.deny(id) ?? { ok: false, error: 'no-approval', approved: false }
    },
    setRemoteApprovalAllowed(allowed) {
      remoteApprovalEnabled = allowed === true
      approvalBridge?.setRemoteApprovalAllowed(remoteApprovalEnabled)
    },
    setPermissionMode(value) {
      permissionMode = normalizeDesktopPermissionMode(value)
      approvalBridge?.setPermissionMode(permissionMode)
    },
    get identity() {
      return identity
    },
    get tokens() {
      return tokens
    },
    get audit() {
      return audit.slice()
    },
    get tunnel() {
      return tunnel
    },
    get gateway() {
      return gateway
    },
    get approval() {
      return approval
    },
    get approvalBridge() {
      return approvalBridge
    },
    get workspaceRoots() {
      return currentWorkspaceRoots.slice()
    },
  }
}
