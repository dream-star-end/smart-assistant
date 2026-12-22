'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

const LOCAL_HOST_CHANNEL = 'clarvy:local-host'
const LOCAL_STATUS_CHANNEL = 'clarvy:local-status'
const COMMAND_TYPES = new Set([
  'approve-op',
  'choose-workspace',
  'connect-local',
  'copy-diagnostics',
  'deny-op',
  'fallback-cloud',
  'get-status',
  'rebind-device',
  'relocate-workspace',
  'remove-workspace',
  'set-remote-access',
  'set-workspace',
  'start-enroll',
])
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_PATH_LENGTH = 4096

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalizeCommand(value) {
  if (!isPlainRecord(value) || !COMMAND_TYPES.has(value.type)) return null
  const keys = Object.keys(value)

  if (value.type === 'set-workspace' || value.type === 'remove-workspace' || value.type === 'relocate-workspace') {
    if (
      keys.length !== 2 ||
      typeof value.path !== 'string' ||
      value.path.length < 1 ||
      value.path.length > MAX_PATH_LENGTH
    ) {
      return null
    }
    return Object.freeze({ type: value.type, path: value.path })
  }

  if (value.type === 'set-remote-access') {
    if (keys.length !== 2 || typeof value.enabled !== 'boolean') return null
    return Object.freeze({ type: 'set-remote-access', enabled: value.enabled })
  }

  if (value.type === 'approve-op' || value.type === 'deny-op') {
    if (typeof value.id !== 'string' || !OPAQUE_ID.test(value.id)) return null
    if (keys.length === 2) return Object.freeze({ type: value.type, id: value.id })
    if (
      value.type === 'approve-op' &&
      keys.length === 3 &&
      (value.scope === 'once' || value.scope === 'session')
    ) {
      return Object.freeze({ type: value.type, id: value.id, scope: value.scope })
    }
    return null
  }

  if (keys.length !== 1) return null
  return Object.freeze({ type: value.type })
}

function freezeClone(value, depth = 0) {
  if (depth > 8) return null
  if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) return value
  if (typeof value !== 'object') return null
  if (Array.isArray(value)) {
    return Object.freeze(value.slice(0, 100).map((entry) => freezeClone(entry, depth + 1)))
  }
  if (!isPlainRecord(value)) return null
  const result = Object.create(null)
  for (const [key, entry] of Object.entries(value).slice(0, 100)) {
    result[key] = freezeClone(entry, depth + 1)
  }
  return Object.freeze(result)
}

const APPROVAL_PENDING_CHANNEL = 'approval:pending'

const api = Object.freeze({
  invoke(payload) {
    const normalized = normalizeCommand(payload)
    if (!normalized) throw new TypeError('Unsupported Clarvy local-host command')
    return ipcRenderer.invoke(LOCAL_HOST_CHANNEL, normalized)
  },
  getPathForFile(file) {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const resolved = webUtils.getPathForFile(file)
        return typeof resolved === 'string' ? resolved : ''
      }
    } catch {
      /* ignore invalid file object */
    }
    return typeof file?.path === 'string' ? file.path : ''
  },
  onApprovalPending(listener) {
    if (typeof listener !== 'function') return () => {}
    const wrapped = (_event, payload) => {
      if (!payload || typeof payload !== 'object') return
      if (typeof payload.opId !== 'string' || payload.opId.length === 0) return
      const summary = payload.summary && typeof payload.summary === 'object' ? payload.summary : {}
      listener(
        Object.freeze({
          opId: payload.opId,
          summary: Object.freeze({
            tool: typeof summary.tool === 'string' ? summary.tool : '',
            kind: typeof summary.kind === 'string' ? summary.kind : '',
            command: typeof summary.command === 'string' ? summary.command : '',
            path: typeof summary.path === 'string' ? summary.path : '',
            summary: typeof summary.summary === 'string' ? summary.summary : '',
            riskReason: typeof summary.riskReason === 'string' ? summary.riskReason : '',
            workspaceRoot: typeof summary.workspaceRoot === 'string' ? summary.workspaceRoot : '',
            canTrustSession: summary.canTrustSession === true,
          }),
          deadlineAt: typeof payload.deadlineAt === 'number' ? payload.deadlineAt : 0,
        }),
      )
    }
    ipcRenderer.on(APPROVAL_PENDING_CHANNEL, wrapped)
    return () => ipcRenderer.removeListener(APPROVAL_PENDING_CHANNEL, wrapped)
  },
  onStatusChange(listener) {
    if (typeof listener !== 'function') return () => {}
    const wrapped = (_event, payload) => {
      if (!isPlainRecord(payload)) return
      listener(freezeClone(payload))
    }
    ipcRenderer.on(LOCAL_STATUS_CHANNEL, wrapped)
    return () => ipcRenderer.removeListener(LOCAL_STATUS_CHANNEL, wrapped)
  },
})

contextBridge.exposeInMainWorld('clarvyLocalHost', api)
