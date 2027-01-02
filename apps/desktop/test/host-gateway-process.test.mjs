import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import net from 'node:net'

import {
  assertGatewayEnvSafe,
  buildGatewayEnv,
  createGatewayProcess,
  healthzHasFileProxy,
  resolveBundledGatewayEntry,
} from '../src/host/gatewayProcess.mjs'
import { createLahGwToken, createLahToken, createLocalBridgeToken, FORBIDDEN_GATEWAY_ENV } from '../src/host/tokens.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const stubGateway = path.join(here, 'fixtures/stub-gateway.mjs')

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

test('buildGatewayEnv strips TRUST_BRIDGE trio and never puts oc-v3 in child env', () => {
  const lah = createLahToken()
  const env = buildGatewayEnv({
    baseEnv: {
      PATH: process.env.PATH,
      OPENCLAUDE_TRUST_BRIDGE_IP: '127.0.0.1',
      OC_CONTAINER_ID: '9',
      OC_BRIDGE_NONCE: 'deadbeef',
      ANTHROPIC_API_KEY: 'sk-should-strip',
    },
    localBridgeToken: 'aa'.repeat(32),
    lahGwToken: createLahGwToken(),
    lahToken: lah,
    masterProxyPort: 18792,
    extraEnv: { OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.should.not.win' },
  })
  for (const key of FORBIDDEN_GATEWAY_ENV) {
    assert.equal(Object.hasOwn(env, key), false, key)
  }
  assert.equal(env.OPENCLAUDE_V3_CONTAINER_TOKEN.startsWith('oc-lah-gw.'), true)
  assert.equal(env.OPENCLAUDE_GATEWAY_BIND, '127.0.0.1')
  assert.equal(env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN, 'aa'.repeat(32))
  assert.equal(env.OPENCLAUDE_DESKTOP_EXEC_ENV, '1')
  assert.equal(env.OPENCLAUDE_REMOTE_RELAY_URL, 'http://127.0.0.1:18792/internal/v3/remote-relay')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, lah)
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18791')
  assert.equal(env.OPENCLAUDE_ENGINES, 'ccb,codex,antigravity')
  assert.equal(Object.hasOwn(env, 'ANTHROPIC_API_KEY'), false)
  assertGatewayEnvSafe(env)
})

test('buildGatewayEnv injects only explicit authenticated desktop authority material', () => {
  const ring = `k1:${Buffer.alloc(32, 7).toString('base64url')}`
  const env = buildGatewayEnv({
    baseEnv: { OC_CONTAINER_ID: '999', OC_USER_ID: '999', OC_MODEL_AUTHORITY_KEYRING: 'evil' },
    localBridgeToken: 'aa'.repeat(32),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    masterProxyPort: 18792,
    containerId: 42,
    userId: 3,
    authorityKeyring: ring,
  })
  assert.equal(env.OC_CONTAINER_ID, '42')
  assert.equal(env.OC_USER_ID, '3')
  assert.equal(env.OC_MODEL_AUTHORITY, '1')
  assert.equal(env.OC_MODEL_AUTHORITY_KEYRING, ring)
  assertGatewayEnvSafe(env, { allowTrustedAuthority: true })
  assert.throws(() => assertGatewayEnvSafe(env), /OC_CONTAINER_ID/)
})

test('assertGatewayEnvSafe rejects real provider keys, non-oc-lah auth tokens, and non-loopback relay URLs', () => {
  const lah = createLahToken()
  const env = buildGatewayEnv({
    localBridgeToken: 'aa'.repeat(32),
    lahGwToken: createLahGwToken(),
    lahToken: lah,
    masterProxyPort: 18792,
  })
  assert.throws(
    () => assertGatewayEnvSafe({ ...env, ANTHROPIC_API_KEY: 'sk-live' }),
    /ANTHROPIC_API_KEY/,
  )
  assert.throws(
    () => assertGatewayEnvSafe({ ...env, ANTHROPIC_AUTH_TOKEN: 'sk-ant-api' }),
    /oc-lah/,
  )
  assert.throws(
    () => assertGatewayEnvSafe({ ...env, ANTHROPIC_AUTH_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN }),
    /oc-lah/,
  )
  assert.throws(
    () => assertGatewayEnvSafe({ ...env, OPENCLAUDE_REMOTE_RELAY_URL: 'https://evil.example/internal/v3/remote-relay' }),
    /loopback masterProxy/,
  )
  assert.throws(
    () => assertGatewayEnvSafe({ ...env, OPENCLAUDE_REMOTE_RELAY_URL: 'http://127.0.0.1:18792/oc-v3.leak' }),
    /oc-v3/,
  )
})

test('healthzHasFileProxy detects the capability string', () => {
  assert.equal(healthzHasFileProxy(JSON.stringify({ capabilities: ['durable-turn-dispatch-v1'] })), false)
  assert.equal(healthzHasFileProxy(JSON.stringify({ capabilities: ['file-proxy-v1'] })), true)
  assert.equal(healthzHasFileProxy('file-proxy-v1'), true)
})

test('gateway spawn env probe has bridge token and no TRUST_BRIDGE trio', { timeout: 15_000 }, async () => {
  const port = await freePort()
  const proc = createGatewayProcess({
    command: process.execPath,
    args: [stubGateway],
    localBridgeToken: createLocalBridgeToken(),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    masterProxyPort: 18792,
    gatewayPort: port,
  })
  await proc.start()
  try {
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/env-probe`, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      }).on('error', reject)
    })
    assert.equal(body.hasTrust, false)
    assert.equal(body.hasCid, false)
    assert.equal(body.hasNonce, false)
    assert.equal(body.hasBridge, true)
    assert.equal(body.bind, '127.0.0.1')
    assert.equal(body.tokenIsOcV3, false)
    assert.equal(body.tokenPrefix.startsWith('oc-lah-gw.'), true)
    assert.equal(proc.lastEnv.OPENCLAUDE_DESKTOP_EXEC_ENV, '1')
    assert.equal(proc.lastEnv.OPENCLAUDE_REMOTE_RELAY_URL, 'http://127.0.0.1:18792/internal/v3/remote-relay')
    assert.equal(proc.lastEnv.OPENCLAUDE_ENGINES, 'ccb,codex,antigravity')
    assert.equal(proc.lastEnv.ANTHROPIC_AUTH_TOKEN.startsWith('oc-lah.'), true)
  } finally {
    await proc.stop()
  }
})

test('healthz advertising file-proxy-v1 marks the gateway degraded', { timeout: 15_000 }, async () => {
  const port = await freePort()
  const alarms = []
  const proc = createGatewayProcess({
    command: process.execPath,
    args: [stubGateway],
    localBridgeToken: createLocalBridgeToken(),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    masterProxyPort: 18792,
    gatewayPort: port,
    extraEnv: { STUB_HEALTHZ_CAPS: 'durable-turn-dispatch-v1,file-proxy-v1' },
    onDegraded: (info) => alarms.push(info),
  })
  await assert.rejects(proc.start(), { code: 'GATEWAY_FILE_PROXY' })
  try {
    assert.equal(proc.pid, null)
    assert.equal(proc.degraded, true)
    assert.equal(proc.degradedReason, 'file-proxy-v1')
    assert.ok(alarms.length >= 1)
  } finally {
    await proc.stop()
  }
})

test('resolveBundledGatewayEntry keeps overrides for development but pins installed apps to their bundle', () => {
  const customGw = path.join('/opt', 'custom', 'gw.mjs')
  const unpackedGw = path.join('/app', 'resources', 'app.asar.unpacked', 'dist', 'desktop-gateway', 'index.mjs')
  const distGw = path.join('/repo', 'apps', 'desktop', 'dist', 'desktop-gateway', 'index.mjs')
  const existing = new Set([customGw, unpackedGw, distGw])
  const exists = (p) => existing.has(p)

  const fromEnv = resolveBundledGatewayEntry({
    baseDir: path.join('/repo', 'apps', 'desktop'),
    env: { OPENCLAUDE_GATEWAY_ENTRY: customGw },
    existsSync: exists,
  })
  assert.equal(fromEnv.entryPath, customGw)
  assert.equal(fromEnv.source, 'env')

  const fromAsar = resolveBundledGatewayEntry({
    baseDir: path.join('/app', 'resources', 'app.asar'),
    env: { OPENCLAUDE_GATEWAY_ENTRY: customGw },
    existsSync: exists,
  })
  assert.equal(fromAsar.entryPath, unpackedGw)
  assert.equal(fromAsar.source, 'bundled')
  assert.equal(resolveBundledGatewayEntry({
    baseDir: path.join('/app', 'resources', 'app.asar.unpacked'),
    env: { OPENCLAUDE_GATEWAY_ENTRY: customGw },
    existsSync: candidate => candidate === customGw,
  }).entryPath, null)

  const missing = resolveBundledGatewayEntry({
    baseDir: '/nope',
    resourcesPath: '/nope-res',
    env: {},
    existsSync: () => false,
  })
  assert.equal(missing.entryPath, null)
  assert.ok(missing.searched.length >= 1)
})

test('createGatewayProcess throws clear GATEWAY_ENTRY_MISSING instead of spawn(undefined)', async () => {
  const proc = createGatewayProcess({
    localBridgeToken: createLocalBridgeToken(),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    masterProxyPort: 18792,
    resolveEntry: () => ({ entryPath: null, source: null, searched: ['/missing/dist/desktop-gateway/index.mjs'] }),
    baseEnv: {},
  })
  await assert.rejects(
    () => proc.start(),
    (err) => err && err.code === 'GATEWAY_ENTRY_MISSING' && /dist[\\/]desktop-gateway[\\/]index\.mjs/.test(err.message),
  )
})

test('createGatewayProcess broker mode launches via broker, reaches healthz, supports restart and stop', { timeout: 15_000 }, async () => {
  const { spawn } = await import('node:child_process')
  const port = await freePort()
  const spawnedSpecs = []
  let activeChild = null
  const broker = {
    spawn({ entryPath, env, cwd }) {
      spawnedSpecs.push({ entryPath, env, cwd })
      const c = spawn(process.execPath, [entryPath], { env, cwd, stdio: 'ignore' })
      activeChild = c
      return {
        get pid() { return c.pid },
        kill() { try { c.kill('SIGTERM') } catch { /* */ } },
        onExit(cb) { c.once('exit', (code, signal) => cb({ code, signal })) },
      }
    },
  }
  const proc = createGatewayProcess({
    gatewayEntry: stubGateway,
    broker,
    localBridgeToken: createLocalBridgeToken(),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    masterProxyPort: 18792,
    gatewayPort: port,
    extraEnv: { OPENCLAUDE_ENGINE_CWD: '/w/one' },
  })
  await proc.start()
  try {
    assert.equal(spawnedSpecs.length, 1)
    assert.equal(spawnedSpecs[0].entryPath, stubGateway)
    assert.equal(spawnedSpecs[0].env.OPENCLAUDE_ENGINE_CWD, '/w/one')
    proc.updateSpawnOptions({ extraEnv: { OPENCLAUDE_ENGINE_CWD: '/w/two' } })
    await proc.restart()
    assert.equal(spawnedSpecs.length, 2)
    assert.equal(spawnedSpecs[1].env.OPENCLAUDE_ENGINE_CWD, '/w/two')
  } finally {
    await proc.stop()
    try { activeChild?.kill('SIGKILL') } catch { /* */ }
  }
})

function latch() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

// Use an actual listener so the tests cover the health transport as well as
// cancellation and broker ownership. No provider calls or native dependencies.
async function brokerFixture(t, respond, options = {}) {
  const attempts = []
  const states = []
  const headers = []
  const server = http.createServer((req, res) => {
    headers.push(req.headers)
    const body = {
      ok: true,
      desktopExecution: {
        version: 1, routes: 1, bootId: attempts.at(-1).bootId,
        workspace: true, nativeTools: true, authority: true,
      },
    }
    if (respond) respond(body, res)
    else res.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const proc = createGatewayProcess({
    gatewayEntry: stubGateway,
    gatewayPort: server.address().port,
    localBridgeToken: createLocalBridgeToken(),
    lahGwToken: createLahGwToken(),
    lahToken: createLahToken(),
    restartBackoffMs: 1,
    extraEnv: { OC_DESKTOP_BOOT_ID: 'spoof', oc_desktop_boot_id: 'spoof' },
    onGatewayState: state => states.push(state),
    broker: {
      spawn({ env }) {
        assert.equal(Object.hasOwn(env, 'oc_desktop_boot_id'), false)
        assert.match(env.OC_DESKTOP_BOOT_ID, /^[0-9a-f]{32}$/)
        const handle = {
          pid: attempts.length + 1, bootId: env.OC_DESKTOP_BOOT_ID, killed: false,
          kill() { this.killed = true; this.exit({ code: 0 }) },
          onExit(cb) { this.exit = cb },
        }
        attempts.push(handle)
        return handle
      },
    },
    ...options,
  })
  t.after(async () => {
    await proc.stop()
    server.closeAllConnections()
    server.close()
  })
  return { attempts, states, headers, proc }
}

test('foreign or incomplete health responses fail closed without disclosing a bridge credential', async t => {
  const cases = [
    [body => { body.ok = false }, 'DESKTOP_HEALTH_FAILED'],
    [body => { delete body.desktopExecution }, 'DESKTOP_PROTOCOL_MISMATCH'],
    [body => { body.desktopExecution.bootId = 'stale' }, 'DESKTOP_BOOT_MISMATCH'],
    [body => { body.desktopExecution.routes++ }, 'DESKTOP_PROTOCOL_MISMATCH'],
    [body => { body.desktopExecution.nativeTools = false }, 'DESKTOP_TOOLS_UNAVAILABLE'],
  ]
  let mutate
  const { attempts, states, headers, proc } = await brokerFixture(t, (body, res) => {
    mutate(body)
    res.end(JSON.stringify(body))
  })
  for (const [change, code] of cases) {
    mutate = change
    await assert.rejects(proc.start(), { code })
    assert.equal(proc.pid, null)
    assert.equal(states.at(-1).code, code)
  }
  assert.equal(attempts.length, cases.length)
  assert.ok(attempts.every(a => a.killed))
  assert.ok(states.every(s => !s.running && s.executionReady === false))
  assert.ok(headers.every(h => !h['x-openclaude-local-bridge'] && !h.authorization))
})

test('stop cancels a probe; delayed exit and response cannot publish over a successor', async t => {
  const firstResponse = latch()
  const { attempts, states, proc } = await brokerFixture(t, (body, res) => {
    if (attempts.length === 1) firstResponse.release(() => res.end(JSON.stringify(body)))
    else res.end(JSON.stringify(body))
  })
  const old = assert.rejects(proc.start(), { code: 'GATEWAY_STOPPED' })
  const flush = await firstResponse.promise
  // Simulate a broker accepting termination but missing the exit notification.
  attempts[0].kill = () => { attempts[0].killed = true }
  const replacement = proc.restart()
  await Promise.all([old, replacement, proc.start()])
  assert.equal(attempts.length, 2)
  assert.notEqual(attempts[0].bootId, attempts[1].bootId)
  const count = states.length
  flush()
  attempts[0].exit({ code: 71 })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(proc.pid, attempts[1].pid)
  assert.equal(attempts.length, 2)
  assert.equal(states.length, count)
  assert.equal(states.filter(s => s.executionReady).length, 1)
  assert.deepEqual(states.at(-1), { running: true, executionReady: true, bootId: attempts[1].bootId, port: states.at(-1).port, degraded: false })
})

test('a late broker spawn after cancellation is disposed, never adopted', async () => {
  const started = latch()
  const handle = latch()
  const killed = latch()
  const proc = createGatewayProcess({
    gatewayEntry: stubGateway,
    broker: { spawn() { started.release(); return handle.promise } },
  })
  const stopped = assert.rejects(proc.start(), { code: 'GATEWAY_STOPPED' })
  await started.promise
  await proc.stop()
  await stopped
  handle.release({ pid: 1, kill: killed.release })
  await killed.promise
  assert.equal(proc.pid, null)
})

test('a stalled probe times out and disposes its owner', async t => {
  const { proc, attempts, states } = await brokerFixture(t, (_body, res) => {
    res.write('{"ok":')
  }, { healthzTimeoutMs: 200 })
  await assert.rejects(proc.start(), { code: 'GATEWAY_HEALTH_TIMEOUT' })
  assert.equal(attempts[0].killed, true)
  assert.equal(states.at(-1).executionReady, false)
})

test('unexpected exit recovers under a fresh boot; preflight errors do not loop', async t => {
  const recovered = latch()
  const failures = []
  let ready = 0
  const { proc, attempts } = await brokerFixture(t, null, {
    onGatewayState(state) {
      if (state.executionReady && ++ready === 2) recovered.release()
      if (state.code) failures.push(state.code)
    },
  })
  await proc.start()
  attempts[0].exit({ code: 1 })
  await recovered.promise
  assert.notEqual(attempts[0].bootId, attempts[1].bootId)
  attempts[1].exit({ code: 72 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(proc.pid, null)
  assert.deepEqual(failures, ['GATEWAY_EXITED', 'DESKTOP_TOOLS_UNAVAILABLE'])
  assert.equal(attempts.length, 2)
})

test('startup exit reports the actual workspace, tools or authority failure and does not retry', async t => {
  const { proc, states, attempts } = await brokerFixture(t, () => {
    attempts.at(-1).exit({ code: 70 + attempts.length })
  })
  for (const code of ['DESKTOP_WORKSPACE_UNAVAILABLE', 'DESKTOP_TOOLS_UNAVAILABLE', 'DESKTOP_AUTHORITY_UNAVAILABLE']) {
    await assert.rejects(proc.start(), { code })
    assert.equal(states.at(-1).code, code)
    assert.equal(states.at(-1).executionReady, false)
  }
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(attempts.length, 3)
})

test('revalidation cannot reuse a cached success after the listener changes', async t => {
  let swapped = false
  const { proc, states, attempts } = await brokerFixture(t, (body, res) => {
    if (swapped) body.desktopExecution.bootId = 'another process'
    res.end(JSON.stringify(body))
  })
  const health = await proc.start()
  assert.equal(JSON.parse(health.raw).desktopExecution.bootId, attempts[0].bootId)
  swapped = true
  await assert.rejects(proc.waitHealthy(), { code: 'DESKTOP_BOOT_MISMATCH' })
  assert.equal(attempts[0].killed, true)
  assert.equal(states.at(-1).executionReady, false)
})

test('stub-gateway fixture exits promptly instead of leaking as orphan when parent is SIGKILLd', { timeout: 15_000 }, async () => {
  const port = await freePort()
  const helperScript = `
    import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, [process.argv[1]], {
      env: { ...process.env, OPENCLAUDE_GATEWAY_PORT: process.argv[2] },
      stdio: 'ignore',
    });
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 10000);
  `
  const parent = spawn(process.execPath, ['--input-type=module', '-e', helperScript, stubGateway, String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stubPid = 0
  try {
    stubPid = await new Promise((resolve, reject) => {
      let buf = ''
      parent.stdout.on('data', chunk => {
        buf += chunk.toString('utf8')
        const line = buf.split('\n')[0].trim()
        if (line && /^\d+$/.test(line)) resolve(Number(line))
      })
      parent.once('exit', code => reject(new Error(`helper parent exited early: ${code}`)))
      setTimeout(() => reject(new Error('timed out waiting for stub pid')), 5000).unref?.()
    })

    // Wait for stub-gateway to bind and answer /healthz
    const deadlineReady = Date.now() + 5000
    let healthy = false
    while (Date.now() < deadlineReady) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`)
        if (res.ok) {
          healthy = true
          break
        }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(healthy, true, 'stub-gateway must become healthy before killing parent')

    // Simulate abrupt test runner / hostMain death via SIGKILL
    parent.kill('SIGKILL')
    await new Promise(resolve => parent.once('exit', resolve))

    // Stub must self-exit promptly and release its listening port (even if a container subreaper delays reaping a zombie)
    const isStubGone = () => {
      if (process.platform === 'linux') {
        try {
          const stat = fs.readFileSync(`/proc/${stubPid}/stat`, 'utf8')
          const rparen = stat.lastIndexOf(')')
          if (rparen !== -1 && stat.slice(rparen + 2).split(' ')[0] === 'Z') return true
        } catch (err) {
          if (err && err.code === 'ENOENT') return true
        }
      }
      try {
        process.kill(stubPid, 0)
        return false
      } catch (err) {
        return Boolean(err && err.code === 'ESRCH')
      }
    }

    const deadlineExit = Date.now() + 4000
    let exited = false
    while (Date.now() < deadlineExit) {
      if (isStubGone()) {
        exited = true
        break
      }
      await new Promise(r => setTimeout(r, 100))
    }
    assert.equal(exited, true, `stub-gateway (pid ${stubPid}) must exit after parent SIGKILL`)

    // Confirm the TCP port is actually released and can be rebound immediately
    await new Promise((resolve, reject) => {
      const probe = net.createServer()
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => probe.close(resolve))
    })
  } finally {
    try { parent.kill('SIGKILL') } catch { /* */ }
    if (stubPid > 0) {
      try { process.kill(stubPid, 'SIGKILL') } catch { /* */ }
    }
  }
})
