import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { defaultBootstrapCachePath } from '../src/desktopBootstrap.mjs'
import { enrollPlatformName } from '../src/enroll.mjs'
import { createApprovalBridge, classifyPermissionFrame } from '../src/host/approvalBridge.mjs'
import { resolveGatewayProfileDir } from '../src/host/desktopGatewayProfile.mjs'
import { createIdentityBridge } from '../src/host/identityBridge.mjs'
import { createHostRuntime } from '../src/host/runtime.mjs'
import { defaultRuntimeRoot } from '../src/host/runtime/fetchArtifact.mjs'
import { createTokenMinter } from '../src/host/tokenMinter.mjs'
import { classifyDestructiveOp, createApprovalController, isSensitiveCredentialPath } from '../src/host/workspace/approval.mjs'
import { isPathWithinAnyWorkspace, isPathWithinWorkspace, resolveExistingOrAncestorRealpath } from '../src/host/workspace/guard.mjs'
import { normalizeWorkspaceRoots } from '../src/host/workspace/workspaces.mjs'
import { createPowerEventBridge } from '../src/powerEvents.mjs'
import { createOutboundTlsOptions, spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { createFixtureIdentityStore } from '../src/tunnel/identity.mjs'
import { RegisterError, registerDesktopTunnel } from '../src/tunnel/register.mjs'
import { TunnelState, createTunnelClient } from '../src/tunnel/tunnelClient.mjs'
import { attachWssUpgrade } from '../src/tunnel/wss.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')
const stubGateway = path.join(here, 'fixtures/stub-gateway.mjs')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function waitFor(pred, ms = 3_000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve()
      if (Date.now() - start > ms) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 15)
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

function sampleRecord() {
  return {
    deviceId: '11111111-1111-1111-1111-111111111111',
    containerId: 42,
    device_cert: pem('device.crt'),
    device_key: pem('device.key'),
    device_credential: `oc-dv.11111111-1111-1111-1111-111111111111.${'ab'.repeat(32)}`,
  }
}

function createCustom18445({
  upgradeStatus,
  beforeRegisterAck,
  sessionKeptAlive = false,
  expiresIn = 3600,
  refreshedExpiresIn = expiresIn,
  certRenewedOnRefresh = false,
} = {}) {
  let generation = 0
  const upgradeHeaders = []
  const registerFrames = []
  const refreshes = []
  const mints = []
  const sockets = []

  const server = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }, (req, res) => {
    const url = new URL(req.url || '/', 'https://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
      if (req.method === 'POST' && url.pathname === '/api/desktop/token') {
        generation += 1
        mints.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          token: `oc-v3.42.${generation.toString(16).padStart(64, 'a')}`,
          expires_in: expiresIn,
          container_id: 42,
          generation,
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/desktop/token/refresh') {
        generation += 1
        refreshes.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          token: `oc-v3.42.${generation.toString(16).padStart(64, 'c')}`,
          expires_in: refreshedExpiresIn,
          container_id: 42,
          generation,
          ...(sessionKeptAlive ? { session_kept_alive: true } : {}),
          ...(certRenewedOnRefresh ? {
            cert_renewed: true,
            device_cert: pem('device.crt'),
            device_key: pem('device.key'),
            cert_expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
          } : {}),
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    upgradeHeaders.push({ ...req.headers })
    if (upgradeStatus) {
      socket.write(`HTTP/1.1 ${upgradeStatus} Upgrade Required\r\nConnection: close\r\n\r\n`)
      socket.destroy()
      return
    }
    attachWssUpgrade(req, socket, head, {
      onOpen(ws) {
        sockets.push(ws)
        ws.once('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'))
          registerFrames.push(msg)
          const sendOk = () => {
            try {
              ws.sendText(JSON.stringify({
                type: 'register_ok',
                v: 1,
                containerId: 42,
                muxVersion: 1,
                keyringFp: msg.keyringFp || 'abc',
                generation,
              }))
            } catch {
              /* ignore: test socket already closed during delayed ack */
            }
          }
          if (beforeRegisterAck) beforeRegisterAck(ws, sendOk)
          else sendOk()
        })
      },
    })
  })

  return {
    server,
    upgradeHeaders,
    registerFrames,
    refreshes,
    mints,
    sockets,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: async () => {
      for (const s of sockets) {
        try { s.terminate() } catch { /* ignore: already terminated */ }
      }
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

test('P1-09: HTTP 426 Upgrade Required maps to UPDATE_REQUIRED and terminates refresh loop', async () => {
  const srv = createCustom18445({ upgradeStatus: 426 })
  const port = await srv.listen()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  let refreshCalls = 0
  let updateNotice = null
  const client = createTunnelClient({
    identity: createFixtureIdentityStore({
      certPem: pem('device.crt'),
      keyPem: pem('device.key'),
      token: 'oc-v3.42.' + 'a'.repeat(64),
      generation: 1,
    }),
    registerOrigin: `wss://127.0.0.1:${port}/ws/desktop-container-register`,
    egressOrigin: `https://127.0.0.1:${port}`,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    containerId: 42,
    keyringFp: 'fp-1234',
    handler: async () => ({ status: 200, headers: [], body: 'ok' }),
    initialBackoffMs: 25,
    jitter: 0,
    refreshToken: async () => {
      refreshCalls += 1
      return { token: 'oc-v3.42.' + 'b'.repeat(64), generation: 2 }
    },
    onUpdateRequired: (info) => { updateNotice = info },
  })
  try {
    await assert.rejects(
      () => registerDesktopTunnel({
        registerUrl: `wss://127.0.0.1:${port}/ws/desktop-container-register`,
        tls: createOutboundTlsOptions({
          spkiPin: pin,
          deviceCaPem: pem('ca.crt'),
          certPem: pem('device.crt'),
          keyPem: pem('device.key'),
        }),
        identity: createFixtureIdentityStore({
          certPem: pem('device.crt'),
          keyPem: pem('device.key'),
          token: 'oc-v3.42.' + 'a'.repeat(64),
        }),
        containerId: 42,
        keyringFp: 'fp-1234',
      }),
      (err) => err instanceof RegisterError && err.code === 'UPDATE_REQUIRED' && err.status === 426,
    )
    assert.equal(srv.upgradeHeaders[0]['x-desktop-mux-version'], '1')
    assert.equal(srv.upgradeHeaders[0]['x-desktop-keyring-fp'], 'fp-1234')

    client.start()
    await waitFor(() => client.stopped && client.updateRequired)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(client.state, TunnelState.OFFLINE)
    assert.equal(refreshCalls, 0)
    assert.equal(updateNotice?.reason, 'update_required')
  } finally {
    client.stop('done')
    await srv.close()
  }
})

test('P1-09 + P1-13: runtime passes resolvedManifest.keyring_fp and keeps live tunnel alive without double rotation', { timeout: 20_000 }, async () => {
  const srv = createCustom18445({ sessionKeptAlive: true, expiresIn: 1, refreshedExpiresIn: 3600 })
  const port = await srv.listen()
  const gatewayPort = await freePort()
  const origin = `https://127.0.0.1:${port}`
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const manifestDoc = {
    v: 1,
    engine: 'ccb',
    min_version: '1.0.0',
    keyring_fp: 'manifest-live-fp-9999',
    artifacts: [
      {
        os: process.platform === 'win32' ? 'windows' : process.platform,
        arch: process.arch,
        url: `${origin}/ccb-placeholder`,
        sha256: '0'.repeat(64),
        size: 0,
        version: '1.0.0',
      },
    ],
  }
  const runtime = createHostRuntime({
    registerOrigin: origin,
    egressOrigin: origin,
    publicOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    keyringFp: '',
    runtimeManifestUrl: `${origin}/api/desktop/runtime-manifest`,
    manifestFetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(manifestDoc),
    }),
    gatewayCommand: process.execPath,
    gatewayArgs: [stubGateway],
    gatewayPort,
    egressPort: 0,
    masterPort: 0,
    refreshLeadMs: 750,
  })
  try {
    await runtime.start(sampleRecord())
    await waitFor(() => runtime.tunnel?.state === TunnelState.REGISTERED, 4_000)
    assert.equal(srv.registerFrames.length, 1)
    assert.equal(srv.registerFrames[0].keyringFp, 'manifest-live-fp-9999')
    // Wait for first scheduled token refresh
    await waitFor(() => srv.refreshes.length >= 1 && runtime.identity.getGeneration() >= 2, 3_000)
    // Wait briefly to confirm no second duplicate refresh and no dropped reconnect
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(runtime.tunnel.state, TunnelState.REGISTERED)
    assert.equal(srv.registerFrames.length, 1, 'session_kept_alive must not drop or reconnect tunnel')
    assert.equal(srv.refreshes.length, 1, 'one expiring session must trigger exactly one rotation')
    assert.equal(runtime.tunnel.generation, runtime.identity.getGeneration())
  } finally {
    await runtime.stop()
    await srv.close()
  }
})

test('P1-12: stop() and onSuspend() during async handshake never resurrect the tunnel', async () => {
  const acknowledgements = []
  const closed = []
  const srv = createCustom18445({
    beforeRegisterAck(ws, sendOk) {
      const index = acknowledgements.length
      ws.once('close', (code, reason) => { closed[index] = [code, reason.toString()] })
      acknowledgements.push(sendOk)
      if (index >= 2) sendOk()
    },
  })
  const port = await srv.listen()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const mkClient = () => createTunnelClient({
    identity: createFixtureIdentityStore({
      certPem: pem('device.crt'),
      keyPem: pem('device.key'),
      token: 'oc-v3.42.' + 'a'.repeat(64),
      generation: 1,
    }),
    registerOrigin: `wss://127.0.0.1:${port}/ws/desktop-container-register`,
    egressOrigin: `https://127.0.0.1:${port}`,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    containerId: 42,
    keyringFp: 'abc',
    handler: async () => ({ status: 200, headers: [], body: 'ok' }),
    initialBackoffMs: 40,
    jitter: 0,
  })

  const c1 = mkClient()
  const c2 = mkClient()
  try {
    // 1) stop() during pending register_ok
    c1.start()
    await waitFor(() => srv.registerFrames.length >= 1, 2_000)
    c1.stop('user_stop')
    acknowledgements[0]()
    await waitFor(() => closed[0] !== undefined, 2_000)
    assert.deepEqual(closed[0], [1000, 'stopped'])
    assert.equal(c1.stopped, true)
    assert.equal(c1.state, TunnelState.OFFLINE)

    // 2) onSuspend() during pending register_ok, then onResume() cleanly connects
    const beforeFrames = srv.registerFrames.length
    c2.start()
    await waitFor(() => srv.registerFrames.length > beforeFrames, 2_000)
    c2.onSuspend()
    acknowledgements[1]()
    await waitFor(() => closed[1] !== undefined, 2_000)
    assert.deepEqual(closed[1], [1000, 'suspend'])
    assert.equal(c2.state, TunnelState.RECONNECTING)
    c2.onResume()
    await waitFor(() => c2.state === TunnelState.REGISTERED, 2_000)
    assert.equal(c2.state, TunnelState.REGISTERED)
  } finally {
    c1.stop('done')
    c2.stop('done')
    await srv.close()
  }
})

test('P1-13 + P1-16: tokenMinter handles refresh without session (no deadlock) and cert renewal callback', async () => {
  const srv = createCustom18445({ certRenewedOnRefresh: true, expiresIn: 3600 })
  const port = await srv.listen()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const identity = createIdentityBridge(sampleRecord())
  const renewed = []
  const minter = createTokenMinter({
    identity,
    registerOrigin: `https://127.0.0.1:${port}`,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    onCertRenewed: (info) => renewed.push(info),
  })
  try {
    // Calling refresh() before mint() must fall back to mint cleanly without inFlight deadlock.
    const first = await minter.refresh('cold')
    assert.match(first.token, /^oc-v3\.42\./)
    assert.equal(srv.mints.length, 1)
    assert.equal(srv.mints[0].supports_cert_renewal, true)

    // Subsequent refresh receives renewed cert and invokes onCertRenewed.
    const second = await minter.refresh('schedule')
    assert.equal(second.cert_renewed, true)
    assert.equal(renewed.length, 1)
    assert.match(renewed[0].device_cert, /BEGIN CERTIFICATE/)
  } finally {
    minter.stop()
    await srv.close()
  }
})

test('P1-14: ancestor realpath catches symlink escape for new files, allows multi-workspace, and guards sensitive creds', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-p1-14-'))
  const ws1 = path.join(tmp, 'ws1')
  const ws2 = path.join(tmp, 'ws2')
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(ws1, { recursive: true })
  fs.mkdirSync(ws2, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.symlinkSync(outside, path.join(ws1, 'link-out'))
  fs.symlinkSync(path.join(tmp, 'does-not-exist-outside'), path.join(ws1, 'dangling-out'))
  try {
    // New file inside non-existent subdirectory of workspace is allowed
    assert.equal(isPathWithinWorkspace(ws1, path.join(ws1, 'new-dir', 'new-file.txt')), true)
    assert.equal(isPathWithinWorkspace(ws1, 'sub/new-file.txt'), true)
    assert.equal(isPathWithinWorkspace(ws1, '../outside/x.txt'), false)

    // New file through symlink escaping workspace is BLOCKED
    const escapeTarget = path.join(ws1, 'link-out', 'authorized_keys')
    assert.equal(isPathWithinWorkspace(ws1, escapeTarget), false)
    assert.equal(
      classifyDestructiveOp({
        kind: 'Write',
        detail: { toolName: 'Write', path: escapeTarget, workspaceRoots: [ws1, ws2] },
      }).reason,
      'workspace-escape',
    )

    // Dangling symlink pointing outside workspace is BLOCKED
    assert.equal(isPathWithinWorkspace(ws1, path.join(ws1, 'dangling-out', 'x.txt')), false)
    assert.equal(resolveExistingOrAncestorRealpath(path.join(ws1, 'dangling-out', 'x.txt')).includes('does-not-exist-outside'), true)

    // Multi-workspace: 2nd authorized directory is allowed (not workspace-escape)
    assert.equal(isPathWithinAnyWorkspace([ws1, ws2], path.join(ws2, 'src', 'app.ts')), true)
    const bridge = createApprovalBridge({
      approval: createApprovalController({ timeoutMs: 1_000 }),
      workspaceRoots: [ws1, ws2],
    })
    assert.deepEqual(bridge.getWorkspaceRoots(), [ws1, ws2])
    const writeWs2 = bridge.classify({
      toolName: 'Write',
      input: { file_path: path.join(ws2, 'new.txt') },
    })
    assert.notEqual(writeWs2.reason, 'workspace-escape')
    const writeOutside = bridge.classify({
      toolName: 'Write',
      input: { file_path: path.join(outside, 'new.txt') },
    })
    assert.equal(writeOutside.reason, 'workspace-escape')

    // Sensitive credentials outside workspace require approval (Read & read-only Bash)
    for (const sensitive of [
      '~/.ssh/id_rsa',
      '/home/alice/.aws/credentials',
      '/home/alice/.gnupg/secring.gpg',
      '/home/alice/.kube/config',
      '/home/alice/.docker/config.json',
      '/home/alice/.npmrc',
      '/home/alice/.netrc',
      '/home/alice/.git-credentials',
      path.join(outside, '.env'),
      path.join(outside, 'prod.pem'),
      path.join(outside, 'private.key'),
      '/Users/alice/Library/Application Support/Google/Chrome/Default/Cookies',
      'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data',
    ]) {
      assert.equal(isSensitiveCredentialPath(sensitive), true, sensitive)
      const res = classifyPermissionFrame(
        { toolName: 'Read', input: { file_path: sensitive } },
        { workspaceRoots: [ws1, ws2] },
      )
      assert.equal(res.needsApproval, true, `Read ${sensitive}`)
      assert.equal(res.reason, 'sensitive-credential', `Read ${sensitive}`)
    }

    for (const cmd of [
      'cat ~/.ssh/id_rsa',
      'rg secret ~/.aws',
      'ls ~/.gnupg',
      'find ~/.kube',
      'cat "/Users/alice/Library/Application Support/Google/Chrome/Default/Login Data"',
    ]) {
      const res = classifyPermissionFrame(
        { toolName: 'Bash', input: { command: cmd } },
        { workspaceRoots: [ws1, ws2] },
      )
      assert.equal(res.needsApproval, true, cmd)
      assert.equal(res.reason, 'sensitive-credential', cmd)
    }

    // Zero UX degradation: .env/.pem inside authorized workspace, relative files, and ordinary non-sensitive files outside stay read-only auto-allow!
    assert.equal(
      classifyPermissionFrame(
        { toolName: 'Read', input: { file_path: 'README.md' } },
        { workspaceRoots: [ws1, ws2] },
      ).needsApproval,
      false,
    )
    assert.equal(
      classifyPermissionFrame(
        { toolName: 'Read', input: { file_path: path.join(ws2, '.env') } },
        { workspaceRoots: [ws1, ws2] },
      ).needsApproval,
      false,
    )
    assert.equal(
      classifyPermissionFrame(
        { toolName: 'Read', input: { file_path: path.join(outside, 'README.md') } },
        { workspaceRoots: [ws1, ws2] },
      ).needsApproval,
      false,
    )
    assert.equal(
      classifyPermissionFrame(
        { toolName: 'Read', input: { file_path: path.join(outside, '.env.example') } },
        { workspaceRoots: [ws1, ws2] },
      ).needsApproval,
      false,
    )
    // Git --output prefix bypass blocked
    assert.equal(
      classifyDestructiveOp({ kind: 'Bash', command: 'git diff --outpu=/tmp/x' }).needsApproval,
      true,
    )

    // Case-sensitive dedup on Linux vs case-insensitive on Windows
    assert.deepEqual(
      normalizeWorkspaceRoots(['/tmp/Proj', '/tmp/proj'], { platform: 'linux' }),
      ['/tmp/Proj', '/tmp/proj'],
    )
    assert.deepEqual(
      normalizeWorkspaceRoots(['C:\\Proj', 'c:\\proj'], { platform: 'win32' }),
      ['C:\\Proj'],
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1-15: cross-platform persistent paths, Linux enroll platform normalization, and Electron net monitoring', () => {
  assert.equal(
    defaultRuntimeRoot({ platform: 'darwin', env: {}, homeDir: '/Users/alice' }),
    '/Users/alice/Library/Application Support/Clarvy/runtime',
  )
  assert.equal(
    defaultRuntimeRoot({ platform: 'linux', env: { XDG_DATA_HOME: '/home/dev/.data' } }),
    '/home/dev/.data/clarvy/runtime',
  )
  assert.equal(
    defaultRuntimeRoot({ platform: 'linux', env: { HOME: '/home/dev' } }),
    '/home/dev/.local/share/clarvy/runtime',
  )
  assert.equal(
    resolveGatewayProfileDir({ platform: 'darwin', env: {}, homeDir: '/Users/alice' }),
    '/Users/alice/Library/Application Support/Clarvy/gateway',
  )
  assert.equal(
    resolveGatewayProfileDir({ platform: 'linux', env: { HOME: '/home/dev' } }),
    '/home/dev/.local/share/clarvy/gateway',
  )
  assert.equal(
    defaultBootstrapCachePath({ platform: 'linux', env: { HOME: '/home/dev' } }),
    '/home/dev/.cache/clarvy/bootstrap.json',
  )

  assert.equal(enrollPlatformName('darwin'), 'macos')
  assert.equal(enrollPlatformName('win32'), 'windows')
  assert.equal(enrollPlatformName('linux'), 'sim')

  // Electron net has isOnline() (no .on()), plus interface swap detection
  let online = true
  let ifaceIp = '192.168.1.10'
  const powerMonitor = new EventEmitter()
  const events = []
  const bridge = createPowerEventBridge({
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
    onNetworkChange: () => events.push('network_change'),
    networkInterfaces: () => ({
      en0: [{ address: ifaceIp, family: 'IPv4', internal: false }],
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    }),
  })
  try {
    bridge.attachElectron({
      powerMonitor,
      net: { isOnline: () => online },
      pollIntervalMs: 60_000,
    })
    assert.deepEqual(events, [])
    powerMonitor.emit('suspend')
    powerMonitor.emit('resume')
    assert.deepEqual(events, ['suspend', 'resume'])

    // Offline -> online transition detected via net.isOnline()
    online = false
    bridge.checkNetworkNow()
    assert.deepEqual(events, ['suspend', 'resume', 'network_change'])
    online = true
    bridge.checkNetworkNow()
    assert.deepEqual(events, ['suspend', 'resume', 'network_change', 'network_change'])

    // VPN/WiFi IP swap while staying online detected via interface fingerprint
    ifaceIp = '10.8.0.2'
    bridge.checkNetworkNow()
    assert.equal(events.length, 5)
    // No change -> no spurious event
    bridge.checkNetworkNow()
    assert.equal(events.length, 5)

    // Renderer online/offline status forwarding
    bridge.notifyNetworkStatus(false)
    assert.equal(events.length, 6)
    bridge.notifyNetworkStatus(false)
    assert.equal(events.length, 6)
    bridge.notifyNetworkStatus(true)
    assert.equal(events.length, 7)
  } finally {
    bridge.detach()
  }
})
