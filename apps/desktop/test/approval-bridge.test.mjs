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
import { createPendingApprovalStore } from '../src/approvalWindow.mjs'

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

const desktopFrame = (requestId, toolName, inputJson) => JSON.stringify({
  type: 'outbound.permission_request', channel: 'webchat', peer: { kind: 'dm', id: 'web-project' },
  requestId, toolName, inputJson,
})

test('Computer uses the active chat and safe summary, never inherits or creates workspace trust', async () => {
  const prompts = []
  const audit = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/project'], audit: item => audit.push(item) })
  const grant = bridge.inspectOutbound(desktopFrame('shell', 'Bash', { command: 'python3 build.py' }))
  approval.approve(prompts.at(-1).id, { scope: 'session' })
  await grant
  const summary = '在「记事本」中输入文字'
  const frame = desktopFrame('input', 'Mcp__OcBridge__Computer', { computerReason: 'computer-risk', summary })
  const pending = bridge.dispatchOutbound(frame)
  assert.equal(pending.forward, false)
  const prompt = prompts.at(-1)
  assert.equal(prompt.classified, 'computer-risk')
  assert.equal(prompt.detail.canTrustSession, false)
  const ticket = createPendingApprovalStore().add(prompt)
  assert.match(ticket.detailText, /在「记事本」中输入文字/)
  assert.match(ticket.detailText, /鼠标或键盘/)
  assert.doesNotMatch(ticket.detailText, /project|OcBridge|computer-risk/)
  assert.equal(ticket.remote, false)
  assert.equal(audit.some(event => JSON.stringify(event).includes(summary)), false)
  assert.equal(approval.approve(prompt.id, { scope: 'session' }).scope, 'once')
  assert.equal((await pending.completion).response.behavior, 'allow')
  const next = bridge.dispatchOutbound(desktopFrame('again', 'Computer', { computerReason: 'computer-risk', summary }))
  assert.equal(approval.pendingCount(), 1)
  approval.deny(prompts.at(-1).id)
  assert.equal((await next.completion).response.behavior, 'deny')
})

test('Computer bypass auto-allows access, capture and routine input while still confirming critical operations', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, permissionMode: 'bypassPermissions', allowRemoteApproval: true })
  for (const [computerReason, summary] of [
    ['computer-access', '允许本次对话在「记事本」中查看界面和执行操作'],
    ['computer-capture', '允许本次对话读取「记事本」当前窗口的截图'],
    ['computer-risk', '在「记事本」中输入文字'],
  ]) {
    const frame = desktopFrame(computerReason, 'Computer', { computerReason, summary })
    assert.equal(bridge.shouldForwardOutbound(frame, false), false)
    const decision = await bridge.inspectOutbound(frame)
    assert.equal(decision.forward, false)
    assert.equal(decision.response.behavior, 'allow')
    assert.equal(decision.response.message, 'bypassPermissions')
  }
  assert.equal(prompts.length, 0)

  const critical = desktopFrame('critical', 'Computer', {
    computerReason: 'computer-critical',
    summary: '在「记事本」中点击控件，可能删除或清除数据',
  })
  assert.equal(bridge.shouldForwardOutbound(critical, false), true)
  const decision = bridge.dispatchOutbound(critical)
  assert.equal(decision.forward, true)
  const prompt = prompts.at(-1)
  assert.equal(prompt.classified, 'computer-critical')
  assert.equal(prompt.detail.canTrustSession, false)
  assert.equal(prompt.detail.remoteAllowed, true)
  approval.deny(prompt.id)
  assert.equal((await decision.completion).response.behavior, 'deny')
  assert.equal(prompts.length, 1)

  // Default mode still requires confirmation for access and capture.
  bridge.setPermissionMode('default')
  for (const computerReason of ['computer-access', 'computer-capture']) {
    const frame = desktopFrame(`default-${computerReason}`, 'Computer', {
      computerReason,
      summary: '允许本次对话读取「记事本」当前窗口的截图',
    })
    assert.equal(bridge.shouldForwardOutbound(frame, false), true)
    const pending = bridge.dispatchOutbound(frame)
    approval.deny(prompts.at(-1).id)
    assert.equal((await pending.completion).response.behavior, 'deny')
  }
})

test('Computer rejects malformed approvals without forwarding, even when disguised as harmless shell commands', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, permissionMode: 'bypassPermissions', allowRemoteApproval: true })
  const safe = { computerReason: 'computer-risk', summary: '测试' }
  const invalid = [
    null, [], {}, { command: 'ls' }, { ...safe, command: 'ls' }, { ...safe, text: 'private' },
    { ...safe, computerReason: 'unknown' }, { ...safe, computerReason: null }, { ...safe, summary: ' ' },
    { ...safe, summary: 'x'.repeat(201) }, { ...safe, summary: '名称\n正文' }, { ...safe, summary: 'x\u202ey' },
  ]
  for (const [index, input] of invalid.entries()) {
    const frame = desktopFrame(`malformed-${index}`, 'mcp__ocbridge__Computer', input)
    assert.equal(bridge.shouldForwardOutbound(frame, false), false)
    const decision = await bridge.inspectOutbound(frame)
    assert.equal(decision.forward, false)
    assert.equal(decision.response.behavior, 'deny')
  }
  assert.equal(prompts.length, 0)
})

test('Computer replays cannot substitute another operation; remote opt-out retires the remote approval route', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, allowRemoteApproval: true })
  const args = { computerReason: 'computer-access', summary: '允许本次对话查看已打开的应用名称' }
  const frame = desktopFrame('listing', 'Computer', args)
  const first = bridge.dispatchOutbound(frame)
  assert.equal(bridge.dispatchOutbound(frame).forward, true)
  for (const other of [{ ...args, summary: '另一个目标' }, { ...args, computerReason: 'computer-risk' }, { ...args, text: 'private' }]) {
    const replay = desktopFrame('listing', 'Computer', other)
    assert.equal(bridge.shouldForwardOutbound(replay, false), false)
    assert.equal(bridge.dispatchOutbound(replay).forward, false)
  }
  bridge.setRemoteApprovalAllowed(false)
  assert.equal(bridge.inspectInbound(JSON.stringify({
    type: 'inbound.permission_response', requestId: 'listing', behavior: 'allow',
  })), false)
  assert.equal(prompts.length, 1)
  approval.deny(prompts[0].id)
  assert.equal((await first.completion).response.behavior, 'deny')
})

test('desktop automatic decisions never flash as pending cards; genuine escalations belong to their chat', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/project'], allowRemoteApproval: true })
  const write = desktopFrame('edit', 'Write', { file_path: '/project/file.txt' })
  assert.equal(bridge.shouldForwardOutbound(write, false), false)
  const automatic = await bridge.inspectOutbound(write)
  assert.equal(automatic.response.behavior, 'allow')
  assert.equal(automatic.forward, false)
  assert.equal(prompts.length, 0)

  const risky = desktopFrame('risk', 'Bash', { command: 'git reset --hard', permissionMode: 'bypassPermissions' })
  assert.equal(bridge.shouldForwardOutbound(risky, false), true)
  const wait = bridge.inspectOutbound(risky)
  assert.equal(prompts.length, 1)
  const { detail, id } = prompts[0]
  assert.equal(detail.channel, 'webchat')
  assert.equal(detail.peerId, 'web-project')
  assert.equal(detail.requestId, 'risk')
  assert.equal(detail.remoteAllowed, true)
  bridge.setRemoteApprovalAllowed(false)
  assert.equal(bridge.inspectInbound(JSON.stringify({
    type: 'inbound.permission_response', requestId: 'risk', behavior: 'allow',
  }), false), false, 'revocation must also cover already outstanding requests')
  assert.equal(approval.pendingCount(), 1)
  approval.deny(id)
  assert.equal((await wait).response.behavior, 'deny')
})

test('native permission modes are host-owned, live, and do not promote already pending decisions', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({
    approval, workspaceRoots: ['/project'], allowRemoteApproval: true, permissionMode: 'bypassPermissions',
  })
  const cmd = id => desktopFrame(id, 'Bash', { command: 'python3 build.py', permissionMode: 'bypassPermissions' })
  assert.equal(bridge.shouldForwardOutbound(cmd('first'), false), false)
  assert.equal((await bridge.inspectOutbound(cmd('first'))).response.behavior, 'allow')
  assert.equal(prompts.length, 0)
  bridge.setPermissionMode('default')
  const pending = bridge.inspectOutbound(cmd('second'))
  assert.equal(prompts.length, 1)
  bridge.setPermissionMode('bypassPermissions')
  assert.equal(approval.pendingCount(), 1)
  const replay = await bridge.inspectOutbound(cmd('second'))
  assert.equal(replay.response, null)
  assert.equal(prompts.length, 1)
  approval.deny(prompts[0].id)
  assert.equal((await pending).response.behavior, 'deny')
  assert.equal((await bridge.inspectOutbound(cmd('third'))).response.behavior, 'allow')

  bridge.setPermissionMode('unsupported')
  const invalid = bridge.inspectOutbound(cmd('fourth'))
  assert.equal(prompts.length, 2)
  approval.deny(prompts[1].id)
  assert.equal((await invalid).response.behavior, 'deny')
})

test('full mode never supplies user input or overrides host boundaries and required platform approvals', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: req => prompts.push(req) })
  const bridge = createApprovalBridge({ approval, workspaceRoots: ['/project'], permissionMode: 'bypassPermissions' })
  const question = desktopFrame('ask', 'AskUserQuestion', { questions: [] })
  assert.equal(bridge.shouldForwardOutbound(question, false), true)
  assert.equal((await bridge.inspectOutbound(question)).intercepted, false)
  for (const frame of [
    desktopFrame('outside', 'Write', { file_path: '/other/file.txt' }),
    desktopFrame('secret', 'Edit', { file_path: '/project/.env' }),
    desktopFrame('plan', 'EnterPlanMode', {}),
    desktopFrame('policy', 'Bash', { command: 'npm test', _approvalId: 'broker-policy' }),
    desktopFrame('unknown', 'UnknownTool', {}),
  ]) {
    const wait = bridge.inspectOutbound(frame)
    assert.equal(approval.pendingCount(), 1)
    assert.equal(prompts.at(-1).detail.canTrustSession, false)
    approval.deny(prompts.at(-1).id)
    assert.equal((await wait).response.behavior, 'deny')
  }
  bridge.setWorkspaceRoots([])
  const noRoots = bridge.inspectOutbound(desktopFrame('no-roots', 'Bash', { command: 'python3 build.py' }))
  assert.equal(approval.pendingCount(), 1)
  approval.deny(prompts.at(-1).id)
  assert.equal((await noRoots).response.behavior, 'deny')
})

test('reconnection keeps the earlier expiry and routes exactly one decision to the live connection', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: item => prompts.push(item) })
  const bridge = createApprovalBridge({ approval, allowRemoteApproval: true })
  const frame = JSON.parse(desktopFrame('reload', 'Bash', { command: 'git reset --hard' }))
  frame.expiresAt = Date.now() + 45_000
  const first = []
  const latest = []
  const initial = bridge.dispatchOutbound(JSON.stringify(frame), { sendJson: msg => first.push(msg) })
  const replay = bridge.dispatchOutbound(JSON.stringify({ ...frame, expiresAt: frame.expiresAt + 120_000 }),
    { sendJson: msg => latest.push(msg) })
  assert.equal(initial.frame.expiresAt, frame.expiresAt)
  assert.equal(replay.frame.expiresAt, frame.expiresAt)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].deadlineAt, frame.expiresAt)
  assert.equal(bridge.inspectInbound(JSON.stringify({
    type: 'inbound.permission_response', requestId: 'reload', behavior: 'allow', peer: { id: 'other' },
  })), false)
  approval.deny(prompts[0].id)
  await initial.completion
  assert.equal(first.length, 0)
  assert.deepEqual(latest.map(f => f.behavior), ['deny'])
  const expired = bridge.dispatchOutbound(JSON.stringify({ ...frame, requestId: 'expired', expiresAt: Date.now() - 10 }))
  assert.equal(expired.forward, false)
  assert.equal((await expired.completion).response.behavior, 'deny')
  assert.equal(prompts.length, 1)
})

test('stopping a turn retires the matching private prompt without injecting a second answer', async () => {
  const resolved = []
  const prompts = []
  const replies = []
  const approval = createApprovalController({ prompt: item => prompts.push(item) })
  const bridge = createApprovalBridge({ approval, onRemoteResolved: info => resolved.push(info) })
  const pending = bridge.inspectOutbound(desktopFrame('stop', 'Bash', { command: 'git reset --hard' }),
    { sendJson: msg => replies.push(msg) })
  assert.equal(approval.pendingCount(), 1)
  await bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_settled', requestId: 'stop', behavior: 'deny', reason: 'user_stop',
  }))
  assert.equal((await pending).cancelled, true)
  assert.equal(resolved[0].id, prompts[0].id)
  assert.equal(approval.pendingCount(), 0)
  assert.equal(replies.length, 0)
  assert.equal(approval.approve(prompts[0].id).approved, false)
})

test('automatic/local answers never leak orphan settlements or reappear after a reconnect', async () => {
  const prompts = []
  const approval = createApprovalController({ prompt: item => prompts.push(item) })
  const bridge = createApprovalBridge({ approval, allowRemoteApproval: true })
  const request = desktopFrame('private', 'Bash', { command: 'ls' })
  const settled = JSON.stringify({ type: 'outbound.permission_settled', requestId: 'private', behavior: 'allow' })
  assert.equal((await bridge.inspectOutbound(request)).forward, false)
  assert.equal(bridge.shouldForwardOutbound(settled, false), false)
  assert.equal((await bridge.inspectOutbound(settled)).forward, false)
  assert.equal((await bridge.inspectOutbound(request)).response, null)

  const shared = desktopFrame('shared', 'Bash', { command: 'git reset --hard' })
  const live = bridge.dispatchOutbound(shared)
  assert.equal(live.forward, true)
  approval.deny(prompts[0].id)
  await live.completion
  assert.equal(bridge.dispatchOutbound(JSON.stringify({
    type: 'outbound.permission_settled', requestId: 'shared', behavior: 'deny',
  })).forward, true)
  assert.equal(bridge.shouldForwardOutbound(shared, false), false)
  assert.equal(bridge.dispatchOutbound(shared).forward, false)
  assert.equal(prompts.length, 1)
})
