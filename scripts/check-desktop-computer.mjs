// node --import tsx --test scripts/check-desktop-computer.mjs
// Exercise the production catalog, Gateway, permission bridge, private IPC
// state machine and executor. Only the OS, human decisions and model are stubs.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { desktopComputerPortForTurn, handleLaneHostPermission, spawnOrClaimLaneToolHost } from '../packages/gateway/src/remotePool/remoteToolHostLifecycle.ts'
import { compileCc5ToolCatalog } from '../packages/gateway/src/execEnv/remoteToolCatalog.ts'
import { createComputerRuntime } from '../apps/desktop/src/computer-runtime.mjs'
import { createComputerController } from '../apps/desktop/src/pilot/computer.mjs'
import { createUtilityProcessGatewayBroker } from '../apps/desktop/src/hostSupervisor.mjs'
import { createApprovalController } from '../apps/desktop/src/host/workspace/approval.mjs'
import { createApprovalBridge } from '../apps/desktop/src/host/approvalBridge.mjs'
import { createPendingApprovalStore } from '../apps/desktop/src/approvalWindow.mjs'

for (const platform of ['win32', 'darwin']) {
  test(`Agent tool → utility IPC → app → approval → observed result / interrupt: ${platform}`, async t => {
    const parent = new EventEmitter()
    const child = new EventEmitter()
    parent.postMessage = value => queueMicrotask(() => child.emit('message', structuredClone(value)))
    child.postMessage = value => queueMicrotask(() => parent.emit('message', { data: structuredClone(value) }))
    child.kill = () => child.emit('exit', 0)
    const requests = []
    const actions = []
    const window = {
      id: '101:123', app: platform === 'win32' ? 'Notepad' : 'TextEdit', title: 'Example',
      bounds: { x: 10, y: 20, width: 320, height: 240 },
    }
    const screen = { window: null, activity: 100, windows: [], controls: [
      { id: 'btn', name: '设置', enabled: true, role: 'button', x: 10, y: 20, width: 20, height: 20 },
      { id: 'delete', name: '删除', enabled: true, role: 'button', x: 40, y: 20, width: 20, height: 20 },
    ] }
    const device = {
      listWindows: async () => screen.windows,
      observe: async () => {
        if (!screen.window) throw new Error('PILOT_NO_TARGET')
        return structuredClone(screen)
      },
      async act(item) {
        actions.push(item.type)
        screen.controls[0].selected = true
        return { ok: true }
      },
      stop() {}, dispose() {},
    }
    const launch = async () => {
      screen.window = window
      screen.windows = [window]
      actions.push('open')
      return { ok: true }
    }
    const runtime = createComputerRuntime({
      driverFactory: () => device, platform, paint() {}, powerMonitor: new EventEmitter(), screen: new EventEmitter(),
      controllerFactory: opts => createComputerController({ ...opts, launch, wait: async () => {} }),
      desktopCapturer: {
        getSources: async () => [{ name: 'Example', id: 'window:123:0', thumbnail: {
          getSize: () => window.bounds, isEmpty: () => false, toJPEG: () => Buffer.alloc(320_000, 1),
        } }],
      },
      globalShortcut: { register: () => true, unregister: () => {} },
    })
    t.after(() => runtime.dispose())
    let baseEnv
    const utility = { fork(_entry, _argv, { env }) { baseEnv = env; return child } }
    const broker = createUtilityProcessGatewayBroker(utility, proc => runtime.attach(proc, () => true))
    const handle = broker.spawn({ entryPath: 'fixture', env: { OPENCLAUDE_DESKTOP_EXEC_ENV: '1' } })
    t.after(() => handle.kill())
    const cards = createPendingApprovalStore()
    const approval = createApprovalController({ prompt: request => {
      const card = cards.add(request)
      requests.push({ kind: request.classified, peer: card.sessionId, label: card.detailText })
      queueMicrotask(() => {
        const decision = cards.resolve(card.opId, request.classified !== 'computer-critical')
        if (decision.approved) approval.approve(card.opId)
        else approval.deny(card.opId)
      })
    } })
    const bridge = createApprovalBridge({ approval })
    const turn = { abort: new AbortController(), onPermission: async req => {
      const record = bridge.dispatchOutbound(JSON.stringify({
        type: 'outbound.permission_request', agentId: 'main', channel: 'webchat', peer: { kind: 'dm', id: 'example' },
        requestId: req.requestId, toolName: req.toolName, toolUseId: req.toolUseId, inputJson: req.input,
      }))
      assert.equal(record.forward, false)
      return (await record.completion).response
    } }
    const main = { agentId: 'main', sessionKey: 'agent:main:webchat:dm:example' }
    const { host } = await spawnOrClaimLaneToolHost({
      driverId: 'codex', laneOptions: {}, baseEnv, env: {}, executionRoot: process.cwd(),
      profile: { cwd: process.cwd(), mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      computerPort: desktopComputerPortForTurn(main, {}, false, baseEnv, parent),
      onPermission: raw => handleLaneHostPermission({ raw, turn, isStopping: () => false }),
    })
    t.after(() => host.close())
    const catalog = compileCc5ToolCatalog(await host.tools())
    const name = catalog.clientNameByRemoteName.mcp__ocbridge__Computer
    assert.equal(name, 'Computer')
    const run = async (args, error = false) => {
      const res = await host.execute(name, args, { nativeSessionId: 'test', turnKey: 'b'.repeat(64), toolUseId: randomUUID() })
      assert.equal(res.isError, error, res.content[0].text)
      if (error) return
      return { ...JSON.parse(res.content[0].text), image: res.content[1]?.data }
    }
    assert.deepEqual((await run({ action: 'list' })).windows, [])
    const opened = await run({ action: 'open', app: '记事本' })
    const shot = await run({ action: 'screenshot', frame: opened.frame })
    assert.equal(Buffer.from(shot.image, 'base64').length, 320000)
    const clicked = await run({ action: 'click', frame: shot.frame, ref: 'c1' })
    assert.equal(clicked.controls[0].selected, true)
    await run({ action: 'click', frame: clicked.frame, ref: 'c2' }, true)
    assert.deepEqual(actions, ['open', 'click'])
    assert.deepEqual(requests.map(x => x.kind), ['computer-access', 'computer-access', 'computer-capture', 'computer-critical'])
    assert.ok(requests.every(x => x.peer === 'example'))
    assert.equal(cards.size, 0)
    runtime.stop()
    await run({ action: 'list' }, true)
    assert.equal(parent.listenerCount('message'), 0)
  })
}
