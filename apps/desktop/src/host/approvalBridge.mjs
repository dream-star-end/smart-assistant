/**
 * Intercept gateway `/ws` `outbound.permission_request` frames, run the S5
 * approval engine, and inject `inbound.permission_response` (design §7, S6).
 * Only read-only whitelist auto-allows; everything else goes through
 * requestApproval (default deny, 120s timeout deny).
 */

import { HIGH_RISK_APPROVAL_REASONS, classifyDestructiveOp } from './workspace/approval.mjs'

export const PASSTHROUGH_WEB_UI_TOOLS = Object.freeze(['AskUserQuestion'])

export const APPROVAL_RISK_DESCRIPTIONS = Object.freeze({
  'workspace-escape': '目标路径位于已授权文件夹之外',
  'sensitive-credential': '涉及敏感配置、密钥或凭据文件',
  'system-disk': '涉及系统目录、磁盘根目录或用户主目录',
  'rm-rf': '将递归删除文件或目录，删除后无法恢复',
  'delete-directory': '将删除目录及其中内容，操作不可撤销',
  'git-reset-hard': '将重置或清理 Git 工作区，未提交改动会丢失',
  'git-push-force': '将强制覆盖远程 Git 分支历史',
  format: '涉及磁盘格式化等高危系统操作',
  'destructive-shell': '包含高危或不可逆的终端命令',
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

export function createApprovalBridge({
  approval,
  classify = classifyPermissionFrame,
  workspaceRoot = '',
  workspaceRoots = [],
  allowRemoteApproval = false,
  onRemoteResolved,
  audit = () => {},
} = {}) {
  let currentWorkspaceRoots = normalizeRootList(workspaceRoots, workspaceRoot)
  let remoteApprovalSetting = allowRemoteApproval
  const sessionTrustedKeys = new Set()
  const activePendingByRequestId = new Map()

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
    return classify(sanitized, roots.length > 0 ? { workspaceRoot: root, workspaceRoots: roots } : undefined)
  }

  async function handleRequest(request, preclassified) {
    const classified = preclassified || classifyWithWorkspace(request)
    const roots = effectiveWorkspaceRootsFor()
    const root = roots[0] || ''
    const trustKey = roots.length > 0 ? sessionTrustKey(request, roots) : ''
    const canTrustSession = isSessionTrustEligible(classified, roots)

    audit({
      event: 'permission_request',
      requestId: request.requestId,
      toolName: request.toolName,
      needsApproval: classified.needsApproval,
      reason: classified.reason,
      readOnly: classified.readOnly === true,
      ...(root ? { workspaceRoot: root } : {}),
      ...(roots.length > 0 ? { workspaceRoots: roots } : {}),
    })
    if (classified.needsApproval === false) {
      return {
        cancelled: false,
        response: buildPermissionResponse(request, {
          approved: true,
          message: classified.reason || (classified.readOnly === true ? 'read-only' : 'allowed'),
        }),
      }
    }
    if (canTrustSession && trustKey && sessionTrustedKeys.has(trustKey)) {
      audit({
        event: 'permission_session_auto_allowed',
        requestId: request.requestId,
        toolName: request.toolName,
        workspaceRoot: root,
      })
      return {
        cancelled: false,
        response: buildPermissionResponse(request, {
          approved: true,
          message: 'session-approved',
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
    const summary = summarizeApprovalAction({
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
        command: request.input?.command,
        onCreated: (created) => {
          registeredOpId = created?.id || null
          if (registeredOpId) {
            activePendingByRequestId.set(request.requestId, {
              opId: registeredOpId,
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
    setRemoteApprovalAllowed(allowed) {
      remoteApprovalSetting = typeof allowed === 'function' ? allowed : allowed === true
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
      })
    },
    inspectInbound(data, isBinary) {
      if (isBinary) return true
      const frame = parseGatewayWsJson(data)
      if (!frame || typeof frame !== 'object' || frame.type !== 'inbound.permission_response') {
        return true
      }
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : ''
      if (!requestId) return true
      const pending = activePendingByRequestId.get(requestId)
      if (!pending) return true
      if (pending.remoteAllowed !== true) {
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
    async inspectOutbound(data, { sendJson } = {}) {
      const frame = parseGatewayWsJson(data)
      const request = permissionRequestFromFrame(frame)
      if (!request) return { intercepted: false, frame, forward: true }
      const classified = classifyWithWorkspace(request)
      if (classified.passthrough === true) {
        audit({
          event: 'permission_passthrough',
          requestId: request.requestId,
          toolName: request.toolName,
          reason: classified.reason,
        })
        return {
          intercepted: false,
          frame,
          request,
          classified,
          forward: true,
        }
      }
      const forward = classified.needsApproval !== true || isRemoteApprovalAllowed()
      const { cancelled, response } = await handleRequest(request, classified)
      if (cancelled) {
        return {
          intercepted: true,
          cancelled: true,
          frame,
          request,
          response: null,
          classified,
          forward,
        }
      }
      if (typeof sendJson === 'function') sendJson(response)
      return {
        intercepted: true,
        frame,
        request,
        response,
        classified,
        forward,
      }
    },
  }
}

/**
 * Keep `needsApproval` `outbound.permission_request` off the product tunnel in strict local-only mode.
 * When `allowRemoteApproval` is enabled (cross-device access or non-foreground desktop), forward the
 * frame so the chat UI's plain-language PermissionCard can resolve it without 120s timeout deadlock.
 */
export function shouldForwardGatewayFrame(
  data,
  isBinary,
  classify = classifyPermissionFrame,
  { allowRemoteApproval = false } = {},
) {
  if (isBinary) return true
  const frame = parseGatewayWsJson(data)
  const request = permissionRequestFromFrame(frame)
  if (!request) return true
  const classified = classify(request)
  if (classified?.passthrough === true) return true
  if (classified.needsApproval !== true) return true
  return allowRemoteApproval === true
}
