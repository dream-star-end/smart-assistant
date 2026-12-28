// Run from the checkout with the exact installed gateway, never a development
// entry or an optional fallback. No account, model traffic or real user folder.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyGatewayHealth } from '../src/host/desktopExecution.mjs'
import { attachComputerChannel } from '../src/computer-channel.mjs'
import { createComputerController } from '../src/pilot/computer.mjs'
import { DESKTOP_ROUTE_CONTRACT_VERSION, DESKTOP_ROUTE_VERSION_HEADER } from '../src/host/desktopRouteContract.mjs'
import { createIdentityBridge } from '../src/host/identityBridge.mjs'
import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { generateTlsFixtures } from '../test/fixtures/tls/generate.mjs'

// Check the runner separately from the app. A missing SQLite API must not
// masquerade as a desktop profile or gateway health failure.
const sqlite = await import('node:sqlite').catch(() => null)
assert.equal(typeof sqlite?.DatabaseSync?.prototype?.function, 'function',
  `Desktop first-turn smoke requires node:sqlite DatabaseSync.function (Node >=22.13; runner ${process.version})`)

const gatewayEntry = path.resolve(process.argv[2])
assert.ok(fs.statSync(gatewayEntry).isFile(), 'expected a packaged gateway file')
// Load the launch, proxy, WS and approval code that shipped beside this bundle.
// Only test identity setup, the expected protocol and the simulated relay come
// from the checkout/build worker. Missing unpacked modules must fail the gate.
const hostDir = path.resolve(path.dirname(gatewayEntry), '../../src/host')
const host = name => import(pathToFileURL(path.join(hostDir, name + '.mjs')).href)
const { createGatewayProcess } = await host('gatewayProcess')
const { buildWorkspaceEnv } = await host('workspace/workspaceEnv')
const { createMasterProxy } = await host('localProxy')
const { connectLoopbackWs } = await host('muxForward')
const { createLahToken, createLahGwToken, createLocalBridgeToken } = await host('tokens')
const { buildPermissionResponse, permissionRequestFromFrame } = await host('approvalBridge')
const { createTurnRelay } = await import(pathToFileURL(path.resolve(process.argv[3])).href)
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function smoke(root, bound, pem, noFolders = false) {
  const sessionId = 'webdesktop' + (noFolders ? 'empty' : bound ? 'bound' : 'isolated')
  const profile = path.join(root, 'profile')
  const project = path.join(root, '测试 project')
  const isolated = path.join(profile, 'workspace', 'sessions', sessionId)
  const target = path.join(bound ? project : isolated, 'note.txt')
  const outside = path.join(root, 'outside.txt')
  const roots = path.join(root, 'roots.json')
  const deviceDefault = path.join(root, 'last opened project')
  fs.mkdirSync(deviceDefault)
  fs.mkdirSync(project)
  // Real Host sets a device-wide cwd even when this *chat* has no binding.
  // Neither that folder nor the process cwd should capture relative writes.
  const device = buildWorkspaceEnv({ roots: noFolders ? [] : bound ? [deviceDefault, project] : [deviceDefault] })
  fs.writeFileSync(roots, JSON.stringify({ version: 1, projects: bound ? { example: project } : {} }))
  fs.writeFileSync(outside, 'untouched')
  const content = 'fixture-' + randomUUID()
  const replyText = 'PONG-' + randomUUID()
  // Leave one run strictly headless. The other uses the real Gateway tool,
  // RPC, permission frames and frame ownership, with a simulated OS adapter.
  let desktopApprovals = 0
  const computer = bound || noFolders
  const calls = [
    { name: 'Write', args: { file_path: 'note.txt', content }, check(result) {
      assert.ok(!result.isError, result.content[0].text)
      assert.equal(fs.readFileSync(target, 'utf8'), content)
    } },
    { name: 'Read', args: { file_path: 'note.txt' }, check(result) {
      assert.ok(!result.isError, result.content[0].text)
      assert.ok(result.content[0].text.includes(content))
    } },
    { name: 'Write', args: { file_path: 'denied.txt', content }, check(result) {
      assert.equal(result.isError, true)
      assert.equal(fs.existsSync(path.join(path.dirname(target), 'denied.txt')), false)
    } },
    ...['Read', 'Write'].map(name => ({
      name, args: { file_path: outside, ...(name === 'Write' ? { content } : {}) },
      check(result) {
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /Workspace boundary violation/)
        assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched')
      },
    })),
  ]
  if (computer) calls.push({
    name: 'Computer', args: { action: 'list' },
    check(result) {
      assert.ok(!result.isError, result.content[0].text)
      const view = JSON.parse(result.content[0].text)
      assert.deepEqual(view.windows, [{ ref: 'w1', app: 'Editor' }])
      assert.equal(typeof view.frame, 'string')
    },
  })
  const queue = path.join(profile, 'v3-master-retry.d')
  const pending = () => fs.readdirSync(queue).filter(name => name.endsWith('.json'))
  const relay = createTurnRelay({
    sessionId, calls, replyText,
    verifyStaged() {
      const names = pending()
      assert.equal(names.length, 1, 'expected one staged reply before master acknowledgement')
      const { payload } = JSON.parse(fs.readFileSync(path.join(queue, names[0]), 'utf8'))
      assert.equal(payload.sessionId, sessionId)
      assert.ok(payload.text.includes(replyText))
    },
  })
  const identity = createIdentityBridge({
    deviceId: '00000000-0000-4000-8000-000000000001', containerId: 7,
    device_cert: pem('device.crt'), device_key: pem('device.key'),
    device_credential: 'oc-dv.00000000-0000-4000-8000-000000000001.' + 'ab'.repeat(32),
  })
  identity.setSession('oc-v3.7.' + 'e'.repeat(64), 1, 7)
  const upstream = https.createServer({
    key: pem('origin.key'), cert: pem('origin.crt'), ca: pem('ca.crt'), minVersion: 'TLSv1.3',
    requestCert: true, rejectUnauthorized: true,
  })
  let gateway, master, ws, timeout
  let approvalCount = 0, text = '', sent = false
  const localBridgeToken = createLocalBridgeToken()
  const lahGwToken = createLahGwToken()
  const failure = new Promise((_, reject) => {
    upstream.on('request', async (req, res) => {
      try {
        assert.ok(req.socket.authorized)
        const url = req.url.split('?')[0]
        if (url.includes('/remote-relay/')) {
          assert.equal(req.headers[DESKTOP_ROUTE_VERSION_HEADER], String(DESKTOP_ROUTE_CONTRACT_VERSION))
        }
        if (url.endsWith('/stream')) {
          res.writeHead(404).end() // negotiate the real polling transport
          return
        }
        let buf = ''
        for await (const chunk of req) buf += chunk
        const response = await relay.handle(url, buf ? JSON.parse(buf) : {})
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(response))
      } catch (error) {
        res.writeHead(500).end()
        reject(error)
      }
    })
    timeout = setTimeout(() => reject(new Error('first turn timeout: ' + JSON.stringify(relay.progress()))), 65_000)
  })
  function firstTurn(port) {
    return new Promise((resolve, reject) => {
      ws = connectLoopbackWs({ port, path: '/ws', localBridgeToken })
      const send = frame => ws.send(1, Buffer.from(JSON.stringify(frame)))
      ws.on('error', reject)
      ws.on('close', () => reject(new Error('socket closed before final')))
      ws.on('message', data => {
        try {
          const frame = JSON.parse(String(data))
          if (frame.type === 'outbound.error') throw new Error(frame.code + ': ' + frame.message)
          if (frame.connectionChallenge) {
            assert.ok(!sent)
            sent = true
            send(relay.message(frame.connectionChallenge))
          }
          const permission = permissionRequestFromFrame(frame)
          if (permission?.toolName === 'Computer') {
            assert.equal(computer, true)
            assert.equal(++desktopApprovals, 1)
            assert.equal(permission.input.computerReason, 'computer-access')
            assert.equal(typeof permission.input.summary, 'string')
            send(buildPermissionResponse(permission, { approved: true }))
          } else if (permission) {
            assert.equal(permission.toolName, 'Write')
            const approved = approvalCount === 0
            assert.deepEqual(permission.input, calls[approved ? 0 : 2].args)
            assert.ok(++approvalCount <= 2)
            send(buildPermissionResponse(permission, { approved }))
          }
          if (frame.type !== 'outbound.message') return
          text += (frame.blocks ?? []).map(block => block.text ?? '').join('')
          if (frame.isFinal) {
            assert.equal(frame.peer.id, sessionId)
            assert.ok(text.includes(replyText), 'missing model reply')
            resolve()
          }
        } catch (error) { reject(error) }
      })
    })
  }
  try {
    const originPort = await listen(upstream)
    master = createMasterProxy({
      port: 0, lahGwToken, localBridgeToken, identity, registerOrigin: 'https://127.0.0.1:' + originPort,
      spkiPin: spkiSha256Base64FromPem(pem('origin.crt')), deviceCaPem: pem('ca.crt'),
    })
    await master.start()
    const reservation = net.createServer()
    const gatewayPort = await listen(reservation)
    await new Promise(resolve => reservation.close(resolve))
    gateway = createGatewayProcess({
      // Exercise resolution of the installed entry, not the development
      // override (which is deliberately ignored by the installed Host).
      broker: {
        spawn({ entryPath, env, cwd }) {
          assert.equal(path.normalize(entryPath), gatewayEntry)
          const portShim = new URL('../test/fixtures/desktop-parent-port.mjs', import.meta.url)
          const child = spawn(process.execPath, computer ? ['--import', portShim.href, entryPath] : [entryPath], {
            env: computer ? { ...env, OC_DESKTOP_COMPUTER_USE: '1' } : env, cwd,
            stdio: computer ? ['ignore', 'ignore', 'inherit', 'ipc'] : ['ignore', 'ignore', 'inherit'], windowsHide: true,
          })
          if (computer) {
            const channel = attachComputerChannel({
              child: Object.assign(child, { postMessage: msg => child.send(msg) }),
              enabled: () => true, controller: createComputerController({
                platform: 'win32', driver: {
                  listWindows: async () => [{ id: '1:2', app: 'Editor', title: 'Not shared' }],
                  stop() {}, dispose() {},
                },
              }),
            })
            child.once('exit', channel.dispose)
          }
          return {
            pid: child.pid,
            kill() { child.kill() },
            onExit(callback) {
              child.once('error', () => callback({ code: 1 }))
              child.once('exit', (code, signal) => callback({ code, signal }))
            },
          }
        },
      },
      gatewayPort, cwd: device.spawn.cwd, masterProxyPort: master.port, egressProxyPort: originPort,
      containerId: 7, userId: 42, authorityKeyring: relay.authorityKeyring,
      localBridgeToken, lahGwToken, lahToken: createLahToken(),
      baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
      extraEnv: { ...device.extraEnv, OPENCLAUDE_HOME: profile, OPENCLAUDE_PROJECT_ROOTS_FILE: roots },
    })
    const health = await Promise.race([gateway.start(), failure])
    assert.equal(gateway.degraded, false)
    const check = verifyGatewayHealth(health?.raw, gateway.lastEnv.OC_DESKTOP_BOOT_ID)
    assert.ok(check.ok, check.code)
    await Promise.race([firstTurn(gatewayPort), failure])
    relay.verify()
    assert.deepEqual(pending(), [], 'retry queue not cleared after acknowledged delivery')
    assert.equal(approvalCount, 2)
    assert.equal(desktopApprovals, computer ? 1 : 0)
    if (computer) console.log('[desktop-turn] Computer list permission and sanitized window receipt verified')
    assert.equal(gateway.spawnLog.length, 1)
    assert.equal(fs.existsSync(isolated), !bound)
    assert.equal(fs.existsSync(path.join(deviceDefault, 'note.txt')), false)
    console.log('[desktop-turn] PASS', sessionId, 'boot verified, newTurn, approved and denied writes, readback, outside read/write denied, staged reply, master ACK, empty retry queue, text and final')
  } finally {
    clearTimeout(timeout)
    ws?.terminate()
    await gateway?.stop()
    await master?.stop()
    upstream.closeAllConnections()
    upstream.close()
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-turn-'))
try {
  const tls = generateTlsFixtures(path.join(temp, 'tls'))
  const pem = name => fs.readFileSync(path.join(tls, name), 'utf8')
  for (const bound of [false, true]) await smoke(fs.mkdtempSync(path.join(temp, 'account-')), bound, pem)
  await smoke(fs.mkdtempSync(path.join(temp, 'account-')), false, pem, true)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
}
