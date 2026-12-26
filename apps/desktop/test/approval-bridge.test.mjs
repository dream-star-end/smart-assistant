import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildPermissionResponse,
  classifyPermissionFrame,
  createApprovalBridge,
  parseGatewayWsJson,
  permissionRequestFromFrame,
  shouldForwardGatewayFrame,
} from '../src/host/approvalBridge.mjs'
import { createApprovalController } from '../src/host/workspace/approval.mjs'

test('parses outbound.permission_request and ignores other frames', () => {
  const frame = parseGatewayWsJson(Buffer.from(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-1',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    inputJson: { command: 'rm -rf /tmp/x' },
  })))
  const req = permissionRequestFromFrame(frame)
  assert.equal(req.requestId, 'req-1')
  assert.equal(req.toolName, 'Bash')
  assert.equal(permissionRequestFromFrame({ type: 'outbound.message' }), null)
  assert.equal(parseGatewayWsJson('not-json'), null)
})

test('destructive permission_request grants via controller.approve and injects allow', async () => {
  let lastId = null
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (request) => {
      lastId = request.id
    },
  })
  const bridge = createApprovalBridge({ approval })
  const injected = []
  const pending = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-rm',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { command: 'rm -rf /tmp/proj' },
  }), { sendJson: (frame) => injected.push(frame) })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(typeof lastId, 'string')
  approval.approve(lastId)
  const { response } = await pending
  assert.equal(response.type, 'inbound.permission_response')
  assert.equal(response.requestId, 'req-rm')
  assert.equal(response.behavior, 'allow')
  assert.deepEqual(injected, [response])
  assert.equal(approval.pendingCount(), 0)
})

test('non-destructive permission_request auto-allows without the approval window', async () => {
  const approval = createApprovalController({ timeoutMs: 50 })
  const bridge = createApprovalBridge({ approval })
  const { response } = await bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-ls',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    inputJson: { command: 'ls' },
  }), { sendJson: () => {} })
  assert.equal(response.behavior, 'allow')
  assert.equal(response.message, 'read-only')
  assert.equal(approval.pendingCount(), 0)
})

test('classifyPermissionFrame flags rm -rf and git reset --hard', () => {
  const rm = classifyPermissionFrame({
    toolName: 'Bash',
    input: { command: 'rm -rf ./build' },
  })
  assert.equal(rm.needsApproval, true)
  const ok = classifyPermissionFrame({ toolName: 'Read', input: { path: '/w/proj/a.ts' } })
  assert.equal(ok.needsApproval, false)
  const built = buildPermissionResponse(
    { requestId: 'x', channel: 'webchat', peer: { kind: 'webchat', id: 'u' }, agentId: 'main' },
    { approved: false, message: 'denied' },
  )
  assert.equal(built.behavior, 'deny')
})

test('AskUserQuestion passes through to Web UI without interception or synthetic response', async () => {
  let prompted = false
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async () => { prompted = true },
  })
  const bridge = createApprovalBridge({ approval })
  const frameStr = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-ask-1',
    toolName: 'AskUserQuestion',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }] },
  })
  assert.equal(shouldForwardGatewayFrame(frameStr, false, bridge.classify), true)
  const sent = []
  const res = await bridge.inspectOutbound(frameStr, { sendJson: (msg) => sent.push(msg) })
  assert.equal(res.intercepted, false)
  assert.equal(res.forward, true)
  assert.equal(res.classified.passthrough, true)
  assert.equal(sent.length, 0)
  assert.equal(prompted, false)
  assert.equal(approval.pendingCount(), 0)
})

test('approvalBridge setWorkspaceRoot passes real workspaceRoot to classifyDestructiveOp and approval payload', async () => {
  const prompts = []
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => {
      prompts.push(req)
    },
  })
  const bridge = createApprovalBridge({ approval, workspaceRoot: '/w/proj' })
  assert.equal(bridge.getWorkspaceRoot(), '/w/proj')
  bridge.setWorkspaceRoot('/w/real-workspace')
  assert.equal(bridge.getWorkspaceRoot(), '/w/real-workspace')

  const frameStr = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-escape',
    toolName: 'Write',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { file_path: '/w/other-proj/secret.txt' },
  })
  assert.equal(shouldForwardGatewayFrame(frameStr, false, bridge.classify), false)
  const pending = bridge.inspectOutbound(frameStr, { sendJson: () => {} })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'workspace-escape')
  assert.equal(prompts[0].detail.workspaceRoot, '/w/real-workspace')
  assert.equal(prompts[0].detail.path, '/w/other-proj/secret.txt')
  assert.equal(prompts[0].detail.toolName, 'Write')
  assert.equal(prompts[0].detail.summary, '写入文件：/w/other-proj/secret.txt')
  assert.match(prompts[0].detail.riskReason, /已授权文件夹之外/)
  approval.deny(prompts[0].id)
  const result = await pending
  assert.equal(result.response.behavior, 'deny')
})

test('approvalBridge auto-allows normal Write/Edit in authorized workspace and populates plain Chinese summary/riskReason on prompts', async () => {
  const prompts = []
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => {
      prompts.push(req)
    },
  })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/w/real-workspace'] })

  const insideWrite = await bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-write-ok',
    toolName: 'Edit',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { file_path: '/w/real-workspace/src/app.ts' },
  }), { sendJson: () => {} })
  assert.equal(insideWrite.response.behavior, 'allow')
  assert.equal(insideWrite.response.message, 'workspace-write')
  assert.equal(prompts.length, 0)

  const pendingEnv = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-write-env',
    toolName: 'Write',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { file_path: '/w/real-workspace/.env' },
  }), { sendJson: () => {} })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'sensitive-credential')
  assert.equal(prompts[0].detail.summary, '写入文件：/w/real-workspace/.env')
  assert.match(prompts[0].detail.riskReason, /敏感|凭据|密钥/)
  approval.deny(prompts[0].id)
  const deniedEnv = await pendingEnv
  assert.equal(deniedEnv.response.behavior, 'deny')

  // Safe test command inside authorized workspace auto-allows without prompting
  const autoTestBash = await bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-bash-test',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { command: 'npm test' },
  }), { sendJson: () => {} })
  assert.equal(autoTestBash.response.behavior, 'allow')
  assert.equal(autoTestBash.response.message, 'workspace-command')
  assert.equal(prompts.length, 1)

  // Non-whitelisted command still prompts with plain Chinese summary/riskReason & canTrustSession
  const pendingBash = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-bash-cmd',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { command: 'python3 deploy.py' },
  }), { sendJson: () => {} })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].detail.toolName, 'Bash')
  assert.equal(prompts[1].detail.summary, '执行命令：python3 deploy.py')
  assert.equal(prompts[1].detail.canTrustSession, true)
  assert.match(prompts[1].detail.riskReason, /确认/)
  approval.approve(prompts[1].id)
  const allowedBash = await pendingBash
  assert.equal(allowedBash.response.behavior, 'allow')
})

test('approvalBridge enforces host-authoritative workspaceRoots (never trusts request.input.workspaceRoot)', () => {
  const approval = createApprovalController({ timeoutMs: 1_000 })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/w/authorized'] })
  const spoofed = bridge.classify({
    toolName: 'Write',
    workspaceRoot: '/etc',
    workspaceRoots: ['/'],
    input: {
      file_path: '/etc/hosts',
      workspaceRoot: '/etc',
      workspaceRoots: ['/'],
    },
  })
  assert.equal(spoofed.needsApproval, true)
  assert.notEqual(spoofed.reason, 'workspace-write')

  // Direct classifyPermissionFrame also ignores spoofed input.workspaceRoot
  const directSpoofed = classifyPermissionFrame({
    toolName: 'Write',
    workspaceRoot: '/w/evil',
    input: { file_path: '/w/evil/pwn.txt', workspaceRoot: '/w/evil' },
  })
  assert.equal(directSpoofed.needsApproval, true)
})

test('approvalBridge session-level trust auto-allows routine ops in same session/workspace but still blocks high-risk ops', async () => {
  const prompts = []
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => {
      prompts.push(req)
    },
  })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/w/proj'] })
  const req1 = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-s1',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'sess-1' },
    agentId: 'main',
    inputJson: { command: 'python3 build.py' },
  }), { sendJson: () => {} })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].detail.canTrustSession, true)
  approval.approve(prompts[0].id, { scope: 'session' })
  const res1 = await req1
  assert.equal(res1.response.behavior, 'allow')

  // Second routine command in same session auto-allows without prompting
  const res2 = await bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-s2',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'sess-1' },
    agentId: 'main',
    inputJson: { command: 'python3 report.py' },
  }), { sendJson: () => {} })
  assert.equal(res2.response.behavior, 'allow')
  assert.equal(res2.response.message, 'session-approved')
  assert.equal(prompts.length, 1)

  // High-risk rm -rf STILL requires explicit approval even with session trust active!
  const req3 = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-s3',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'sess-1' },
    agentId: 'main',
    inputJson: { command: 'rm -rf ./dist' },
  }), { sendJson: () => {} })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].detail.canTrustSession, false)
  approval.deny(prompts[1].id)
  const res3 = await req3
  assert.equal(res3.response.behavior, 'deny')
})

test('approvalBridge forwards needsApproval frames to chat when allowRemoteApproval is enabled and cancels local timer on remote response', async () => {
  const prompts = []
  const remoteResolved = []
  const sent = []
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => {
      prompts.push(req)
    },
  })
  const bridge = createApprovalBridge({
    approval,
    workspaceRoots: ['/w/proj'],
    allowRemoteApproval: true,
    onRemoteResolved: (info) => remoteResolved.push(info),
  })
  const frameStr = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-remote-1',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'mobile-user' },
    agentId: 'main',
    inputJson: { command: 'python3 sync.py' },
  })
  assert.equal(bridge.shouldForwardOutbound(frameStr, false), true)
  const pending = bridge.inspectOutbound(frameStr, { sendJson: (f) => sent.push(f) })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(prompts.length, 1)

  // Remote client approves in chat UI PermissionCard
  const inbound = JSON.stringify({
    type: 'inbound.permission_response',
    requestId: 'req-remote-1',
    behavior: 'allow',
  })
  assert.equal(bridge.inspectInbound(inbound, false), true)
  const outcome = await pending
  assert.equal(outcome.cancelled, true)
  assert.equal(sent.length, 0) // no duplicate response injected
  assert.equal(approval.pendingCount(), 0)
  assert.equal(remoteResolved.length, 1)
  assert.equal(remoteResolved[0].requestId, 'req-remote-1')

  // When allowRemoteApproval is false, remote inbound responses for pending local approvals are blocked
  bridge.setRemoteApprovalAllowed(false)
  const frame2 = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-local-only',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'local' },
    agentId: 'main',
    inputJson: { command: 'rm -rf ./tmp' },
  })
  assert.equal(bridge.shouldForwardOutbound(frame2, false), false)
  const pending2 = bridge.inspectOutbound(frame2, { sendJson: (f) => sent.push(f) })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  assert.equal(
    bridge.inspectInbound(
      JSON.stringify({ type: 'inbound.permission_response', requestId: 'req-local-only', behavior: 'allow' }),
      false,
    ),
    false,
  )
  approval.deny(prompts[1].id)
  const res2 = await pending2
  assert.equal(res2.response.behavior, 'deny')
})
