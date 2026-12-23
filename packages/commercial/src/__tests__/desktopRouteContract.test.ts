/** Real desktop loopback proxy → device mTLS → master dispatch. No PG or external service. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TURN_CANCEL_IF_QUEUED_PATH } from '@openclaude/protocol'
import { hashSecret } from '../auth/containerIdentity.js'
import { ensureDesktopOriginCert, issueDeviceCertificate, originSpkiPinBase64 } from '../desktop/deviceCa.js'
import { setDesktopSettingsLoader } from '../desktop/flags.js'
import {
  DESKTOP_PROXY_PATHS,
  DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS,
  DESKTOP_REMOTE_RELAY_LANES_PREFIX,
  DESKTOP_ROUTE_CONTRACT_VERSION,
  DESKTOP_ROUTE_VERSION_HEADER,
  DESKTOP_RUNTIME_MANIFEST_PATH,
  DESKTOP_TOKEN_MINT_PATH,
  DESKTOP_TOKEN_REFRESH_PATH,
  classifyDesktopPath,
} from '../http/desktopInternalDispatch.js'
import { startDesktopTlsListener } from '../http/desktopTlsListener.js'
import { createMemoryDesktopTunnelOwnerStore } from '../ws/desktopTunnelOwnerStore.js'
import { resetDesktopTunnelRegistryForTest } from '../ws/desktopTunnelRegistry.js'

// Do not add a runtime dependency on the desktop application to commercial.
const desktop = new URL('../../../../apps/desktop/src/host/', import.meta.url)
const local = await import(new URL('localProxy.mjs', desktop).href)
const contract = await import(new URL('desktopRouteContract.mjs', desktop).href)

test('the shipped desktop proxy exactly projects the server proxy contract', () => {
  const sync = 'regenerate with node_modules/.bin/tsx apps/desktop/scripts/sync-desktop-routes.ts'
  assert.equal(local.DESKTOP_ROUTE_CONTRACT_VERSION, DESKTOP_ROUTE_CONTRACT_VERSION, sync)
  assert.equal(contract.DESKTOP_ROUTE_VERSION_HEADER, DESKTOP_ROUTE_VERSION_HEADER, sync)
  assert.deepEqual(local.MASTER_PATH_ALLOWLIST, Object.values(DESKTOP_PROXY_PATHS), sync)
  assert.equal(local.REMOTE_RELAY_LANE_PREFIX, DESKTOP_REMOTE_RELAY_LANES_PREFIX, sync)
  assert.deepEqual(local.REMOTE_RELAY_POST_SUFFIXES, DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS, sync)
  for (const [name, { method, path }] of Object.entries(DESKTOP_PROXY_PATHS)) {
    assert.equal(classifyDesktopPath(method, path), name)
    assert.equal(classifyDesktopPath(method === 'GET' ? 'POST' : 'GET', path), 'not_found')
  }
})

function request(opts: https.RequestOptions, tls = false): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = (tls ? https : http).request({ hostname: '127.0.0.1', ...opts }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', part => { body += part })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('desktop proxy and master agree on full route matrix, version and direction', { timeout: 30_000 }, async t => {
  const caDir = await mkdtemp(join(tmpdir(), 'desktop-routes-'))
  const before = {
    OPENCLAUDE_DEVICE_CA_DIR: process.env.OPENCLAUDE_DEVICE_CA_DIR,
    OC_DESKTOP_VIRTUAL_CONTAINER: process.env.OC_DESKTOP_VIRTUAL_CONTAINER,
  }
  const close: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const stop of close.reverse()) await stop()
    setDesktopSettingsLoader(null)
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(caDir, { recursive: true, force: true })
  })
  process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir
  process.env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
  setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [42] }))
  resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() })
  const deviceId = randomUUID()
  const origin = await ensureDesktopOriginCert()
  const device = await issueDeviceCertificate(deviceId)
  const secret = randomBytes(32).toString('hex')
  const token = 'oc-v3.501.' + secret
  const lahGwToken = (await import(new URL('tokens.mjs', desktop).href)).createLahGwToken()
  const handler = (name: string) => (req: IncomingMessage, res: ServerResponse) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    assert.equal(req.headers[DESKTOP_ROUTE_VERSION_HEADER], undefined)
    res.end(name)
  }
  const server = await startDesktopTlsListener({
    role: 'master', bind: '127.0.0.1', port: 0,
    identityRepo: {
      async findActiveDesktopById(id) {
        return id === 501 ? {
          id, user_id: 42, runtime_kind: 'desktop', state: 'active', update_required: false,
          issued_by_host_uuid: null, secret_hash: hashSecret(secret),
          session_secret_expires_at: new Date(Date.now() + 60_000), session_secret_generation: 1,
        } : null
      },
      async findLiveDeviceByContainerId(id) {
        return id === 501 ? {
          id: deviceId, container_id: id, user_id: 42, tls_client_fp: device.tlsClientFp, revoked_at: null,
        } : null
      },
    },
    handlers: {
      messages: handler('messages'), serverAuthored: handler('serverAuthored'),
      turnLease: handler('turnLease'), turnTape: handler('turnTape'), catalog: handler('catalog'),
      marketplaceSync: handler('marketplaceSync'), platformPromptSlots: handler('platformPromptSlots'),
      delegateRemoteLane: (req, res, _ctx, path) => handler(path)(req, res),
      remoteRelayBinding: (req, res, ctx) => handler(ctx.operationId)(req, res),
      remoteRelayRpc: (req, res, ctx) => handler(ctx.subPath)(req, res),
    },
  })
  assert.ok(server)
  close.push(() => server.close())
  const versions: unknown[] = []
  server.server.prependListener('request', (req: IncomingMessage) => versions.push(req.headers[DESKTOP_ROUTE_VERSION_HEADER]))
  const proxy = local.createMasterProxy({
    port: 0, lahGwToken, registerOrigin: 'https://127.0.0.1:' + server.address.port,
    identity: { getCertPem: () => device.certPem, getKeyPem: () => device.keyPem, getToken: () => token },
    spkiPin: await originSpkiPinBase64(origin.certPem), deviceCaPem: origin.caCertPem,
  })
  await proxy.start()
  close.push(() => proxy.stop())
  const viaProxy = (method: string, path: string) => request({
    port: proxy.port, method, path,
    headers: { authorization: 'Bearer ' + lahGwToken, [DESKTOP_ROUTE_VERSION_HEADER]: 'caller-forged' },
  })

  const lane = randomUUID()
  const prefix = DESKTOP_REMOTE_RELAY_LANES_PREFIX + lane + '/'
  const routes = [
    ...Object.entries(DESKTOP_PROXY_PATHS).map(([name, route]) => ({
      ...route, expect: name === 'catalogEpoch' ? 'catalog' : name.startsWith('delegateRemoteLane') ? route.path : name,
    })),
    { method: 'GET', path: prefix + 'binding', expect: lane },
    ...DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS.map(part => ({ method: 'POST', path: prefix + part, expect: part })),
  ]
  for (const { method, path, expect } of routes) {
    assert.deepEqual(await viaProxy(method, path), { status: 200, body: expect }, path)
    assert.equal((await viaProxy(method === 'POST' ? 'GET' : 'POST', path)).status, 405, path)
  }
  for (const path of [DESKTOP_TOKEN_MINT_PATH, DESKTOP_TOKEN_REFRESH_PATH, DESKTOP_RUNTIME_MANIFEST_PATH,
    TURN_CANCEL_IF_QUEUED_PATH, prefix + 'other', prefix + 'bad/../binding', '/v1/messages#other']) {
    assert.equal((await viaProxy('POST', path)).status, 404, path)
  }
  assert.deepEqual(versions, routes.map(() => String(DESKTOP_ROUTE_CONTRACT_VERSION)))

  const direct = (path: string, version?: string) => request({
    port: server.address.port, method: 'GET', path, ca: origin.caCertPem, cert: device.certPem, key: device.keyPem,
    headers: { authorization: 'Bearer ' + token, ...(version ? { [DESKTOP_ROUTE_VERSION_HEADER]: version } : {}) },
  }, true)
  const catalog = DESKTOP_PROXY_PATHS.catalog.path
  assert.deepEqual(await direct(catalog + '?scope=desktop'), { status: 200, body: 'catalog' }) // unversioned legacy
  const incompatible = await direct(catalog, '99')
  assert.equal(incompatible.status, 409)
  assert.equal(JSON.parse(incompatible.body).error.code, 'DESKTOP_ROUTE_VERSION_MISMATCH')
  assert.equal((await direct('/bad/..' + catalog)).status, 404)
})
