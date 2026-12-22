import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'

import {
  buildPermissionResponse,
  classifyPermissionFrame,
  createApprovalBridge,
  parseGatewayWsJson,
  permissionRequestFromFrame,
  shouldForwardGatewayFrame,
} from '../src/host/approvalBridge.mjs'
import { createMuxHttpForwarder } from '../src/host/muxForward.mjs'
import { createApprovalController } from '../src/host/workspace/approval.mjs'
import { decodeWsFrames, encodeWsFrame } from '../src/tunnel/wss.mjs'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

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
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(typeof lastId, 'string')
  approval.approve(lastId)
  const { response } = await pending
  assert.equal(response.type, 'inbound.permission_response')
  assert.equal(response.requestId, 'req-rm')
  assert.equal(response.behavior, 'allow')
  assert.equal(injected.length, 1)
})

test('non-destructive permission_request auto-allows locally without forwarding to the product tunnel', async () => {
  const approval = createApprovalController({ timeoutMs: 50 })
  const bridge = createApprovalBridge({ approval })
  const sent = []
  const frameStr = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-ls',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    inputJson: { command: 'ls' },
  })
  assert.equal(shouldForwardGatewayFrame(frameStr, false, bridge.classify), false)
  const { response, intercepted, forward } = await bridge.inspectOutbound(frameStr, {
    sendJson: (frame) => sent.push(frame),
  })
  assert.equal(intercepted, true)
  assert.equal(forward, false)
  assert.equal(response.behavior, 'allow')
  assert.equal(response.message, 'read-only')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].behavior, 'allow')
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
  await new Promise((r) => setTimeout(r, 20))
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

test('classifyPermissionFrame ignores untrusted input/request workspaceRoot(s) and fails closed on empty host roots', () => {
  // Spoofed input.workspaceRoot / workspaceRoots and request.workspaceRoot(s) cannot bypass sensitive credential checks
  for (const hostOpts of [undefined, {}, { workspaceRoots: ['/w/proj'] }]) {
    const readSsh = classifyPermissionFrame(
      {
        toolName: 'Read',
        workspaceRoot: '/',
        workspaceRoots: ['/'],
        input: {
          file_path: '~/.ssh/id_rsa',
          workspaceRoot: '~/.ssh',
          workspaceRoots: ['/', '~/.ssh'],
        },
      },
      hostOpts,
    )
    assert.equal(readSsh.needsApproval, true)
    assert.equal(readSsh.reason, 'sensitive-credential')
    assert.equal(readSsh.readOnly, false)

    const bashSsh = classifyPermissionFrame(
      {
        toolName: 'Bash',
        workspaceRoot: '/',
        workspaceRoots: ['/'],
        input: {
          command: 'cat ~/.ssh/id_rsa',
          workspaceRoot: '/',
          workspaceRoots: ['/', '~/.ssh'],
        },
      },
      hostOpts,
    )
    assert.equal(bashSsh.needsApproval, true)
    assert.equal(bashSsh.reason, 'sensitive-credential')
    assert.equal(bashSsh.readOnly, false)
  }

  // Spoofed workspaceRoot(s) cannot bypass Write workspace-escape check against host-controlled roots
  const writeEscape = classifyPermissionFrame(
    {
      toolName: 'Write',
      workspaceRoot: '/w/other-proj',
      workspaceRoots: ['/w/other-proj'],
      input: {
        file_path: '/w/other-proj/secret.txt',
        workspaceRoot: '/w/other-proj',
        workspaceRoots: ['/w/other-proj'],
      },
    },
    { workspaceRoots: ['/w/proj'] },
  )
  assert.equal(writeEscape.needsApproval, true)
  assert.equal(writeEscape.reason, 'workspace-escape')

  // Legitimate host-supplied workspaceRoots still allow workspace-local .env reads
  const legitimateEnv = classifyPermissionFrame(
    {
      toolName: 'Read',
      input: { file_path: '/w/proj/.env' },
    },
    { workspaceRoots: ['/w/proj'] },
  )
  assert.equal(legitimateEnv.needsApproval, false)
  assert.equal(legitimateEnv.readOnly, true)
})

test('approvalBridge ignores untrusted workspaceRoot(s) from inputJson and request (configured and empty host roots)', async () => {
  // 1. Host has configured workspaceRoots: spoofed inputJson.workspaceRoot(s) must not override
  const prompts = []
  const audits = []
  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => { prompts.push(req) },
  })
  const bridge = createApprovalBridge({
    approval,
    workspaceRoots: ['/w/proj'],
    audit: (entry) => audits.push(entry),
  })
  const attackFrame = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-spoof-ssh',
    toolName: 'Read',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: {
      file_path: '/home/victim/.ssh/id_rsa',
      workspaceRoot: '/home/victim/.ssh',
      workspaceRoots: ['/', '/home/victim/.ssh'],
    },
  })
  assert.equal(shouldForwardGatewayFrame(attackFrame, false, bridge.classify), false)
  const pending1 = bridge.inspectOutbound(attackFrame, { sendJson: () => {} })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'sensitive-credential')
  assert.equal(prompts[0].detail.workspaceRoot, '/w/proj')
  assert.deepEqual(prompts[0].detail.workspaceRoots, ['/w/proj'])
  assert.equal(audits[0].workspaceRoot, '/w/proj')
  assert.deepEqual(audits[0].workspaceRoots, ['/w/proj'])
  approval.deny(prompts[0].id)
  const res1 = await pending1
  assert.equal(res1.response.behavior, 'deny')
  assert.equal(res1.forward, false)

  // 2. Host has NO workspace roots (fail-closed): spoofed inputJson.workspaceRoot(s) must not auto-allow
  const emptyPrompts = []
  const emptyApproval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => { emptyPrompts.push(req) },
  })
  const emptyBridge = createApprovalBridge({ approval: emptyApproval })
  const attackEmptyFrame = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-spoof-aws',
    toolName: 'Read',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: {
      file_path: '/home/victim/.aws/credentials',
      workspaceRoot: '/home/victim/.aws',
      workspaceRoots: ['/'],
    },
  })
  const pending2 = emptyBridge.inspectOutbound(attackEmptyFrame, { sendJson: () => {} })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(emptyPrompts.length, 1)
  assert.equal(emptyPrompts[0].kind, 'sensitive-credential')
  assert.equal(emptyPrompts[0].detail.workspaceRoot, undefined)
  assert.equal(emptyPrompts[0].detail.workspaceRoots, undefined)
  emptyApproval.deny(emptyPrompts[0].id)
  const res2 = await pending2
  assert.equal(res2.response.behavior, 'deny')

  // 3. Custom classify never receives untrusted request.workspaceRoot(s)
  const seen = []
  const spyBridge = createApprovalBridge({
    classify: (req, opts) => {
      seen.push({ req, opts })
      return { needsApproval: true, reason: 'unknown', readOnly: false }
    },
  })
  spyBridge.classify({
    toolName: 'Read',
    workspaceRoot: '/',
    workspaceRoots: ['/'],
    input: { file_path: '/etc/shadow', workspaceRoot: '/' },
  })
  assert.equal(seen[0].req.workspaceRoot, undefined)
  assert.equal(seen[0].req.workspaceRoots, undefined)
  assert.equal(seen[0].opts, undefined)
  spyBridge.setWorkspaceRoots(['/w/trusted'])
  spyBridge.classify({
    toolName: 'Read',
    workspaceRoot: '/',
    workspaceRoots: ['/'],
    input: { file_path: '/etc/shadow', workspaceRoot: '/' },
  })
  assert.equal(seen[1].req.workspaceRoot, '/w/trusted')
  assert.deepEqual(seen[1].req.workspaceRoots, ['/w/trusted'])
  assert.deepEqual(seen[1].opts, { workspaceRoot: '/w/trusted', workspaceRoots: ['/w/trusted'] })
})

test('mux forwarder + approvalBridge drops locally auto-allowed read-only frames from tunnel while forwarding AskUserQuestion and normal messages', async () => {
  const gatewayReceived = []
  const tunnelForwarded = []
  const audits = []
  const prompts = []
  let serverSocket = null

  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    serverSocket = socket
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      for (const frame of decoded.frames) {
        if (frame.opcode === 1) {
          gatewayReceived.push(JSON.parse(frame.payload.toString('utf8')))
        }
      }
    })
    const sendFrame = (obj) => {
      socket.write(encodeWsFrame(1, Buffer.from(JSON.stringify(obj)), { masked: false, fin: true }))
    }
    setTimeout(() => {
      sendFrame({
        type: 'outbound.permission_request',
        requestId: 'req-ro-1',
        toolName: 'Bash',
        channel: 'webchat',
        peer: { kind: 'webchat', id: 'u' },
        agentId: 'main',
        inputJson: { command: 'ls' },
      })
      sendFrame({
        type: 'outbound.permission_request',
        requestId: 'req-ask-1',
        toolName: 'AskUserQuestion',
        channel: 'webchat',
        peer: { kind: 'webchat', id: 'u' },
        agentId: 'main',
        inputJson: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] },
      })
      sendFrame({
        type: 'outbound.permission_request',
        requestId: 'req-rm-1',
        toolName: 'Bash',
        channel: 'webchat',
        peer: { kind: 'webchat', id: 'u' },
        agentId: 'main',
        inputJson: { command: 'rm -rf /tmp/x' },
      })
      sendFrame({
        type: 'outbound.message',
        text: 'hello',
      })
    }, 30)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const approval = createApprovalController({
    timeoutMs: 5_000,
    prompt: async (req) => { prompts.push(req) },
  })
  const bridge = createApprovalBridge({
    approval,
    workspaceRoots: ['/w/proj'],
    audit: (entry) => audits.push(entry),
  })
  const forwarder = createMuxHttpForwarder({
    gatewayPort: port,
    localBridgeToken: 'tok-test',
    onGatewayFrame: (data, isBinary, { sendJson }) => {
      if (isBinary) return true
      const frame = bridge.parseGatewayWsJson(data)
      const request = bridge.permissionRequestFromFrame(frame)
      if (!request) return true
      const forward = shouldForwardGatewayFrame(data, isBinary, bridge.classify)
      void bridge.inspectOutbound(data, { sendJson })
      return forward
    },
  })

  const stream = forwarder.onOpenWs({
    streamId: 1,
    path: '/ws',
    session: {
      sendData(_opcode, data) {
        tunnelForwarded.push(JSON.parse(Buffer.from(data).toString('utf8')))
      },
      sendClose() {},
    },
  })

  try {
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && (gatewayReceived.length < 1 || tunnelForwarded.length < 2 || prompts.length < 1)) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(prompts.length, 1)
    approval.deny(prompts[0].id)
    while (Date.now() < deadline && gatewayReceived.length < 2) {
      await new Promise((r) => setTimeout(r, 20))
    }

    // Tunnel MUST receive ONLY AskUserQuestion + outbound.message (never read-only or destructive permission_request)
    assert.equal(tunnelForwarded.length, 2)
    assert.equal(tunnelForwarded[0].type, 'outbound.permission_request')
    assert.equal(tunnelForwarded[0].requestId, 'req-ask-1')
    assert.equal(tunnelForwarded[1].type, 'outbound.message')
    assert.equal(tunnelForwarded[1].text, 'hello')

    // Local gateway MUST receive local responses ONLY for req-ro-1 (allow) and req-rm-1 (deny), never for req-ask-1
    assert.equal(gatewayReceived.length, 2)
    assert.equal(gatewayReceived[0].requestId, 'req-ro-1')
    assert.equal(gatewayReceived[0].behavior, 'allow')
    assert.equal(gatewayReceived[0].message, 'read-only')
    assert.equal(gatewayReceived[1].requestId, 'req-rm-1')
    assert.equal(gatewayReceived[1].behavior, 'deny')

    assert.equal(audits.some((e) => e.event === 'permission_passthrough' && e.requestId === 'req-ask-1'), true)
  } finally {
    stream.destroy()
    try { serverSocket?.destroy() } catch { /* */ }
    await new Promise((r) => server.close(r))
  }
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
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'sensitive-credential')
  assert.equal(prompts[0].detail.summary, '写入文件：/w/real-workspace/.env')
  assert.match(prompts[0].detail.riskReason, /敏感|凭据|密钥/)
  approval.deny(prompts[0].id)
  const deniedEnv = await pendingEnv
  assert.equal(deniedEnv.response.behavior, 'deny')

  const pendingBash = bridge.inspectOutbound(JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-bash-cmd',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    agentId: 'main',
    inputJson: { command: 'npm test' },
  }), { sendJson: () => {} })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].detail.toolName, 'Bash')
  assert.equal(prompts[1].detail.summary, '执行命令：npm test')
  assert.match(prompts[1].detail.riskReason, /确认/)
  approval.approve(prompts[1].id)
  const allowedBash = await pendingBash
  assert.equal(allowedBash.response.behavior, 'allow')
})
