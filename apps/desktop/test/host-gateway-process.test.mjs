import assert from 'node:assert/strict'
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
  await proc.start()
  try {
    assert.equal(proc.degraded, true)
    assert.equal(proc.degradedReason, 'file-proxy-v1')
    assert.ok(alarms.length >= 1)
  } finally {
    await proc.stop()
  }
})

test('resolveBundledGatewayEntry prefers OPENCLAUDE_GATEWAY_ENTRY, then app.asar.unpacked, then dist', () => {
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
    env: {},
    existsSync: exists,
  })
  assert.equal(fromAsar.entryPath, unpackedGw)
  assert.equal(fromAsar.source, 'bundled')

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
