import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import { createHostSupervisor } from '../src/hostSupervisor.mjs'
import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { TunnelState } from '../src/tunnel/tunnelClient.mjs'
import { createStub18445 } from './fixtures/stub-18445.mjs'
import { EventEmitter } from 'node:events'
import { ElectronToHost, HostToElectron, HOST_IPC_VERSION } from '../src/host/ipc.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')
const stubGateway = path.join(here, 'fixtures/stub-gateway.mjs')
const hostMain = path.join(here, '../src/host/hostMain.mjs')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function sampleRecord() {
  return {
    deviceId: '11111111-1111-1111-1111-111111111111',
    containerId: 42,
    device_cert: pem('device.crt'),
    device_key: pem('device.key'),
    device_credential: `oc-dv.11111111-1111-1111-1111-111111111111.${'ab'.repeat(32)}`,
  }
}

function waitFor(pred, ms = 5_000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve()
      if (Date.now() - start > ms) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 25)
    }
    tick()
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

test('supervisor spawn + stop makes Host exit; identity is not on argv/env', { timeout: 20_000 }, async () => {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
  })
  const originPort = await stub.listen()
  const gatewayPort = await freePort()
  const origin = `https://127.0.0.1:${originPort}`
  const states = []
  const supervisor = createHostSupervisor({
    execPath: process.execPath,
    hostEntry: hostMain,
    identityLoader: async () => sampleRecord(),
    config: {
      registerOrigin: origin,
      egressOrigin: origin,
      spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
      deviceCaPem: pem('ca.crt'),
      keyringFp: 'abc',
      gatewayCommand: process.execPath,
      gatewayArgs: [stubGateway],
      gatewayPort,
      egressPort: 0,
      masterPort: 0,
    },
    onState: (s) => states.push(s),
    stopTimeoutMs: 2_000,
  })
  await supervisor.start()
  try {
    await waitFor(() => supervisor.pid > 0)
    const child = supervisor.child
    const envText = JSON.stringify(child.spawnfile) + child.spawnargs.join(' ')
    assert.equal(envText.includes('oc-dv.'), false)
    assert.equal(envText.includes('BEGIN CERTIFICATE'), false)
    await waitFor(() => states.includes(TunnelState.REGISTERED) || supervisor.lastStatus?.started, 6_000)
  } finally {
    const child = supervisor.child
    try {
      await supervisor.stop()
      assert.ok(child, 'supervisor lost the host before shutdown')
      await waitFor(() => child.exitCode != null || child.signalCode != null)
      assert.equal(child.exitCode, 0, 'Host should handle shutdown without a forced kill')
    } finally {
      await stub.close()
    }
  }
})

test('parent helper exit causes hostMain to exit via disconnect/ppid watch', { timeout: 20_000 }, async (t) => {
  // Closing the helper's stdout is not a portable completion signal for its
  // child. The actual Host publishes its own exit receipt, independently of IPC.
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'clarvy-host-exit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const receipt = path.join(dir, 'exit.json')
  const observeHost = `
    import { renameSync, writeFileSync } from 'node:fs'
    const receipt = ${JSON.stringify(receipt)}
    process.once('exit', code => {
      writeFileSync(receipt + '.tmp', JSON.stringify({ pid: process.pid, code }))
      renameSync(receipt + '.tmp', receipt)
    })
    // Keep a handle live: a missing shutdown must fail, not exit on an empty loop.
    setTimeout(() => process.exit(72), 12000)
    await import(${JSON.stringify(pathToFileURL(hostMain).href)})
  `
  const helper = `
    import { spawn } from 'node:child_process'
    import { writeSync } from 'node:fs'
    const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(observeHost)}],
      // On Windows libuv kills non-detached children with the helper's job
      // object. Keep the Host alive to exercise its real IPC disconnect handler.
      { detached: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    child.on('message', (m) => {
      if (m.type !== '${HostToElectron.HELLO_OK}' || m.pid !== child.pid || m.v !== ${HOST_IPC_VERSION}) return
      writeSync(1, 'hello-ok:' + child.pid + '\\n')
      process.exit(0)
    })
    child.send({ type: '${ElectronToHost.HELLO}', v: ${HOST_IPC_VERSION} })
    setTimeout(() => process.exit(71), 5000)
  `
  const parent = spawn(process.execPath, ['--input-type=module', '-e', helper], { stdio: ['ignore', 'pipe', 'inherit'] })
  let report = ''
  parent.stdout.setEncoding('utf8').on('data', chunk => { report += chunk })
  const code = await new Promise((resolve, reject) => {
    parent.once('error', reject)
    parent.once('close', resolve)
  })
  assert.equal(code, 0, 'helper must complete the handshake before exiting')
  assert.match(report, /^hello-ok:[1-9]\d*\r?\n$/)
  const pid = Number(report.slice('hello-ok:'.length).trim())
  await waitFor(() => fs.existsSync(receipt), 13_000)
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), { pid, code: 0 })
})

function makeFakeChild(pid = 5555) {
  const ee = new EventEmitter()
  const sent = []
  let throwOnSend = null
  const child = Object.assign(ee, {
    pid,
    connected: true,
    exitCode: null,
    signalCode: null,
    killed: false,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    send(msg, cb) {
      if (throwOnSend) {
        if (typeof cb === 'function') {
          cb(throwOnSend)
          return false
        }
        throw throwOnSend
      }
      sent.push(msg)
      if (typeof cb === 'function') cb(null)
      return true
    },
    kill() {
      child.killed = true
      child.connected = false
      child.exitCode = 0
      child.emit('exit', 0, null)
    },
    _sent: sent,
    _failSend(err) {
      throwOnSend = err
    },
  })
  return child
}

test('supervisor send() handles disconnected child and EPIPE without throwing', async () => {
  const fakeChild = makeFakeChild(7001)
  const errors = []
  const supervisor = createHostSupervisor({
    forkImpl: () => fakeChild,
    onError: (e) => errors.push(e),
    versions: { node: process.versions.node },
  })
  await supervisor.start()
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  fakeChild._failSend(epipe)
  assert.doesNotThrow(() => supervisor.sendPower('suspend'))
  fakeChild.connected = false
  assert.equal(supervisor.setWorkspace(['/w/proj']), false)
  assert.equal(errors.length, 0)
  fakeChild.exitCode = 0
  await supervisor.stop()
})

test('supervisor setWorkspace replays roots after Host restart and tracks HOST_ERROR', async () => {
  const children = []
  const hostErrors = []
  const supervisor = createHostSupervisor({
    forkImpl: () => {
      const c = makeFakeChild(7100 + children.length)
      children.push(c)
      return c
    },
    identityLoader: async () => sampleRecord(),
    config: { registerOrigin: 'https://127.0.0.1:1', egressOrigin: 'https://127.0.0.1:1', spkiPin: 'a'.repeat(44) },
    workspaceRoots: ['/w/initial'],
    onHostError: (err) => hostErrors.push(err),
    versions: { node: process.versions.node },
  })
  await supervisor.start()
  assert.equal(supervisor.isRunning(), true)
  const first = children[0]
  first.emit('message', { type: HostToElectron.HELLO_OK, v: 1, pid: first.pid })
  const startMsg1 = first._sent.find((m) => m.type === ElectronToHost.START)
  assert.deepEqual(startMsg1.config.workspaceRoots, ['/w/initial'])

  supervisor.setWorkspace(['/w/proj-a', '/w/proj-b'])
  const wsMsg = first._sent.find((m) => m.type === ElectronToHost.SET_WORKSPACE)
  assert.deepEqual(wsMsg.roots, ['/w/proj-a', '/w/proj-b'])

  first.emit('message', { type: HostToElectron.ERROR, code: 'GATEWAY_ENTRY_MISSING', message: 'missing gateway' })
  assert.equal(hostErrors.length, 1)
  assert.equal(hostErrors[0].code, 'GATEWAY_ENTRY_MISSING')
  assert.equal(supervisor.lastError.code, 'GATEWAY_ENTRY_MISSING')
  assert.equal(supervisor.getStatus().lastError.code, 'GATEWAY_ENTRY_MISSING')

  // Simulate crash + restart: latest workspaceRoots must be replayed on HELLO_OK -> START
  first.connected = false
  first.exitCode = 1
  first.emit('exit', 1, null)
  await waitFor(() => children.length >= 2, 3_000)
  const second = children[1]
  second.emit('message', { type: HostToElectron.HELLO_OK, v: 1, pid: second.pid })
  const startMsg2 = second._sent.find((m) => m.type === ElectronToHost.START)
  assert.deepEqual(startMsg2.config.workspaceRoots, ['/w/proj-a', '/w/proj-b'])

  second.exitCode = 0
  await supervisor.stop()
  assert.equal(supervisor.isRunning(), false)
})

test('supervisor gatewayBroker spawns gateway on START_GATEWAY and kills it on stop() and Host exit', async () => {
  const children = []
  const spawnedGateways = []
  const gwStates = []
  const supervisor = createHostSupervisor({
    forkImpl: () => {
      const c = makeFakeChild(7200 + children.length)
      children.push(c)
      return c
    },
    gatewayBroker: {
      spawn(spec) {
        let exitCb = null
        let killed = false
        const rec = {
          spec,
          pid: 9000 + spawnedGateways.length,
          get killed() { return killed },
          kill() {
            killed = true
            exitCb?.({ code: 0, signal: 'SIGTERM' })
          },
          onExit(cb) {
            exitCb = cb
          },
        }
        spawnedGateways.push(rec)
        return rec
      },
    },
    onGatewayState: (st) => gwStates.push(st),
    versions: { node: process.versions.node },
  })
  await supervisor.start()
  const hostChild = children[0]
  hostChild.emit('message', {
    type: HostToElectron.START_GATEWAY,
    requestId: 'req-gw-1',
    entryPath: '/app/dist/desktop-gateway/index.mjs',
    env: { OPENCLAUDE_GATEWAY_PORT: '18789', OC_DESKTOP_BOOT_ID: 'a'.repeat(32) },
    cwd: '/w/proj',
  })
  assert.equal(spawnedGateways.length, 1)
  assert.equal(spawnedGateways[0].spec.entryPath, '/app/dist/desktop-gateway/index.mjs')
  const startedEv = hostChild._sent.find((m) => m.type === ElectronToHost.GATEWAY_EVENT && m.event === 'started')
  assert.equal(startedEv.requestId, 'req-gw-1')
  assert.equal(startedEv.pid, 9000)
  assert.equal(gwStates.some((s) => s.running === true && s.port === 18789), true)

  assert.equal(gwStates.at(-1).executionReady, false)
  hostChild.emit('message', { type: HostToElectron.GATEWAY_STATE, running: true, executionReady: true, bootId: 'b'.repeat(32) })
  assert.equal(gwStates.at(-1).executionReady, false)
  hostChild.emit('message', { type: HostToElectron.GATEWAY_STATE, running: true, executionReady: true, bootId: 'a'.repeat(32) })
  const confirmed = gwStates.at(-1)
  assert.equal(confirmed.executionReady, true)
  hostChild.emit('message', { type: HostToElectron.STARTED, started: true, ports: { gateway: 18789 } })
  assert.equal(gwStates.at(-1), confirmed)
  hostChild.emit('message', { type: HostToElectron.STOP_GATEWAY, requestId: 'stale' })
  assert.equal(spawnedGateways[0].killed, false)
  hostChild.emit('message', { type: HostToElectron.START_GATEWAY, requestId: 'req-gw-2', entryPath: '/app/gw.mjs' })
  assert.equal(spawnedGateways[0].killed, true)
  assert.equal(gwStates.at(-1).executionReady, false)
  hostChild.emit('message', { type: HostToElectron.STOP_GATEWAY, requestId: 'req-gw-1' })
  assert.equal(spawnedGateways[1].killed, false)

  // Stop supervisor -> active gateway must be killed to prevent orphan
  hostChild.exitCode = 0
  await supervisor.stop()
  assert.equal(spawnedGateways[1].killed, true)
})

test('utilityProcess without Node exit fields receives HELLO, a single START and shutdown waits for exit', async () => {
  const messages = []
  const proc = Object.assign(new EventEmitter(), {
    postMessage: msg => messages.push(msg),
    kill: () => proc.emit('exit', 0),
  })
  const supervisor = createHostSupervisor({
    utilityProcess: { fork: () => proc },
    versions: { electron: '43.0.0' },
    identityLoader: async () => sampleRecord(),
    config: { registerOrigin: 'https://127.0.0.1:1' },
  })
  await supervisor.start()
  proc.emit('message', { type: HostToElectron.READY, v: 1 })
  assert.ok(messages.some(m => m.type === ElectronToHost.HELLO))
  proc.emit('message', { type: HostToElectron.HELLO_OK, v: 1 })
  proc.emit('message', { type: HostToElectron.HELLO_OK, v: 1 })
  assert.equal(messages.filter(m => m.type === ElectronToHost.START).length, 1)
  assert.equal(supervisor.setWorkspace(['/work']), true)
  assert.deepEqual(messages.at(-1).roots, ['/work'])
  let ended = false
  const stop = supervisor.stop().then(() => { ended = true })
  proc.emit('message', { type: HostToElectron.STOPPED })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(messages.at(-1).type, ElectronToHost.SHUTDOWN)
  assert.equal(ended, false)
  proc.emit('exit', 0)
  await stop
  assert.equal(ended, true)
})

test('stopping while restoring an identity cannot start a host in the next profile', async () => {
  let loaded
  const supervisor = createHostSupervisor({
    identityLoader: () => new Promise(resolve => { loaded = resolve }),
    forkImpl: () => { throw new Error('must not spawn') },
  })
  const starting = supervisor.start()
  await supervisor.stop()
  loaded(sampleRecord())
  await starting
  assert.equal(supervisor.isRunning(), false)
})
