import assert from 'node:assert/strict'
import test from 'node:test'

import {
  APPROVAL_PENDING_CHANNEL,
  buildApprovalPendingPayload,
  createPendingApprovalStore,
  formatApprovalDetail,
  presentApprovalWindow,
} from '../src/approvalWindow.mjs'
import {
  createApprovalBridge,
  shouldForwardGatewayFrame,
} from '../src/host/approvalBridge.mjs'
import { createApprovalController } from '../src/host/workspace/approval.mjs'
import { createLocalHostIpcHandler } from '../src/ipc-contract.mjs'
import { formatApprovalDetail as enrollFormatApprovalDetail, resolveLocalHostAsset } from '../src/enroll.mjs'

function trustedFixture(url = 'app://clarvy-local/index.html') {
  const mainFrame = { url, parent: null }
  const webContents = { mainFrame, isDestroyed: () => false }
  return { event: { sender: webContents, senderFrame: mainFrame }, webContents, mainFrame }
}

test('formatApprovalDetail is plain text (no HTML) and uses plain Chinese intent without raw tool/empty command', () => {
  const text = formatApprovalDetail({
    tool: 'Bash',
    command: '<img src=x onerror=alert(1)>',
    workspaceRoot: 'C:\\w\\proj',
  })
  assert.equal(text.includes('<img'), true)
  assert.equal(text.includes('innerHTML'), false)
  assert.equal(text, enrollFormatApprovalDetail({
    tool: 'Bash',
    command: '<img src=x onerror=alert(1)>',
    workspaceRoot: 'C:\\w\\proj',
  }))
  assert.match(text, /^操作意图：执行本机命令\n执行命令：/)
  assert.equal(text.includes('工具：'), false)

  const writeDetail = formatApprovalDetail({
    tool: 'Write',
    summary: '修改文件：src/app.ts',
    path: 'src/app.ts',
    command: '',
    riskReason: 'workspace-escape',
  })
  assert.equal(writeDetail.includes('工具：Write'), false)
  assert.equal(writeDetail.includes('执行命令：'), false)
  assert.match(writeDetail, /操作意图：修改文件：src\/app\.ts/)
  assert.match(writeDetail, /风险原因：目标位置在已授权文件夹之外/)
})

test('pending → allow → permission_response allow frame', async () => {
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
  const store = createPendingApprovalStore()
  store.add({ id: lastId, kind: 'rm-rf', command: 'rm -rf /tmp/proj', detail: { toolName: 'Bash' } })
  const resolved = store.resolve(lastId, true)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.approved, true)
  approval.approve(lastId)
  const { response, forward } = await pending
  assert.equal(response.behavior, 'allow')
  assert.equal(response.type, 'inbound.permission_response')
  assert.equal(forward, false)
  assert.deepEqual(injected, [response])
  assert.equal(approval.pendingCount(), 0)
})

test('pending → deny injects permission_response deny', async () => {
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
    requestId: 'req-deny',
    toolName: 'Bash',
    channel: 'webchat',
    peer: { kind: 'webchat', id: 'u' },
    inputJson: { command: 'rm -rf /tmp/proj' },
  }), { sendJson: (frame) => injected.push(frame) })
  assert.equal(approval.pendingCount(), 1, 'approval must be outstanding before the decision')
  const store = createPendingApprovalStore()
  store.add({ id: lastId, kind: 'rm-rf', command: 'rm -rf /tmp/proj' })
  assert.equal(store.resolve(lastId, false).approved, false)
  approval.deny(lastId)
  const { response } = await pending
  assert.equal(response.behavior, 'deny')
  assert.equal(response.requestId, 'req-deny')
  assert.deepEqual(injected, [response])
  assert.equal(approval.pendingCount(), 0)
})

test('timeout 120s → deny', async () => {
  let now = 1_000
  const store = createPendingApprovalStore({ now: () => now, timeoutMs: 120_000 })
  store.add({ id: 'op-timeout', kind: 'rm-rf', command: 'rm -rf x' })
  assert.equal(store.has('op-timeout'), true)
  now += 120_000
  assert.equal(store.has('op-timeout'), false)
  assert.deepEqual(store.resolve('op-timeout', true), { ok: false, error: 'unknown-op', approved: false })

  const timers = []
  const approval = createApprovalController({
    timeoutMs: 120_000,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearTimer: () => {},
  })
  const pending = approval.requestApproval({ kind: 'rm-rf', command: 'rm -rf x' })
  assert.equal(timers[0].ms, 120_000)
  timers[0].fn()
  const result = await pending
  assert.equal(result.approved, false)
  assert.equal(result.reason, 'timeout')
})

test('non-local window sender approve-op is rejected', async () => {
  const local = trustedFixture()
  const store = createPendingApprovalStore()
  store.add({ id: 'op-1', kind: 'rm-rf', command: 'rm -rf x' })
  const hostCalls = []
  const handler = createLocalHostIpcHandler({
    getLocalWebContents: () => local.webContents,
    approval: {
      approve(id) {
        const resolved = store.resolve(id, true)
        if (resolved.ok) hostCalls.push(id)
        return resolved
      },
      deny(id) {
        return store.resolve(id, false)
      },
    },
    getProductStatus: () => ({ pendingApprovals: store.size }),
  })
  const forged = trustedFixture('https://claudeai.chat/')
  const denied = await handler(forged.event, { type: 'approve-op', id: 'op-1' })
  assert.equal(denied.ok, false)
  assert.equal(denied.error, 'forbidden')
  assert.equal(hostCalls.length, 0)
  assert.equal(store.has('op-1'), true)

  const allowed = await handler(local.event, { type: 'approve-op', id: 'op-1' })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.approved, true)
  assert.equal(hostCalls[0], 'op-1')

  const status = await handler(local.event, { type: 'get-status' })
  assert.equal(status.status.pendingApprovals, 0)
})

test('needsApproval permission_request is not forwarded to the product tunnel', () => {
  const destructive = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-1',
    toolName: 'Bash',
    inputJson: { command: 'rm -rf /tmp/x' },
  })
  const readonly = JSON.stringify({
    type: 'outbound.permission_request',
    requestId: 'req-2',
    toolName: 'Bash',
    inputJson: { command: 'ls' },
  })
  const other = JSON.stringify({ type: 'outbound.message', text: 'hi' })
  assert.equal(shouldForwardGatewayFrame(destructive, false), false)
  assert.equal(shouldForwardGatewayFrame(readonly, false), false)
  assert.equal(shouldForwardGatewayFrame(other, false), true)
  assert.equal(shouldForwardGatewayFrame(destructive, true), true)
})

test('local renderer script binds approval buttons with textContent not innerHTML', () => {
  const asset = resolveLocalHostAsset('app://clarvy-local/local.mjs')
  assert.equal(typeof asset?.body, 'string')
  assert.equal(asset.body.includes("getElementById('approve-op')"), true)
  assert.equal(asset.body.includes("getElementById('deny-op')"), true)
  assert.equal(asset.body.includes('onApprovalPending'), true)
  assert.equal(asset.body.includes('textContent'), true)
  assert.equal(asset.body.includes('innerHTML'), false)
  assert.equal(APPROVAL_PENDING_CHANNEL, 'approval:pending')
  const payload = buildApprovalPendingPayload({
    id: 'op-abc',
    kind: 'rm-rf',
    command: 'rm -rf src',
    detail: { toolName: 'Bash', workspaceRoot: 'C:\\w\\proj' },
  }, { now: () => 0, timeoutMs: 120_000 })
  assert.equal(payload.opId, 'op-abc')
  assert.equal(payload.deadlineAt, 120_000)
  assert.equal(payload.summary.workspaceRoot, 'C:\\w\\proj')
})

test('createPendingApprovalStore.list returns FIFO non-expired queue for race-free flush and multi-approval UI', () => {
  let now = 1_000
  const store = createPendingApprovalStore({ now: () => now, timeoutMs: 120_000 })
  store.add({ id: 'op-1', kind: 'rm-rf', command: 'rm -rf a', detail: { toolName: 'Bash', workspaceRoot: 'C:\\a' } })
  now += 500
  store.add({ id: 'op-2', kind: 'git-push', command: 'git push --force', detail: { toolName: 'Bash', workspaceRoot: 'C:\\b' } })
  const listed = store.list()
  assert.equal(listed.length, 2)
  assert.equal(listed[0].opId, 'op-1')
  assert.equal(listed[1].opId, 'op-2')
  assert.equal(listed[1].summary.command, 'git push --force')

  now = 121_000
  const afterFirstExpires = store.list()
  assert.equal(afterFirstExpires.length, 1)
  assert.equal(afterFirstExpires[0].opId, 'op-2')
})

test('presentApprovalWindow brings window above focused mainWindow and falls back to showInactive when unfocused', () => {
  const calls = []
  const makeWin = () => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => false,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    showInactive: () => calls.push('showInactive'),
    moveTop: () => calls.push('moveTop'),
    focus: () => calls.push('focus'),
    flashFrame: (v) => calls.push(['flash', v]),
  })

  // Main window is focused (e.g. maximized Clarvy): bring approval dialog to front!
  const fgResult = presentApprovalWindow(makeWin(), {
    mainWindow: { isDestroyed: () => false, isFocused: () => true },
    platform: 'win32',
  })
  assert.equal(fgResult.mode, 'foreground')
  assert.deepEqual(calls, ['show', 'moveTop', 'focus'])

  // User is in another app: showInactive + flashFrame without stealing keyboard focus
  calls.length = 0
  const bgResult = presentApprovalWindow(makeWin(), {
    mainWindow: { isDestroyed: () => false, isFocused: () => false, flashFrame: (v) => calls.push(['main-flash', v]) },
    platform: 'win32',
  })
  assert.equal(bgResult.mode, 'inactive')
  assert.deepEqual(calls, ['showInactive', 'moveTop', ['flash', true], ['main-flash', true]])
})

test('local renderer supports multi-approval queue, workspace removal, DEVICE_LIMIT guidance, and live status push', () => {
  const html = resolveLocalHostAsset('app://clarvy-local/index.html')
  const js = resolveLocalHostAsset('app://clarvy-local/local.mjs')
  assert.equal(html?.body.includes('id="approval"'), true)
  assert.equal(html?.body.includes('id="approval-detail"'), true)
  assert.equal(html?.body.includes('id="approval-queue"'), true)
  assert.equal(html?.body.includes('id="workspace-list"'), true)
  assert.equal(html?.body.includes('id="device-limit-card"'), true)
  assert.equal(js?.body.includes('pendingApprovalsList'), true)
  assert.equal(js?.body.includes('remove-workspace'), true)
  assert.equal(js?.body.includes('onStatusChange'), true)
  assert.equal(js?.body.includes('DEVICE_LIMIT'), true)
  assert.equal(js?.body.includes('innerHTML'), false)
})

