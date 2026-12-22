export const IPC_CHANNELS = Object.freeze({
  command: 'aurora:shell-command',
  state: 'aurora:shell-state',
  localHost: 'clarvy:local-host',
})

export const SHELL_INVOKE_CHANNELS = Object.freeze({
  nativeOAuthBegin: 'openclaude:native-oauth-begin',
  profiles: 'openclaude:shell-profiles',
  settings: 'openclaude:shell-settings',
  update: 'openclaude:shell-update',
  localSettings: 'openclaude:shell-local-settings',
})

export const UPDATE_ACTIONS = Object.freeze([
  'check',
  'download',
  'cancel-download',
  'install',
  'reveal-download',
  'open-download',
])
const UPDATE_ACTION_SET = new Set(UPDATE_ACTIONS)

export const LOCAL_STATUS_CHANNEL = 'clarvy:local-status'

export const SHELL_ORIGIN = 'app://aurora-shell'
export const LOCAL_HOST_ORIGIN = 'app://clarvy-local'
export const MAX_SHELL_COMMAND_ID_LENGTH = 128
export const MAX_LOCAL_HOST_PATH_LENGTH = 4096

const SIMPLE_COMMANDS = new Set([
  'ready',
  'back',
  'forward',
  'reload',
  'home',
  'open-more-menu',
  'focus-product',
  'downloads-open',
  'downloads-close',
  'settings-open',
  'settings-close',
  'open-local-settings',
  'open-pilot',
  'open-downloads-folder',
  'zoom-in',
  'zoom-out',
  'zoom-reset',
])
const SIMPLE_LOCAL_HOST_COMMANDS = new Set([
  'connect-local',
  'get-status',
  'choose-workspace',
  'fallback-cloud',
  'start-enroll',
  'rebind-device',
  'copy-diagnostics',
])
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]+$/

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function parseShellCommand(payload) {
  if (!isPlainRecord(payload) || typeof payload.type !== 'string') return null
  const keys = Object.keys(payload)

  if (SIMPLE_COMMANDS.has(payload.type)) {
    return keys.length === 1 && keys[0] === 'type' ? { type: payload.type } : null
  }

  if (payload.type !== 'show-download' || keys.length !== 2) return null
  if (!Object.hasOwn(payload, 'id') || typeof payload.id !== 'string') return null
  if (
    payload.id.length < 1 ||
    payload.id.length > MAX_SHELL_COMMAND_ID_LENGTH ||
    !OPAQUE_ID_PATTERN.test(payload.id)
  ) {
    return null
  }
  return { type: 'show-download', id: payload.id }
}

export function parseUpdateAction(payload) {
  if (!isPlainRecord(payload) || typeof payload.action !== 'string') return null
  const keys = Object.keys(payload)
  if (keys.length !== 1 || keys[0] !== 'action') return null
  if (!UPDATE_ACTION_SET.has(payload.action)) return null
  return { action: payload.action }
}

export function parseLocalHostCommand(payload) {
  if (!isPlainRecord(payload) || typeof payload.type !== 'string') return null
  const keys = Object.keys(payload)

  if (SIMPLE_LOCAL_HOST_COMMANDS.has(payload.type)) {
    return keys.length === 1 && keys[0] === 'type' ? { type: payload.type } : null
  }

  if (payload.type === 'set-workspace' || payload.type === 'remove-workspace' || payload.type === 'relocate-workspace') {
    if (keys.length !== 2 || !Object.hasOwn(payload, 'path') || typeof payload.path !== 'string') {
      return null
    }
    if (payload.path.length < 1 || payload.path.length > MAX_LOCAL_HOST_PATH_LENGTH) return null
    return { type: payload.type, path: payload.path }
  }

  if (payload.type === 'set-remote-access') {
    if (keys.length !== 2 || !Object.hasOwn(payload, 'enabled') || typeof payload.enabled !== 'boolean') {
      return null
    }
    return { type: 'set-remote-access', enabled: payload.enabled }
  }

  if (payload.type === 'approve-op' || payload.type === 'deny-op') {
    if (!Object.hasOwn(payload, 'id') || typeof payload.id !== 'string') {
      return null
    }
    if (
      payload.id.length < 1 ||
      payload.id.length > MAX_SHELL_COMMAND_ID_LENGTH ||
      !OPAQUE_ID_PATTERN.test(payload.id)
    ) {
      return null
    }
    if (keys.length === 2) {
      return { type: payload.type, id: payload.id }
    }
    if (
      payload.type === 'approve-op' &&
      keys.length === 3 &&
      Object.hasOwn(payload, 'scope') &&
      (payload.scope === 'once' || payload.scope === 'session')
    ) {
      return { type: payload.type, id: payload.id, scope: payload.scope }
    }
    return null
  }

  return null
}

function exactOrigin(value) {
  try {
    const parsed = new URL(value)
    if (parsed.username || parsed.password || parsed.port) return ''
    if (parsed.protocol === 'app:') return `app://${parsed.hostname}`
    return parsed.origin
  } catch {
    return ''
  }
}

/** Validate both Electron's sender and main-frame provenance for shell IPC. */
export function isTrustedShellEvent(event, shellWebContents, expectedOrigin = SHELL_ORIGIN) {
  try {
    if (!event || !shellWebContents || event.sender !== shellWebContents) return false
    if (shellWebContents.isDestroyed?.()) return false
    const senderFrame = event.senderFrame
    if (!senderFrame || senderFrame !== shellWebContents.mainFrame) return false
    if (senderFrame.parent != null) return false
    return exactOrigin(senderFrame.url) === expectedOrigin
  } catch {
    return false
  }
}

export function isTrustedLocalHostEvent(event, localWebContents) {
  return isTrustedShellEvent(event, localWebContents, LOCAL_HOST_ORIGIN)
}

/**
 * Privileged `clarvy:local-host` gate. Forged product-origin frames are rejected
 * before any command dispatch. Renderer never sees certs or tokens.
 */
export function createLocalHostIpcHandler({
  getLocalWebContents,
  enrollment,
  audit = () => {},
  workspace,
  approval,
  localMode,
  onFallbackCloud,
  onConnectLocal,
  onRebindDevice,
  onSetRemoteAccess,
  onCopyDiagnostics,
  getProductStatus,
} = {}) {
  return async function handleLocalHostIpc(event, payload) {
    const webContents = typeof getLocalWebContents === 'function' ? getLocalWebContents() : null
    if (!isTrustedLocalHostEvent(event, webContents)) {
      audit({ event: 'ipc_rejected' })
      return { ok: false, error: 'forbidden' }
    }

    const command = parseLocalHostCommand(payload)
    if (!command) {
      return { ok: false, error: 'invalid-payload' }
    }

    if (command.type === 'connect-local') {
      if (!enrollment?.getStatus?.().hasIdentity) return { ok: false, error: 'unpaired' }
      if (!onConnectLocal) return { ok: false, error: 'not-implemented' }
      try {
        return await onConnectLocal()
      } catch {
        return { ok: false, error: 'connect-failed' }
      }
    }

    if (command.type === 'start-enroll') {
      if (typeof enrollment?.start !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        const result = await enrollment.start()
        return {
          ok: true,
          enrollmentId: result.enrollmentId,
          authUrl: result.authUrl,
        }
      } catch (error) {
        const code =
          error && typeof error === 'object' && typeof error.code === 'string' && error.code
            ? error.code
            : 'enroll-failed'
        const message =
          error && typeof error === 'object' && typeof error.message === 'string'
            ? error.message
            : ''
        return { ok: false, error: code, ...(message ? { message } : {}) }
      }
    }

    if (command.type === 'get-status') {
      const status =
        typeof enrollment?.getStatus === 'function'
          ? enrollment.getStatus()
          : { phase: 'idle', hasIdentity: false, enrollmentId: null }
      const extra = typeof getProductStatus === 'function' ? await getProductStatus() : {}
      return { ok: true, status: { ...status, ...extra } }
    }

    if (command.type === 'fallback-cloud') {
      if (typeof onFallbackCloud === 'function') {
        try {
          const result = await onFallbackCloud('user')
          if (result?.ok === false) return result
          return { ok: true, mode: result?.mode || 'cloud' }
        } catch {
          return { ok: false, error: 'fallback-failed' }
        }
      }
      if (typeof localMode?.fallbackCloud !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        const result = localMode.fallbackCloud('user')
        return { ok: true, mode: result.mode }
      } catch {
        return { ok: false, error: 'fallback-failed' }
      }
    }

    if (command.type === 'set-workspace') {
      if (typeof workspace?.setWorkspace !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await workspace.setWorkspace(command.path)
      } catch {
        return { ok: false, error: 'workspace-failed' }
      }
    }

    if (command.type === 'rebind-device') {
      if (typeof onRebindDevice !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await onRebindDevice()
      } catch {
        return { ok: false, error: 'rebind-failed' }
      }
    }

    if (command.type === 'copy-diagnostics') {
      if (typeof onCopyDiagnostics !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await onCopyDiagnostics()
      } catch {
        return { ok: false, error: 'diagnostics-failed' }
      }
    }

    if (command.type === 'set-remote-access') {
      if (typeof onSetRemoteAccess !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await onSetRemoteAccess(command.enabled)
      } catch {
        return { ok: false, error: 'remote-access-failed' }
      }
    }

    if (command.type === 'relocate-workspace') {
      if (typeof workspace?.relocateWorkspace !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await workspace.relocateWorkspace(command.path)
      } catch {
        return { ok: false, error: 'workspace-failed' }
      }
    }

    if (command.type === 'remove-workspace') {
      if (typeof workspace?.removeWorkspace !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await workspace.removeWorkspace(command.path)
      } catch {
        return { ok: false, error: 'workspace-failed' }
      }
    }

    if (command.type === 'choose-workspace') {
      if (typeof workspace?.chooseWorkspace !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return await workspace.chooseWorkspace()
      } catch {
        return { ok: false, error: 'workspace-failed' }
      }
    }

    if (command.type === 'approve-op') {
      if (typeof approval?.approve !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return command.scope
          ? approval.approve(command.id, { scope: command.scope })
          : approval.approve(command.id)
      } catch {
        return { ok: false, error: 'approval-failed' }
      }
    }

    if (command.type === 'deny-op') {
      if (typeof approval?.deny !== 'function') {
        return { ok: false, error: 'not-implemented' }
      }
      try {
        return approval.deny(command.id)
      } catch {
        return { ok: false, error: 'approval-failed' }
      }
    }

    return { ok: false, error: 'not-implemented' }
  }
}
