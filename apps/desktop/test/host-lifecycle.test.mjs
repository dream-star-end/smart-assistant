import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { createHostRuntime } from '../src/host/runtime.mjs'
import { ElectronToHost, HostToElectron } from '../src/host/ipc.mjs'
import { encodeJsonFrame, MuxType } from '../src/tunnel/mux.mjs'
import { createHostSupervisor } from '../src/hostSupervisor.mjs'
import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { TunnelState } from '../src/tunnel/tunnelClient.mjs'
import { createStub18445 } from './fixtures/stub-18445.mjs'
import { LOCAL_BRIDGE_HEADER_CANON } from '../src/host/tokens.mjs'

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

function waitFor(pred, ms = 4_000) {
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

async function withMaster(fn, extra = {}) {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
    expiresIn: extra.expiresIn ?? 3600,
  })
  const port = await stub.listen()
  try {
    return await fn(stub, port)
  } finally {
    await stub.close()
  }
}

test('runtime: mint, bind proxies, mux OPEN_HTTP reaches stub gateway with local-bridge header', { timeout: 20_000 }, async () => {
  await withMaster(async (stub, originPort) => {
    const gatewayPort = await freePort()
    const origin = `https://127.0.0.1:${originPort}`
    const runtime = createHostRuntime({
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
    })
    try {
      await runtime.start(sampleRecord())
      await waitFor(() => runtime.tunnel?.state === TunnelState.REGISTERED, 4_000)
      assert.equal(stub.mints.length, 1)
      await waitFor(() => stub.sessions.some((s) => s.registered), 2_000)
      const session = stub.sessions.find((s) => s.registered)
      stub.sendOpenHttp(session, { path: '/echo', body: Buffer.from('ping') })
      await waitFor(() => session.frames.some((f) => f.type === MuxType.HTTP_END), 2_000)
      const start = session.frames.find((f) => f.type === MuxType.HTTP_RESPONSE_START)
      assert.ok(start)
      assert.equal(JSON.parse(start.payload.toString('utf8')).status, 200)
      const data = session.frames.find((f) => f.type === MuxType.HTTP_DATA)
      assert.equal(data.payload.toString('utf8'), 'ping')

      const envProbe = await new Promise((resolve, reject) => {
        http.get({
          host: '127.0.0.1',
          port: gatewayPort,
          path: '/env-probe',
          headers: { [LOCAL_BRIDGE_HEADER_CANON]: runtime.tokens.localBridge },
        }, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        }).on('error', reject)
      })
      assert.equal(envProbe.hasTrust, false)
      assert.equal(envProbe.hasCid, false)
      assert.equal(envProbe.hasNonce, false)
      assert.equal(envProbe.tokenIsOcV3, false)

      const unauth = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: runtime.status().ports.egress,
          path: '/v1/messages',
          method: 'POST',
        }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        req.on('error', reject)
        req.end('{}')
      })
      assert.equal(unauth, 401)
    } finally {
      await runtime.stop()
    }
  })
})

test('short expires_in refreshes and reconnects the tunnel', { timeout: 20_000 }, async () => {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
    expiresIn: 1,
  })
  const originPort = await stub.listen()
  const gatewayPort = await freePort()
  const origin = `https://127.0.0.1:${originPort}`
  const runtime = createHostRuntime({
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
    refreshLeadMs: 700,
  })
  try {
    await runtime.start(sampleRecord())
    await waitFor(() => runtime.tunnel?.state === TunnelState.REGISTERED, 4_000)
    await waitFor(() => stub.refreshes.length >= 1 && runtime.identity.getGeneration() >= 2, 3_000)
    await waitFor(() => runtime.tunnel?.state === TunnelState.REGISTERED, 4_000)
    assert.ok(stub.refreshes.length >= 1)
    assert.ok(runtime.identity.getGeneration() >= 2)
  } finally {
    await runtime.stop()
    await stub.close()
  }
})

test('hostMain IPC handshake, start, and parent exit tears down Host', { timeout: 20_000 }, async () => {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
  })
  const originPort = await stub.listen()
  const gatewayPort = await freePort()
  const origin = `https://127.0.0.1:${originPort}`
  const child = spawn(process.execPath, [hostMain], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env },
  })
  const messages = []
  child.on('message', (m) => messages.push(m))
  try {
    child.send({ type: ElectronToHost.HELLO, v: 1 })
    await waitFor(() => messages.some((m) => m.type === HostToElectron.HELLO_OK))
    const hello = messages.find((m) => m.type === HostToElectron.HELLO_OK)
    assert.equal(typeof hello.pid, 'number')
    assert.equal(child.spawnargs.join(' ').includes('oc-dv.'), false)
    child.send({
      type: ElectronToHost.START,
      identity: sampleRecord(),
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
    })
    await waitFor(() => messages.some((m) => m.type === HostToElectron.STARTED || m.type === HostToElectron.ERROR), 6_000)
    const err = messages.find((m) => m.type === HostToElectron.ERROR)
    if (err) throw new Error(`host error ${err.code}: ${err.message}`)
    const started = messages.find((m) => m.type === HostToElectron.STARTED)
    assert.ok(started)
    assert.equal(JSON.stringify(started).includes('oc-v3.'), false)

    assert.equal(hello.pid, child.pid)
    assert.equal(child.connected, true)
    // Closing parent IPC is the actual lifecycle event. child.killed only means a signal was sent.
    child.disconnect()
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 3_000)
    assert.equal(child.signalCode, null)
    assert.equal(child.exitCode, 0, 'Host must shut down cleanly after parent IPC disconnect')
  } finally {
    try { child.kill('SIGKILL') } catch { /* */ }
    await stub.close()
  }
})

test('runtime: artifact download failure surfaces failed progress and rejects start instead of fake ready', { timeout: 15_000 }, async () => {
  await withMaster(async (_stub, originPort) => {
    const gatewayPort = await freePort()
    const origin = `https://127.0.0.1:${originPort}`
    const progressEvents = []
    const runtime = createHostRuntime({
      registerOrigin: origin,
      egressOrigin: origin,
      publicOrigin: origin,
      spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
      deviceCaPem: pem('ca.crt'),
      keyringFp: 'abc',
      gatewayCommand: process.execPath,
      gatewayArgs: [stubGateway],
      gatewayPort,
      egressPort: 0,
      masterPort: 0,
      runtimeManifestUrl: `${origin}/api/desktop/runtime-manifest`,
      manifestFetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          v: 1,
          engine: 'ccb',
          artifacts: [
            {
              os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux',
              arch: process.arch === 'arm64' ? 'arm64' : 'x64',
              url: `${origin}/artifacts/missing-runtime.bin`,
              sha256: 'ab'.repeat(32),
            },
          ],
        }),
      }),
      onRuntimeProgress: (p) => progressEvents.push(p),
    })
    try {
      await assert.rejects(
        () => runtime.start(sampleRecord()),
        (err) => err && /[\u4e00-\u9fa5]/.test(err.message),
      )
      assert.equal(runtime.status().started, false)
      assert.equal(runtime.status().runtimeState.stage, 'failed')
      assert.equal(progressEvents.some((p) => p.stage === 'failed'), true)
    } finally {
      await runtime.stop().catch(() => {})
    }
  })
})

// The fixture gateway only echoes WS frames. Run the real supervisor, Host,
// local socket and mTLS mux; the command strings below are never executed.
test('desktop approval modes apply at boot and live; only pending shared decisions reach Web', { timeout: 25_000 }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'clarvy-mode-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withMaster(async (stub, port) => {
    const origin = `https://127.0.0.1:${port}`
    const prompts = []
    const resolved = []
    let statusReplies = 0
    const supervisor = createHostSupervisor({
      identityLoader: async () => sampleRecord(),
      config: {
        registerOrigin: origin, egressOrigin: origin,
        spkiPin: spkiSha256Base64FromPem(pem('origin.crt')), deviceCaPem: pem('ca.crt'),
        keyringFp: 'abc', gatewayCommand: process.execPath, gatewayArgs: [stubGateway],
        gatewayPort: await freePort(), egressPort: 0, masterPort: 0,
        workspaceRoots: [root], permissionMode: 'bypassPermissions',
      },
      onApprovalRequest: info => prompts.push(info),
      onApprovalResolved: info => resolved.push(info),
      onMessage: msg => { if (msg.type === HostToElectron.STATUS) statusReplies++ },
    })
    try {
      await supervisor.start()
      await waitFor(() => supervisor.state === TunnelState.REGISTERED, 8_000)
      const session = stub.sessions.find(s => s.registered)
      stub.sendOpenWs(session)
      const send = frame => session.ws.sendBinary(encodeJsonFrame(MuxType.WS_DATA, 3, {
        opcode: 1, data: Buffer.from(JSON.stringify(frame)).toString('base64'),
      }))
      const received = () => session.frames.filter(f => f.type === MuxType.WS_DATA)
        .map(f => JSON.parse(Buffer.from(JSON.parse(f.payload).data, 'base64')))
      const change = async (permissionMode, allowRemoteApproval) => {
        const before = statusReplies
        assert.equal(supervisor.setApprovalMode({ permissionMode, allowRemoteApproval }), true)
        // IPC ordering barrier, no sleep race against the independent tunnel.
        supervisor.child.send({ type: ElectronToHost.STATUS })
        await waitFor(() => statusReplies > before)
      }
      const request = {
        type: 'outbound.permission_request', toolName: 'Bash', channel: 'webchat',
        peer: { id: 'web-test', kind: 'dm' }, inputJson: { command: 'python build.py' },
        expiresAt: Date.now() + 30 * 60_000,
      }
      send({ ...request, requestId: 'full' })
      await waitFor(() => received().length > 0)
      assert.deepEqual(received().map(f => [f.type, f.requestId, f.behavior]), [
        ['inbound.permission_response', 'full', 'allow'],
      ])
      assert.equal(prompts.length, 0)

      await change('default', true)
      send({ ...request, requestId: 'share' })
      await waitFor(() => prompts.length > 0 && received().length > 1)
      assert.equal(prompts[0].detail.peerId, 'web-test')
      assert.equal(received()[1].type, 'outbound.permission_request')
      assert.equal(received()[1].expiresAt, prompts[0].deadlineAt)
      assert.ok(prompts[0].deadlineAt < request.expiresAt)
      send({ type: 'inbound.permission_response', requestId: 'share', behavior: 'deny', peer: request.peer })
      await waitFor(() => resolved.length > 0 && received().length > 2)
      assert.equal(resolved[0].id, prompts[0].id)
      assert.equal(received()[2].behavior, 'deny')

      await change('default', false)
      send({ ...request, requestId: 'local' })
      await waitFor(() => prompts.length > 1)
      assert.equal(prompts[1].detail.remoteAllowed, false)
      assert.equal(supervisor.sendApprovalResult(prompts[1].id, true), true)
      await waitFor(() => received().length > 3)
      assert.deepEqual(received().slice(3).map(f => [f.type, f.requestId, f.behavior]), [
        ['inbound.permission_response', 'local', 'allow'],
      ])
    } finally {
      await supervisor.stop()
    }
  })
})
