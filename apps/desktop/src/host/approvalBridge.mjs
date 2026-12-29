/**
 * Intercept gateway `/ws` `outbound.permission_request` frames, run the S5
 * approval engine, and inject `inbound.permission_response` (design §7, S6).
 * The execution host owns the agent permission mode. Only outstanding human
 * decisions go to chat; the wire must never be able to raise privileges.
 */

import { normalizeDesktopPermissionMode } from './desktopGatewayProfile.mjs'
import {
  HIGH_RISK_APPROVAL_REASONS, classifyDestructiveOp, isComputerApprovalInput, isComputerTool,
} from './workspace/approval.mjs'

// limit-registered: desktop.host.recent_permission_routes
const MAX_RECENT_PERMISSION_ROUTES = 512
const COMPUTER_BYPASSABLE_REASONS = new Set(['computer-access', 'computer-capture', 'computer-risk'])

export const PASSTHROUGH_WEB_UI_TOOLS = Object.freeze(['AskUserQuestion'])

export const APPROVAL_RISK_DESCRIPTIONS = Object.freeze({
  'computer-access': '授权仅限本次对话。使用电脑前，请收起不想分享的内容。',
  'computer-capture': '当前窗口的画面会发送给本次对话的模型，可能包含私人信息。',
  'computer-critical': '此操作可能对外发送内容或造成不可撤销的更改，请先核对目标。',
  'computer-risk': '此操作会使用电脑的鼠标或键盘，请先核对目标。',
  'workspace-escape': '目标路径位于已授权文件夹之外',
  'sensitive-credential': '涉及敏感配置、密钥或凭据文件',
  'system-disk': '涉及系统目录、磁盘根目录或用户主目录',
  'rm-rf': '将递归删除文件或目录，删除后无法恢复',
  'delete-directory': '将删除目录及其中内容，操作不可撤销',
  'git-reset-hard': '将重置或清理 Git 工作区，未提交改动会丢失',
  'git-push-force': '将强制覆盖远程 Git 分支历史',
  format: '涉及磁盘格式化等高危系统操作',
  'destructive-shell': '包含高危或不可逆的终端命令',
  'platform-approval': '此操作需要你本人确认',
  unknown: '需要你确认后才能执行此本机操作',
})

export function describeApprovalRisk(reason) {
  const key = typeof reason === 'string' ? reason.trim().toLowerCase() : ''
  return APPROVAL_RISK_DESCRIPTIONS[key] || APPROVAL_RISK_DESCRIPTIONS.unknown
}

function compactText(value, maxLen = 120) {
  const single = String(value || '').replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  return `${single.slice(0, maxLen - 1)}…`
}

export function summarizeApprovalAction({ toolName = '', path = '', command = '', url = '' } = {}) {
  const lower = String(toolName || '').trim().toLowerCase()
  const target = String(path || '').trim()
  const cmd = compactText(command)
  const href = String(url || '').trim()
  if (lower === 'write') return target ? `写入文件：${target}` : '写入文件'
  if (lower === 'edit' || lower === 'multiedit' || lower === 'notebookedit') {
    return target ? `修改文件：${target}` : '修改文件'
  }
  if (lower === 'read') return target ? `读取文件：${target}` : '读取文件'
  if (lower === 'bash' || lower === 'shell' || (!lower && cmd)) {
    return cmd ? `执行命令：${cmd}` : '执行终端命令'
  }
  if (lower === 'webfetch') return href ? `访问网络：${href}` : '发起网络请求'
  if (cmd) return `执行命令：${cmd}`
  if (target) return `${toolName || '本机操作'}：${target}`
  return `执行操作：${toolName || '未知工具'}`
}

function isPassthroughTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false
  const lower = toolName.trim().toLowerCase()
  return PASSTHROUGH_WEB_UI_TOOLS.some((name) => name.toLowerCase() === lower)
}

function asText(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (typeof value === 'string') return value
  return ''
}

export function parseGatewayWsJson(data) {
  const text = asText(data).trim()
  if (!text || (text[0] !== '{' && text[0] !== '[')) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function permissionRequestFromFrame(frame) {
  if (!frame || typeof frame !== 'object') return null
  if (frame.type !== 'outbound.permission_request') return null
  const requestId = typeof frame.requestId === 'string' ? frame.requestId : ''
  if (!requestId) return null
  return {
    requestId,
    ...(Number.isFinite(frame.expiresAt) ? { expiresAt: frame.expiresAt } : {}),
    toolName: typeof frame.toolName === 'string' ? frame.toolName : '',
    toolUseId: typeof frame.toolUseId === 'string' ? frame.toolUseId : '',
    input: frame.inputJson && typeof frame.inputJson === 'object' ? frame.inputJson : {},
    channel: typeof frame.channel === 'string' ? frame.channel : 'webchat',
    peer: frame.peer && typeof frame.peer === 'object' ? frame.peer : { kind: 'webchat', id: 'desktop' },
    agentId: typeof frame.agentId === 'string' ? frame.agentId : 'main',
  }
}

export function buildPermissionResponse(request, { approved, message } = {}) {
  return {
    type: 'inbound.permission_response',
    channel: request.channel,
    peer: request.peer,
    agentId: request.agentId,
    requestId: request.requestId,
    behavior: approved === true ? 'allow' : 'deny',
    ...(typeof message === 'string' && message ? { message } : {}),
  }
}

function normalizeRootList(roots, fallbackRoot) {
  const out = []
  if (Array.isArray(roots)) {
    for (const r of roots) {
      if (typeof r === 'string' && r.trim().length > 0 && !out.includes(r.trim())) {
        out.push(r.trim())
      }
    }
  }
  if (typeof fallbackRoot === 'string' && fallbackRoot.trim().length > 0) {
    const trimmed = fallbackRoot.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function extractTargetPath(input = {}) {
  if (typeof input.path === 'string' && input.path) return input.path
  if (typeof input.file_path === 'string' && input.file_path) return input.file_path
  if (typeof input.notebook_path === 'string' && input.notebook_path) return input.notebook_path
  if (typeof input.target === 'string' && input.target) return input.target
  if (typeof input.directory === 'string' && input.directory) return input.directory
  if (typeof input.dir === 'string' && input.dir) return input.dir
  return ''
}

export function isSessionTrustEligible(classified, workspaceRoots = []) {
  return (
    Array.isArray(workspaceRoots) &&
    workspaceRoots.length > 0 &&
    classified?.needsApproval === true &&
    !HIGH_RISK_APPROVAL_REASONS.has(classified.reason)
  )
}

export function classifyPermissionFrame(request, { workspaceRoot, workspaceRoots } = {}) {
  if (isPassthroughTool(request?.toolName)) {
    return {
      needsApproval: false,
      reason: 'passthrough-web-ui',
      readOnly: false,
      passthrough: true,
    }
  }
  const input = request.input || {}
  if (isComputerTool(request.toolName)) {
    // The dispatcher never forwards raw commands, typed text, screenshots or
    // arbitrary arguments to the approval UI. Reject malformed frames outright.
    return classifyDestructiveOp({ kind: request.toolName, detail: input })
  }
  // Broker policy explicitly demanded a human. This is not an ordinary
  // DesktopNodeToolHost tool prompt, even if its payload looks read-only.
  if (input._approvalId || input._approvalReason) {
    return { needsApproval: true, reason: 'platform-approval', readOnly: false }
  }
  const command = typeof input.command === 'string' ? input.command : ''
  const target = extractTargetPath(input)
  // Security invariant (fail-closed): workspaceRoots MUST come exclusively from the
  // host-authoritative options argument — NEVER from request body or tool inputJson.
  const effectiveWorkspaceRoots = normalizeRootList(workspaceRoots, workspaceRoot)
  const effectiveWorkspaceRoot = effectiveWorkspaceRoots[0]
  return classifyDestructiveOp({
    kind: request.toolName,
    command,
    detail: {
      path: target,
      ...(typeof input.pattern === 'string' && input.pattern ? { pattern: input.pattern } : {}),
      command,
      toolName: request.toolName,
      method: input.method,
      ...(effectiveWorkspaceRoot ? { workspaceRoot: effectiveWorkspaceRoot } : {}),
      ...(effectiveWorkspaceRoots.length > 0 ? { workspaceRoots: effectiveWorkspaceRoots } : {}),
    },
  })
}

function sameRequest(previous, request) {
  return previous.channel === request.channel && previous.peer.id === request.peer.id &&
    previous.toolName === request.toolName && previous.toolUseId === request.toolUseId &&
    (!isComputerTool(request.toolName) || (previous.agentId === request.agentId &&
      isComputerApprovalInput(request.input) && previous.input.computerReason === request.input.computerReason &&
      previous.input.summary === request.input.summary))
}

export function createApprovalBridge({
  approval,
  classify = classifyPermissionFrame,
  workspaceRoot = '',
  workspaceRoots = [],
  allowRemoteApproval = false,
  permissionMode,
  onRemoteResolved,
  audit = () => {},
} = {}) {
  let currentWorkspaceRoots = normalizeRootList(workspaceRoots, workspaceRoot)
  let remoteApprovalSetting = allowRemoteApproval
  let agentMode = normalizeDesktopPermissionMode(permissionMode)
  const sessionTrustedKeys = new Set()
  const activePendingByRequestId = new Map()
  // Suppress orphan settlements for private/automatic decisions. The web
  // reducer otherwise retains them indefinitely waiting for a matching card.
  // Only ids and visibility survive a replay, never arguments or grants.
  const recentRoutes = new Map()
  function rememberRoute(requestId, shared, settled) {
    recentRoutes.set(requestId, { shared, settled })
    if (recentRoutes.size > MAX_RECENT_PERMISSION_ROUTES) recentRoutes.delete(recentRoutes.keys().next().value)
  }

  function isRemoteApprovalAllowed() {
    if (typeof remoteApprovalSetting === 'function') {
      try {
        return remoteApprovalSetting() === true
      } catch {
        return false
      }
    }
    return remoteApprovalSetting === true
  }

  function effectiveWorkspaceRootsFor() {
    return currentWorkspaceRoots.slice()
  }

  function pruneSessionTrust() {
    if (sessionTrustedKeys.size === 0) return
    const valid = new Set(currentWorkspaceRoots)
    for (const key of [...sessionTrustedKeys]) {
      const sepIdx = key.lastIndexOf('\0')
      const root = sepIdx >= 0 ? key.slice(sepIdx + 1) : ''
      if (!valid.has(root)) sessionTrustedKeys.delete(key)
    }
  }

  function sessionTrustKey(request, roots) {
    const channel = typeof request?.channel === 'string' && request.channel ? request.channel : 'webchat'
    const peerId = typeof request?.peer?.id === 'string' && request.peer.id ? request.peer.id : 'desktop'
    const root = roots[0] || ''
    return `${channel}\0${peerId}\0${root}`
  }

  function classifyWithWorkspace(request) {
    const roots = effectiveWorkspaceRootsFor()
    const root = roots[0] || ''
    // Strip any untrusted workspaceRoot(s) that might have been attached to request body.
    const {
      workspaceRoot: _ignoredWorkspaceRoot,
      workspaceRoots: _ignoredWorkspaceRoots,
      ...sanitized
    } = request && typeof request === 'object' ? request : {}
    const result = classify(sanitized, roots.length > 0 ? { workspaceRoot: root, workspaceRoots: roots } : undefined)
    if (isComputerTool(request.toolName)) {
      return agentMode === 'bypassPermissions' && COMPUTER_BYPASSABLE_REASONS.has(result.reason)
        ? { ...result, needsApproval: false, reason: agentMode }
        : result
    }
    // Existing workspace/credential and destructive-operation guards stay above
    // agent grants. Never grant a plan, unknown tool or broker decision just
    // because some other operation in the same chat was granted.
    if (!canGrantAgentRequest(request, result, roots)) return result
    if (agentMode === 'bypassPermissions') {
      return { ...result, needsApproval: false, reason: agentMode }
    }
    if (sessionTrustedKeys.has(sessionTrustKey(request, roots))) {
      return { ...result, needsApproval: false, reason: 'session-approved' }
    }
    return result
  }

  function canGrantAgentRequest(request, result, roots) {
    return isSessionTrustEligible(result, roots) &&
      result.reason === 'unknown' &&
      /^(bash|shell)$/i.test(request?.toolName) &&
      typeof request.input?.command === 'string' && request.input.command.trim().length > 0
  }

  async function handleRequest(request, preclassified, delivery) {
    const classified = preclassified || classifyWithWorkspace(request)
    const computer = isComputerTool(request.toolName)
    const roots = computer ? [] : effectiveWorkspaceRootsFor()
    const root = roots[0] || ''
    const trustKey = roots.length > 0 ? sessionTrustKey(request, roots) : ''
    const canTrustSession = canGrantAgentRequest(request, classified, roots)

    audit({
      event: classified.reason === 'session-approved' ? 'permission_session_auto_allowed' : 'permission_request',
      requestId: request.requestId,
      toolName: request.toolName,
      needsApproval: classified.needsApproval,
      reason: classified.reason,
      readOnly: classified.readOnly === true,
      ...(root ? { workspaceRoot: root } : {}),
      ...(roots.length > 0 ? { workspaceRoots: roots } : {}),
    })
    if (classified.reason === 'computer-invalid') {
      return {
        cancelled: false,
        response: buildPermissionResponse(request, { approved: false, message: '电脑操作请求无效，请重新发起' }),
      }
    }
    if (classified.needsApproval === false) {
      return {
        cancelled: false,
        response: buildPermissionResponse(request, {
          approved: true,
          message: classified.reason || (classified.readOnly === true ? 'read-only' : 'allowed'),
        }),
      }
    }
    if (!approval || typeof approval.requestApproval !== 'function') {
      return {
        cancelled: false,
        response: buildPermissionResponse(request, { approved: false, message: 'no-approval-controller' }),
      }
    }
    const targetPath = extractTargetPath(request.input || {})
    const command = typeof request.input?.command === 'string' ? request.input.command : ''
    const url = typeof request.input?.url === 'string' ? request.input.url : ''
    const summary = computer ? request.input.summary.trim() : summarizeApprovalAction({
      toolName: request.toolName,
      path: targetPath,
      command,
      url,
    })
    const riskReason = describeApprovalRisk(classified.reason)
    const remoteAllowed = isRemoteApprovalAllowed()
    let registeredOpId = null
    try {
      const outcome = await approval.requestApproval({
        kind: classified.reason,
        expiresAt: request.expiresAt,
        command: request.input?.command,
        onCreated: (created) => {
          registeredOpId = created?.id || null
          if (registeredOpId) {
            activePendingByRequestId.set(request.requestId, {
              opId: registeredOpId,
              deadlineAt: created.deadlineAt,
              request,
              delivery,
              remoteAllowed,
            })
          }
        },
        detail: {
          ...(targetPath ? { path: targetPath } : {}),
          toolName: request.toolName,
          ...(command ? { command } : {}),
          summary,
          riskReason,
          canTrustSession,
          remoteAllowed,
          channel: request.channel,
          peerId: typeof request.peer?.id === 'string' ? request.peer.id : '',
          requestId: request.requestId,
          ...(root ? { workspaceRoot: root } : {}),
          ...(roots.length > 0 ? { workspaceRoots: roots } : {}),
        },
      })
      if (outcome?.cancelled === true) {
        return { cancelled: true, response: null }
      }
      if (outcome?.approved === true && outcome?.scope === 'session' && canTrustSession && trustKey) {
        sessionTrustedKeys.add(trustKey)
        audit({
          event: 'permission_session_trusted',
          requestId: request.requestId,
          workspaceRoot: root,
        })
      }
      return {
        cancelled: false,
        response: buildPermissionResponse(request, {
          approved: outcome?.approved === true,
          message: outcome?.reason || (outcome?.approved ? 'approved' : 'denied'),
        }),
      }
    } finally {
      const current = activePendingByRequestId.get(request.requestId)
      if (current && (!registeredOpId || current.opId === registeredOpId)) {
        activePendingByRequestId.delete(request.requestId)
      }
    }
  }

  // Mux forwarding must decide synchronously; the human response may take
  // minutes. Classify only once and share the controller's actual deadline.
  function dispatchOutbound(data, { sendJson } = {}) {
    const frame = parseGatewayWsJson(data)
    const request = permissionRequestFromFrame(frame)
    const pending = activePendingByRequestId.get(frame?.requestId)
    if (!request) {
      if (frame?.type === 'outbound.permission_settled' && frame.requestId) {
        if (pending) {
          activePendingByRequestId.delete(frame.requestId)
          approval?.cancel?.(pending.opId, 'settled')
          onRemoteResolved?.({ id: pending.opId, requestId: frame.requestId, behavior: frame.behavior })
        }
        const shared = recentRoutes.get(frame.requestId)?.shared ?? pending?.remoteAllowed ?? true
        rememberRoute(frame.requestId, shared, true)
        return { intercepted: false, frame, forward: shared }
      }
      return { intercepted: false, frame, forward: true }
    }
    if (recentRoutes.get(request.requestId)?.settled) {
      return { intercepted: true, frame, request, response: null, forward: false }
    }
    // Reconnect: never restart the timer or let a mode switch retroactively
    // approve a prompt. Route the original answer over the fresh connection.
    if (pending) {
      const same = sameRequest(pending.request, request)
      if (same && typeof sendJson === 'function') pending.delivery.sendJson = sendJson
      frame.expiresAt = pending.deadlineAt
      return {
        intercepted: true, frame, request, response: null,
        forward: same && pending.remoteAllowed && isRemoteApprovalAllowed(),
      }
    }
    const classified = classifyWithWorkspace(request)
    if (classified.passthrough === true) {
      audit({
        event: 'permission_passthrough',
        requestId: request.requestId,
        toolName: request.toolName,
        reason: classified.reason,
      })
      return { intercepted: false, frame, request, classified, forward: true }
    }
    const delivery = { sendJson }
    const completion = handleRequest(request, classified, delivery).then(({ cancelled, response }) => {
      if (cancelled) return { cancelled: true, response: null }
      if (typeof delivery.sendJson === 'function') delivery.sendJson(response)
      return { response }
    })
    const queued = activePendingByRequestId.get(request.requestId)
    if (queued) frame.expiresAt = queued.deadlineAt
    const forward = queued?.remoteAllowed === true
    rememberRoute(request.requestId, forward, false)
    return { intercepted: true, frame, request, classified, forward, completion }
  }

  return {
    classify: classifyWithWorkspace,
    setWorkspaceRoot(root) {
      currentWorkspaceRoots = normalizeRootList([], root)
      pruneSessionTrust()
    },
    getWorkspaceRoot() {
      return currentWorkspaceRoots[0] || ''
    },
    setWorkspaceRoots(roots) {
      currentWorkspaceRoots = normalizeRootList(roots, '')
      pruneSessionTrust()
    },
    getWorkspaceRoots() {
      return currentWorkspaceRoots.slice()
    },
    setPermissionMode(value) {
      const next = normalizeDesktopPermissionMode(value)
      if (agentMode !== next) sessionTrustedKeys.clear()
      agentMode = next
    },
    setRemoteApprovalAllowed(allowed) {
      remoteApprovalSetting = typeof allowed === 'function' ? allowed : allowed === true
      if (!isRemoteApprovalAllowed()) {
        for (const pending of activePendingByRequestId.values()) pending.remoteAllowed = false
      }
    },
    isRemoteApprovalAllowed,
    clearSessionApprovals() {
      sessionTrustedKeys.clear()
    },
    hasSessionTrust(request) {
      const roots = effectiveWorkspaceRootsFor()
      if (roots.length === 0) return false
      return sessionTrustedKeys.has(sessionTrustKey(request, roots))
    },
    parseGatewayWsJson,
    permissionRequestFromFrame,
    buildPermissionResponse,
    shouldForwardOutbound(data, isBinary) {
      return shouldForwardGatewayFrame(data, isBinary, classifyWithWorkspace, {
        allowRemoteApproval: isRemoteApprovalAllowed(),
        activePendingByRequestId, recentRoutes,
      })
    },
    inspectInbound(data) {
      const frame = parseGatewayWsJson(data)
      if (!frame || typeof frame !== 'object' || frame.type !== 'inbound.permission_response') {
        return true
      }
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : ''
      if (!requestId) return true
      const pending = activePendingByRequestId.get(requestId)
      if (!pending) return true
      if (pending.remoteAllowed !== true || !isRemoteApprovalAllowed() || Date.now() >= pending.deadlineAt ||
          (frame.channel && frame.channel !== pending.request.channel) ||
          (frame.peer && frame.peer.id !== pending.request.peer.id) ||
          (frame.behavior !== 'allow' && frame.behavior !== 'deny')) {
        audit({
          event: 'permission_remote_response_blocked',
          requestId,
        })
        return false
      }
      activePendingByRequestId.delete(requestId)
      approval?.cancel?.(pending.opId, 'resolved-remotely')
      audit({
        event: 'permission_resolved_remotely',
        requestId,
        id: pending.opId,
        behavior: frame.behavior,
      })
      try {
        onRemoteResolved?.({
          id: pending.opId,
          requestId,
          behavior: frame.behavior,
        })
      } catch {
        /* callback must not break inbound forwarding */
      }
      return true
    },
    dispatchOutbound,
    async inspectOutbound(data, options) {
      const { completion, ...decision } = dispatchOutbound(data, options)
      return { ...decision, ...await completion }
    },
  }
}

/**
 * Do not expose auto-resolved or local-only approvals to the product tunnel.
 * User-input tools are always rendered by chat; remote decisions are opt-in.
 */
export function shouldForwardGatewayFrame(
  data,
  isBinary,
  classify = classifyPermissionFrame,
  { allowRemoteApproval = false, activePendingByRequestId, recentRoutes } = {},
) {
  if (isBinary) return true
  const frame = parseGatewayWsJson(data)
  const route = recentRoutes?.get(frame?.requestId)
  if (frame?.type === 'outbound.permission_settled') return route?.shared ?? true
  const request = permissionRequestFromFrame(frame)
  if (!request) return true
  if (route?.settled) return false
  const pending = activePendingByRequestId?.get(request.requestId)
  if (pending) return sameRequest(pending.request, request) && pending.remoteAllowed === true && allowRemoteApproval === true
  const classified = classify(request)
  if (classified?.passthrough === true) return true
  return classified.reason !== 'computer-invalid' && classified.needsApproval === true && allowRemoteApproval === true
}
