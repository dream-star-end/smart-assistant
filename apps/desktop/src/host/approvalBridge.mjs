/**
 * Intercept gateway `/ws` `outbound.permission_request` frames, run the S5
 * approval engine, and inject `inbound.permission_response` (design §7, S6).
 * Only read-only whitelist auto-allows; everything else goes through
 * requestApproval (default deny, 120s timeout deny).
 */

import { classifyDestructiveOp } from './workspace/approval.mjs'

export const PASSTHROUGH_WEB_UI_TOOLS = Object.freeze(['AskUserQuestion'])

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

export function classifyPermissionFrame(request, { workspaceRoot } = {}) {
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
  const target = typeof input.path === 'string' ? input.path : typeof input.file_path === 'string' ? input.file_path : ''
  const effectiveWorkspaceRoot =
    (typeof input.workspaceRoot === 'string' && input.workspaceRoot) ||
    (typeof request.workspaceRoot === 'string' && request.workspaceRoot) ||
    (typeof workspaceRoot === 'string' && workspaceRoot) ||
    undefined
  return classifyDestructiveOp({
    kind: request.toolName,
    command,
    detail: {
      path: target,
      command,
      toolName: request.toolName,
      method: input.method,
      ...(effectiveWorkspaceRoot ? { workspaceRoot: effectiveWorkspaceRoot } : {}),
    },
  })
}

export function createApprovalBridge({
  approval,
  classify = classifyPermissionFrame,
  workspaceRoot = '',
  audit = () => {},
} = {}) {
  let currentWorkspaceRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : ''

  function effectiveWorkspaceRootFor(request) {
    const inputRoot = typeof request?.input?.workspaceRoot === 'string' && request.input.workspaceRoot.trim()
      ? request.input.workspaceRoot.trim()
      : ''
    const reqRoot = typeof request?.workspaceRoot === 'string' && request.workspaceRoot.trim()
      ? request.workspaceRoot.trim()
      : ''
    return inputRoot || reqRoot || currentWorkspaceRoot || ''
  }

  function classifyWithWorkspace(request) {
    const root = effectiveWorkspaceRootFor(request)
    const enriched = root && !request.workspaceRoot ? { ...request, workspaceRoot: root } : request
    return classify(enriched, root ? { workspaceRoot: root } : undefined)
  }

  async function handleRequest(request, preclassified) {
    const classified = preclassified || classifyWithWorkspace(request)
    const root = effectiveWorkspaceRootFor(request)
    audit({
      event: 'permission_request',
      requestId: request.requestId,
      toolName: request.toolName,
      needsApproval: classified.needsApproval,
      reason: classified.reason,
      readOnly: classified.readOnly === true,
      ...(root ? { workspaceRoot: root } : {}),
    })
    if (classified.readOnly === true && classified.needsApproval === false) {
      return buildPermissionResponse(request, { approved: true, message: 'read-only' })
    }
    if (!approval || typeof approval.requestApproval !== 'function') {
      return buildPermissionResponse(request, { approved: false, message: 'no-approval-controller' })
    }
    const outcome = await approval.requestApproval({
      kind: classified.reason,
      command: request.input?.command,
      detail: {
        path: request.input?.path || request.input?.file_path,
        toolName: request.toolName,
        requestId: request.requestId,
        ...(root ? { workspaceRoot: root } : {}),
      },
    })
    return buildPermissionResponse(request, {
      approved: outcome?.approved === true,
      message: outcome?.reason || (outcome?.approved ? 'approved' : 'denied'),
    })
  }

  return {
    classify: classifyWithWorkspace,
    setWorkspaceRoot(root) {
      currentWorkspaceRoot = typeof root === 'string' ? root.trim() : ''
    },
    getWorkspaceRoot() {
      return currentWorkspaceRoot
    },
    parseGatewayWsJson,
    permissionRequestFromFrame,
    buildPermissionResponse,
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
      const response = await handleRequest(request, classified)
      if (typeof sendJson === 'function') sendJson(response)
      return {
        intercepted: true,
        frame,
        request,
        response,
        classified,
        forward: classified.needsApproval !== true,
      }
    },
  }
}

/** W-R2-2: keep needsApproval permission_request off the product tunnel. */
export function shouldForwardGatewayFrame(data, isBinary, classify = classifyPermissionFrame) {
  if (isBinary) return true
  const frame = parseGatewayWsJson(data)
  const request = permissionRequestFromFrame(frame)
  if (!request) return true
  const classified = classify(request)
  if (classified?.passthrough === true) return true
  return classified.needsApproval !== true
}
