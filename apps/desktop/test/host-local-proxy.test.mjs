import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { classifyMuxHttp } from '../src/host/muxForward.mjs'
import { createIdentityBridge } from '../src/host/identityBridge.mjs'
import { createLahToken, createLahGwToken, createLocalBridgeToken, LOCAL_BRIDGE_HEADER } from '../src/host/tokens.mjs'
import {
  createEgressProxy,
  createMasterProxy,
  createLocalProxy,
  MASTER_PATH_ALLOWLIST,
  REMOTE_RELAY_POST_SUFFIXES,
  matchRemoteRelayRoute,
} from '../src/host/localProxy.mjs'
import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { createStub18445 } from './fixtures/stub-18445.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function identityWithSession() {
  const identity = createIdentityBridge({
    deviceId: '11111111-1111-1111-1111-111111111111',
    containerId: 42,
    device_cert: pem('device.crt'),
    device_key: pem('device.key'),
    device_credential: `oc-dv.11111111-1111-1111-1111-111111111111.${'ab'.repeat(32)}`,
  })
  identity.setSession(`oc-v3.42.${'e'.repeat(64)}`, 1, 42)
  return identity
}

function jsonRequest(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: p,
      method,
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body) req.end(body)
    else req.end()
  })
}

test('18791/18792 reject missing token with 401 and do not outbound', async () => {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
  })
  const originPort = await stub.listen()
  const origin = `https://127.0.0.1:${originPort}`
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const lah = createLahToken()
  const gw = createLahGwToken()
  const outbound = []
  const egress = createEgressProxy({
    port: 0,
    lahToken: lah,
    identity,
    egressOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    onOutbound: (info) => outbound.push(info),
  })
  const master = createMasterProxy({
    port: 0,
    lahGwToken: gw,
    identity,
    registerOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    onOutbound: (info) => outbound.push(info),
  })
  await egress.start()
  await master.start()
  try {
    const a = await jsonRequest(egress.port, { method: 'POST', path: '/v1/messages', body: '{}' })
    assert.equal(a.status, 401)
    const b = await jsonRequest(master.port, { method: 'GET', path: '/internal/v3/model-catalog' })
    assert.equal(b.status, 401)
    const c = await jsonRequest(egress.port, {
      method: 'POST',
      path: '/v1/messages',
      headers: { authorization: `Bearer oc-lah.${'0'.repeat(64)}` },
      body: '{}',
    })
    assert.equal(c.status, 401)
    assert.equal(outbound.length, 0)
    assert.equal(egress.stats.unauth >= 2, true)
    assert.equal(stub.mints.length, 0)
  } finally {
    await egress.stop()
    await master.stop()
    await stub.close()
  }
})

test('18791 only allows POST /v1/messages; other methods/paths are 405/404', async () => {
  const stub = createStub18445({
    originKey: pem('origin.key'),
    originCert: pem('origin.crt'),
    caCert: pem('ca.crt'),
  })
  const originPort = await stub.listen()
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const lah = createLahToken()
  const egress = createEgressProxy({
    port: 0,
    lahToken: lah,
    identity,
    egressOrigin: `https://127.0.0.1:${originPort}`,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  await egress.start()
  try {
    const headers = { authorization: `Bearer ${lah}` }
    const get = await jsonRequest(egress.port, { method: 'GET', path: '/v1/messages', headers })
    assert.equal(get.status, 405)
    const other = await jsonRequest(egress.port, { method: 'POST', path: '/v1/models', headers, body: '{}' })
    assert.equal(other.status, 404)
    const ok = await jsonRequest(egress.port, {
      method: 'POST',
      path: '/v1/messages',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{"model":"x"}',
    })
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(ok.body).id, 'msg_stub')
    assert.equal(egress.stats.outbound, 1)
  } finally {
    await egress.stop()
    await stub.close()
  }
})

test('0.0.0.0 occupant of the proxy port makes exclusive loopback bind fail', async () => {
  const blocker = net.createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen({ host: '0.0.0.0', port: 0, exclusive: true }, resolve)
  })
  const port = blocker.address().port
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const proxy = createEgressProxy({
    port,
    lahToken: createLahToken(),
    identity,
    egressOrigin: 'https://127.0.0.1:1',
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  await assert.rejects(() => proxy.start(), (err) => err && (err.code === 'EADDRINUSE' || /EADDRINUSE/.test(err.message)))
  // With fallbackToEphemeral enabled, an occupied preferred port heals automatically onto a free port.
  const fallbacks = []
  const healingProxy = createEgressProxy({
    port,
    fallbackToEphemeral: true,
    onPortFallback: (info) => fallbacks.push(info),
    lahToken: createLahToken(),
    identity,
    egressOrigin: 'https://127.0.0.1:1',
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  try {
    const bound = await healingProxy.start()
    assert.notEqual(bound, port)
    assert.equal(bound > 0, true)
    assert.equal(fallbacks.length, 1)
    assert.equal(fallbacks[0].requestedPort, port)
    assert.equal(fallbacks[0].boundPort, bound)
  } finally {
    await healingProxy.stop()
  }
  await new Promise((resolve) => blocker.close(resolve))
})

test('bind-all test variant rejects non-loopback remote addresses', async () => {
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const lah = createLahToken()
  const proxy = createLocalProxy({
    kind: 'egress',
    port: 0,
    expectedToken: lah,
    identity,
    outboundOrigin: 'https://127.0.0.1:1',
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
    bindAllForTest: true,
    inspectRemote: () => '8.8.8.8',
    allowlist: [{ method: 'POST', path: '/v1/messages' }],
  })
  await proxy.start()
  try {
    const res = await jsonRequest(proxy.port, {
      method: 'POST',
      path: '/v1/messages',
      headers: { authorization: `Bearer ${lah}` },
      body: '{}',
    })
    assert.equal(res.status, 403)
    assert.equal(proxy.stats.outbound, 0)
  } finally {
    await proxy.stop()
  }
})

test('queued cancellation is a reverse mux command, not a master proxy operation', () => {
  const path = '/internal/v3/turn-cancel-if-queued'
  assert.equal(classifyMuxHttp('POST', path), 'forward')
  assert.equal(MASTER_PATH_ALLOWLIST.some(rule => rule.path === path), false)
})

test('MASTER_PATH_ALLOWLIST includes marketplace sync, platform prompt slots, and delegate remote-lane routes', () => {
  for (const required of [
    { method: 'GET', path: '/internal/v3/marketplace/sync' },
    { method: 'GET', path: '/internal/v3/platform-prompt-slots' },
    { method: 'POST', path: '/internal/v3/delegate/remote-lane/ensure' },
    { method: 'POST', path: '/internal/v3/delegate/remote-lane/release' },
  ]) {
    assert.equal(
      MASTER_PATH_ALLOWLIST.some((r) => r.method === required.method && r.path === required.path),
      true,
      `missing ${required.method} ${required.path}`,
    )
  }
})

test('matchRemoteRelayRoute strictly validates UUID and allowlisted suffixes', () => {
  const uuid = '11111111-2222-4333-8444-555555555555'
  assert.deepEqual(
    matchRemoteRelayRoute(`/internal/v3/remote-relay/lanes/${uuid}/binding`),
    { method: 'GET', laneId: uuid, suffix: 'binding' },
  )
  for (const suffix of REMOTE_RELAY_POST_SUFFIXES) {
    assert.deepEqual(
      matchRemoteRelayRoute(`/internal/v3/remote-relay/lanes/${uuid}/${suffix}`),
      { method: 'POST', laneId: uuid, suffix },
    )
  }

  const invalid = [
    '/internal/v3/remote-relay/lanes/not-a-uuid/binding',
    `/internal/v3/remote-relay/lanes/${uuid}/`,
    `/internal/v3/remote-relay/lanes/${uuid}`,
    `/internal/v3/remote-relay/lanes/${uuid}/binding/`,
    `/internal/v3/remote-relay/lanes/${uuid}/binding/extra`,
    `/internal/v3/remote-relay/lanes/${uuid}/tool/result/extra`,
    `/internal/v3/remote-relay/lanes/${uuid}/unknown`,
    `/internal/v3/remote-relay/lanes/${uuid}/../other/binding`,
    `/internal/v3/remote-relay/lanes/${uuid}/%2e%2e/binding`,
    `/internal/v3/remote-relay/lanes/${uuid}//binding`,
    `/internal/v3/remote-relay/lanes/${uuid}\\binding`,
    `/internal/v3/remote-relay/lanes/${uuid}x/binding`,
  ]
  for (const badPath of invalid) {
    assert.equal(matchRemoteRelayRoute(badPath), null, `expected null for ${badPath}`)
  }
})

test('18792 masterProxy forwards remote-relay binding/control with bridge auth and blocks traversal/egress', async () => {
  const https = await import('node:https')
  const seen = []
  const upstream = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }, (req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      bridgeHeader: req.headers[LOCAL_BRIDGE_HEADER],
    })
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const originPort = upstream.address().port
  const origin = `https://127.0.0.1:${originPort}`
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const gwToken = createLahGwToken()
  const bridgeToken = createLocalBridgeToken()
  const lahToken = createLahToken()

  const master = createMasterProxy({
    port: 0,
    lahGwToken: gwToken,
    localBridgeToken: bridgeToken,
    identity,
    registerOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  const egress = createEgressProxy({
    port: 0,
    lahToken,
    identity,
    egressOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  await master.start()
  await egress.start()
  const laneId = 'abcdef12-3456-4789-9abc-def123456789'
  const bridgeHeaders = { [LOCAL_BRIDGE_HEADER]: bridgeToken }
  try {
    // Allowed GET binding via x-openclaude-local-bridge (stripped before upstream, stamped with oc-v3)
    const bindingRes = await jsonRequest(master.port, {
      method: 'GET',
      path: `/internal/v3/remote-relay/lanes/${laneId}/binding`,
      headers: bridgeHeaders,
    })
    assert.equal(bindingRes.status, 200)
    assert.equal(JSON.parse(bindingRes.body).ok, true)

    // Allowed POST control route (/tool/result) via Bearer lahGwToken
    const toolRes = await jsonRequest(master.port, {
      method: 'POST',
      path: `/internal/v3/remote-relay/lanes/${laneId}/tool/result`,
      headers: { authorization: `Bearer ${gwToken}`, 'content-type': 'application/json' },
      body: '{"callId":"c1"}',
    })
    assert.equal(toolRes.status, 200)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].bridgeHeader, undefined)
    assert.match(String(seen[0].authorization || ''), /^Bearer oc-v3\./)
    assert.equal(seen[1].bridgeHeader, undefined)
    assert.match(String(seen[1].authorization || ''), /^Bearer oc-v3\./)

    // Wrong HTTP methods -> 405
    const wrongBindingMethod = await jsonRequest(master.port, {
      method: 'POST',
      path: `/internal/v3/remote-relay/lanes/${laneId}/binding`,
      headers: bridgeHeaders,
      body: '{}',
    })
    assert.equal(wrongBindingMethod.status, 405)

    const wrongStreamMethod = await jsonRequest(master.port, {
      method: 'GET',
      path: `/internal/v3/remote-relay/lanes/${laneId}/stream`,
      headers: bridgeHeaders,
    })
    assert.equal(wrongStreamMethod.status, 405)

    // Bad UUID / traversal / encoded traversal / extra segment / unknown suffix -> 404 (never reaches upstream)
    for (const badPath of [
      '/internal/v3/remote-relay/lanes/not-a-uuid/binding',
      `/internal/v3/remote-relay/lanes/${laneId}/foo/../binding`,
      `/internal/v3/remote-relay/lanes/${laneId}/%2e%2e/binding`,
      `/internal/v3/remote-relay/lanes/${laneId}/tool/result/extra`,
      `/internal/v3/remote-relay/lanes/${laneId}/rpc/ensure-lane`,
    ]) {
      const r = await jsonRequest(master.port, {
        method: 'POST',
        path: badPath,
        headers: bridgeHeaders,
        body: '{}',
      })
      assert.equal(r.status, 404, `expected 404 for ${badPath}, got ${r.status}`)
    }

    // Wrong bridge token -> 401
    const unauth = await jsonRequest(master.port, {
      method: 'GET',
      path: `/internal/v3/remote-relay/lanes/${laneId}/binding`,
      headers: { [LOCAL_BRIDGE_HEADER]: '00'.repeat(32) },
    })
    assert.equal(unauth.status, 401)

    // Egress proxy (18791) must never allow remote-relay paths
    const egressBlocked = await jsonRequest(egress.port, {
      method: 'POST',
      path: `/internal/v3/remote-relay/lanes/${laneId}/admit`,
      headers: { authorization: `Bearer ${lahToken}` },
      body: '{}',
    })
    assert.equal(egressBlocked.status, 404)

    // None of the rejected requests reached upstream
    assert.equal(seen.length, 2)
  } finally {
    await master.stop()
    await egress.stop()
    await new Promise((r) => upstream.close(r))
  }
})

test('18792 masterProxy forwards marketplace sync, platform prompt slots, and delegate remote-lane routes and blocks wrong methods/egress', async () => {
  const https = await import('node:https')
  const seen = []
  const upstream = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }, (req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        identityOnly: req.headers['x-oc-identity-only'],
        turnPromptScope: req.headers['x-oc-turn-prompt-scope'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const origin = `https://127.0.0.1:${upstream.address().port}`
  const identity = identityWithSession()
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const gwToken = createLahGwToken()
  const lahToken = createLahToken()

  const master = createMasterProxy({
    port: 0,
    lahGwToken: gwToken,
    identity,
    registerOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  const egress = createEgressProxy({
    port: 0,
    lahToken,
    identity,
    egressOrigin: origin,
    spkiPin: pin,
    deviceCaPem: pem('ca.crt'),
  })
  await master.start()
  await egress.start()
  const gwHeaders = { authorization: `Bearer ${gwToken}` }
  try {
    // 1) GET /internal/v3/marketplace/sync with identity-only + turn prompt scope headers
    const syncRes = await jsonRequest(master.port, {
      method: 'GET',
      path: '/internal/v3/marketplace/sync',
      headers: {
        ...gwHeaders,
        'x-oc-identity-only': '1',
        'x-oc-turn-prompt-scope': `webchat:${'a'.repeat(64)}`,
      },
    })
    assert.equal(syncRes.status, 200)

    // 2) GET /internal/v3/platform-prompt-slots with query string
    const slotsRes = await jsonRequest(master.port, {
      method: 'GET',
      path: '/internal/v3/platform-prompt-slots?privacyOnly=1&sessionId=s-1',
      headers: gwHeaders,
    })
    assert.equal(slotsRes.status, 200)

    // 3) POST /internal/v3/delegate/remote-lane/ensure
    const ensureRes = await jsonRequest(master.port, {
      method: 'POST',
      path: '/internal/v3/delegate/remote-lane/ensure',
      headers: { ...gwHeaders, 'content-type': 'application/json' },
      body: '{"sessionKey":"delegate:s1","model":"antigravity-gemini-4-carbon-remote"}',
    })
    assert.equal(ensureRes.status, 200)

    // 4) POST /internal/v3/delegate/remote-lane/release
    const releaseRes = await jsonRequest(master.port, {
      method: 'POST',
      path: '/internal/v3/delegate/remote-lane/release',
      headers: { ...gwHeaders, 'content-type': 'application/json' },
      body: '{"sessionKey":"delegate:s1","operationId":"11111111-2222-4333-8444-555555555555"}',
    })
    assert.equal(releaseRes.status, 200)

    assert.equal(seen.length, 4)
    assert.equal(seen[0].url, '/internal/v3/marketplace/sync')
    assert.equal(seen[0].identityOnly, '1')
    assert.equal(seen[0].turnPromptScope, `webchat:${'a'.repeat(64)}`)
    assert.match(String(seen[0].authorization || ''), /^Bearer oc-v3\./)
    assert.equal(seen[1].url, '/internal/v3/platform-prompt-slots?privacyOnly=1&sessionId=s-1')
    assert.equal(seen[2].url, '/internal/v3/delegate/remote-lane/ensure')
    assert.match(seen[2].body, /antigravity-gemini-4-carbon-remote/)
    assert.equal(seen[3].url, '/internal/v3/delegate/remote-lane/release')

    // Wrong methods -> 405 on masterProxy
    for (const bad of [
      { method: 'POST', path: '/internal/v3/marketplace/sync', body: '{}' },
      { method: 'POST', path: '/internal/v3/platform-prompt-slots', body: '{}' },
      { method: 'GET', path: '/internal/v3/delegate/remote-lane/ensure' },
      { method: 'GET', path: '/internal/v3/delegate/remote-lane/release' },
    ]) {
      const r = await jsonRequest(master.port, { ...bad, headers: gwHeaders })
      assert.equal(r.status, 405, `expected 405 for ${bad.method} ${bad.path}, got ${r.status}`)
    }

    // Egress proxy (18791) strictly blocks all 4 with 404
    const egressHeaders = { authorization: `Bearer ${lahToken}` }
    for (const blocked of [
      { method: 'GET', path: '/internal/v3/marketplace/sync' },
      { method: 'GET', path: '/internal/v3/platform-prompt-slots' },
      { method: 'POST', path: '/internal/v3/delegate/remote-lane/ensure', body: '{}' },
      { method: 'POST', path: '/internal/v3/delegate/remote-lane/release', body: '{}' },
    ]) {
      const r = await jsonRequest(egress.port, { ...blocked, headers: egressHeaders })
      assert.equal(r.status, 404, `expected 404 on egress for ${blocked.method} ${blocked.path}, got ${r.status}`)
    }

    // None of the rejected requests reached upstream
    assert.equal(seen.length, 4)
  } finally {
    await master.stop()
    await egress.stop()
    await new Promise((r) => upstream.close(r))
  }
})
