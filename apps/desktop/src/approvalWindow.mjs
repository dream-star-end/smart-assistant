import { APPROVAL_TIMEOUT_MS } from './host/workspace/approval.mjs'

export const APPROVAL_PENDING_CHANNEL = 'approval:pending'

const TOOL_INTENT_LABELS = Object.freeze({
  write: '写入文件',
  write_file: '写入文件',
  'file-write': '写入文件',
  edit: '修改文件',
  edit_file: '修改文件',
  multiedit: '批量修改文件',
  'file-edit': '修改文件',
  delete: '删除文件',
  delete_file: '删除文件',
  'rm-rf': '删除文件或文件夹',
  bash: '执行本机命令',
  shell: '执行本机命令',
  run_command: '执行本机命令',
  'git-push': '推送代码到远程仓库',
  read: '读取文件',
  read_file: '读取文件',
})

const RISK_REASON_LABELS = Object.freeze({
  'workspace-escape': '目标位置在已授权文件夹之外',
  'sensitive-credential': '涉及账号凭证或密钥等敏感文件',
  'system-disk': '涉及系统目录或整块磁盘范围',
  'destructive-shell': '该命令可能删除或覆盖本机数据，操作后无法撤销',
  unknown: '该操作可能修改本机文件或系统状态',
})

function humanizeRiskReason(reason, kind) {
  const raw = String(reason || '').trim()
  if (raw) {
    return RISK_REASON_LABELS[raw.toLowerCase()] || raw
  }
  const lowerKind = String(kind || '').trim().toLowerCase()
  if (lowerKind === 'rm-rf') return '删除操作无法撤销，请确认目标路径无误'
  if (lowerKind === 'git-push') return '将把本地修改推送至远程仓库'
  return ''
}

function resolveApprovalIntent(summary = {}) {
  const explicit = String(summary.summary || '').trim()
  if (explicit) return explicit
  const toolKey = String(summary.tool || '').trim().toLowerCase()
  const kindKey = String(summary.kind || '').trim().toLowerCase()
  const base = TOOL_INTENT_LABELS[toolKey] || TOOL_INTENT_LABELS[kindKey] || '执行本机操作'
  const targetPath = String(summary.path || '').trim()
  if (targetPath && (base.includes('文件') || base.includes('目录'))) {
    return `${base}：${targetPath}`
  }
  return base
}

export function formatApprovalDetail(summary = {}) {
  const lines = []
  const intent = resolveApprovalIntent(summary)
  lines.push(`操作意图：${intent}`)
  const targetPath = String(summary.path || '').trim()
  if (targetPath && !intent.includes(targetPath)) {
    lines.push(`目标文件：${targetPath}`)
  }
  const command = String(summary.command || '').trim()
  if (command && !intent.includes(command)) {
    lines.push(`执行命令：${command}`)
  }
  const workspaceRoot = String(summary.workspaceRoot || '').trim()
  if (workspaceRoot) {
    lines.push(`工作文件夹：${workspaceRoot}`)
  }
  const risk = humanizeRiskReason(summary.riskReason, summary.kind)
  if (risk) {
    lines.push(`风险原因：${risk}`)
  }
  return lines.join('\n')
}

export function summarizeApprovalRequest(info = {}) {
  const detail = info.detail && typeof info.detail === 'object' ? info.detail : {}
  return {
    tool: String(detail.toolName || info.kind || ''),
    kind: String(info.kind || ''),
    command: String(info.command || detail.command || ''),
    path: String(detail.path || info.path || ''),
    summary: String(detail.summary || info.summary || ''),
    riskReason: String(detail.riskReason || info.riskReason || ''),
    workspaceRoot: String(detail.workspaceRoot || ''),
    canTrustSession: detail.canTrustSession === true,
  }
}

/**
 * Present the approval window without hiding behind a maximized main window.
 * - If Clarvy's main window is currently focused in the foreground, bring the approval
 *   window to the front and focus it so it is never buried behind the main window.
 * - If the user is working in another app, show it without stealing keyboard focus and
 *   cue via taskbar flash / dock bounce.
 */
export function presentApprovalWindow(
  win,
  { mainWindow = null, platform = typeof process !== 'undefined' ? process.platform : '', app = null } = {},
) {
  if (!win || win.isDestroyed?.()) return { mode: 'skipped' }
  const mainFocused = Boolean(
    mainWindow &&
      !mainWindow.isDestroyed?.() &&
      typeof mainWindow.isFocused === 'function' &&
      mainWindow.isFocused() === true,
  )
  if (mainFocused) {
    if (win.isMinimized?.()) win.restore?.()
    if (typeof win.show === 'function') win.show()
    if (typeof win.moveTop === 'function') win.moveTop()
    if (typeof win.focus === 'function') win.focus()
    return { mode: 'foreground' }
  }
  if (!win.isVisible?.()) {
    if (typeof win.showInactive === 'function') win.showInactive()
  }
  if (typeof win.moveTop === 'function') win.moveTop()
  if (platform === 'win32') {
    win.flashFrame?.(true)
    if (mainWindow && !mainWindow.isDestroyed?.()) mainWindow.flashFrame?.(true)
  } else if (platform === 'darwin') {
    app?.dock?.bounce?.('informational')
  }
  return { mode: 'inactive' }
}

export function buildApprovalPendingPayload(info = {}, { now = () => Date.now(), timeoutMs = APPROVAL_TIMEOUT_MS } = {}) {
  const opId = typeof info.id === 'string' ? info.id : ''
  if (!opId) return null
  const summary = summarizeApprovalRequest(info)
  const deadlineAt = typeof info.deadlineAt === 'number' ? info.deadlineAt : now() + timeoutMs
  return {
    opId,
    remote: info.detail?.remoteAllowed === true,
    sessionId: info.detail?.channel === 'webchat' && typeof info.detail?.peerId === 'string'
      ? info.detail.peerId : null,
    summary,
    deadlineAt,
    detailText: formatApprovalDetail(summary),
  }
}

export function createPendingApprovalStore({
  now = () => Date.now(),
  timeoutMs = APPROVAL_TIMEOUT_MS,
} = {}) {
  const pending = new Map()

  function expire(opId, at = now()) {
    const item = pending.get(opId)
    if (!item) return null
    if (at >= item.deadlineAt) {
      pending.delete(opId)
      return null
    }
    return item
  }

  return {
    add(info) {
      const payload = buildApprovalPendingPayload(info, { now, timeoutMs })
      if (!payload) return null
      pending.set(payload.opId, payload)
      return payload
    },
    has(opId) {
      if (typeof opId !== 'string' || opId.length === 0) return false
      return Boolean(expire(opId))
    },
    take(opId) {
      if (typeof opId !== 'string' || opId.length === 0) return null
      const item = expire(opId)
      if (!item) return null
      pending.delete(opId)
      return item
    },
    resolve(opId, allow) {
      const item = this.take(opId)
      if (!item) return { ok: false, error: 'unknown-op', approved: false }
      return { ok: true, approved: allow === true, id: opId }
    },
    list() {
      const result = []
      const at = now()
      for (const opId of [...pending.keys()]) {
        const item = expire(opId, at)
        if (item) {
          result.push({
            opId: item.opId,
            remote: item.remote,
            sessionId: item.sessionId,
            summary: { ...item.summary },
            deadlineAt: item.deadlineAt,
            detailText: item.detailText,
          })
        }
      }
      return result
    },
    get size() {
      let count = 0
      const at = now()
      for (const opId of [...pending.keys()]) {
        if (expire(opId, at)) count += 1
      }
      return count
    },
  }
}
