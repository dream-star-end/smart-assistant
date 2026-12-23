import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createLoginDriver, installLocalRequests, newLocalScope, prepareLocalIdentity, readLocalAccount } from '../src/nativeLocal.mjs'
import { pkceChallengeS256 } from '../src/enroll.mjs'

const origin = 'https://local.test'
const deviceId = '11111111-1111-4111-8111-111111111111'
const enrollment_id = '22222222-2222-4222-8222-222222222222'
const auth = 'Bearer test-user'
function store(record = null) {
  return { kind: 'encrypted-file', load: async () => record, save: async value => { record = value } }
}
const ok = data => ({ ok: true, json: async () => data })
const base = { origin, auth, legacy: [], devices: [], publicName: 'My Laptop', platform: 'windows', isCurrent: () => true }

test('silent local start uses fresh PKCE and only confirms its own challenge, not auth_url', async () => {
  const saved = store()
  const calls = []
  const record = await prepareLocalIdentity({ ...base, store: saved, fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(new URL(url).origin, origin)
    const data = JSON.parse(init.body)
    calls.push({ data, url })
    if (url.endsWith('/start')) {
      assert.equal(init.headers.authorization, undefined)
      return ok({ enrollment_id, auth_url: 'https://not-a-server.invalid/' })
    }
    if (url.endsWith('/confirm')) {
      assert.equal(init.headers.authorization, auth)
      assert.deepEqual(data, { enrollment_id })
      return ok({ enrollment_id, code: 'a'.repeat(64) })
    }
    assert.equal(init.headers.authorization, undefined)
    assert.equal(url, origin + '/api/desktop/enroll/finish')
    assert.equal(pkceChallengeS256(data.pkce_verifier), calls[0].data.pkce_challenge)
    return ok({ deviceId, containerId: 12, device_cert: 'BEGIN CERTIFICATE', device_key: 'BEGIN KEY',
      device_credential: 'oc-dv.' + deviceId + '.' + '1'.repeat(64) })
  } })
  assert.equal(calls.length, 3)
  assert.equal(record.deviceId, deviceId)
  assert.equal((await saved.load()).code, undefined)
  assert.equal((await saved.load()).pkce_verifier, undefined)
  assert.equal(await prepareLocalIdentity({ ...base, devices: [{ id: deviceId }], store: saved }), record)
  await assert.rejects(prepareLocalIdentity({ ...base, store: saved }), /revoked/)
})

test('no silent repair of revoked identities; reject mismatched confirmations, profiles and unsupported servers', async () => {
  const saved = store()
  const record = { deviceId }
  const local = await prepareLocalIdentity({ ...base, store: saved, devices: [{ id: deviceId }],
    legacy: [store({ deviceId: 'someone-else' }), store(record)] })
  assert.equal(local, record)
  await assert.rejects(prepareLocalIdentity({ ...base, store: store(), isCurrent: () => false }), /cancelled/)
  await assert.rejects(prepareLocalIdentity({ ...base, store: { kind: 'memory' } }), /storage/)
  await assert.rejects(prepareLocalIdentity({ ...base, store: store(), fetchImpl: async url =>
    ok({ enrollment_id: url.endsWith('/start') ? enrollment_id : deviceId, code: 'a'.repeat(64) }) }), /invalid-confirmation/)
  await assert.rejects(readLocalAccount(origin, auth, async () => ok({ devices: [] })), /unavailable/)
  await assert.rejects(
    readLocalAccount(origin, auth, async () => ok({ local_mode_available: false, kill_switch: false, native_local: { version: 1, account: '13' }, devices: [] })),
    (e) => e.code === 'feature-disabled' && /暂未开通/.test(e.userMessage || ''),
  )
  await assert.rejects(
    readLocalAccount(origin, auth, async () => ok({ local_mode_available: true, kill_switch: true, native_local: { version: 1, account: '13' }, devices: [] })),
    (e) => e.code === 'server-maintenance' && /维护中/.test(e.userMessage || ''),
  )
  await assert.rejects(
    readLocalAccount(origin, auth, async () => ok({ local_mode_available: true, kill_switch: false, native_local: { version: 2, account: '13' }, devices: [] })),
    (e) => e.code === 'client-outdated' && /升级/.test(e.userMessage || ''),
  )
  assert.deepEqual(await readLocalAccount(origin, auth, async () => ok({ local_mode_available: true, kill_switch: false,
    native_local: { version: 1, account: '13' }, devices: [] })), { user: '13', devices: [] })
})

test('login is single-flight, refresh retains live device, account and logout fence stale results', async () => {
  const events = []
  const driver = createLoginDriver({
    read: async value => ({ user: value[0], devices: [{ id: deviceId }] }),
    reset: async () => events.push('stop'),
    activate: async (account, current) => {
      assert.equal(current(), true)
      account.id = deviceId
      events.push(account.user)
    }, failure: assert.fail,
  })
  await Promise.all([driver.observe('a1'), driver.observe('a1')])
  await driver.observe('a2')
  await driver.observe('b1')
  assert.deepEqual(events, ['a', 'stop', 'b'])
  const stale = driver.observe('c1')
  await driver.clear()
  await stale
  assert.equal(driver.current, null)
  assert.deepEqual(events, ['a', 'stop', 'b', 'stop'])
})

test('proof is private to top level, pinned native WebSocket, never in the API, subframes or sibling requests', () => {
  const scope = newLocalScope()
  assert.equal(scope.hash, createHash('sha256').update(scope.proof).digest('hex'))
  let handle, login, exited
  let state = 'ready'
  const ses = { webRequest: { onBeforeSendHeaders(_filter, fn) { handle = fn } } }
  const wc = { session: ses, id: 5, isDestroyed: () => false, getURL: () => origin + '/' }
  installLocalRequests(ses, { origin, current: () => wc, observe: v => { login = v }, logout: () => { exited = true },
    getView: () => ({ id: deviceId, state, proof: scope.proof }) })
  const request = (url, override) => {
    let result
    handle({ webContentsId: 5, url, method: 'GET', requestHeaders: { origin, authorization: auth },
      resourceType: 'webSocket', ...override }, r => { result = r })
    return result.requestHeaders || {}
  }
  const list = request(origin + '/api/desktop/devices')
  assert.equal(login, auth)
  assert.equal(list['X-Clarvy-Local-View'], 'ready.' + deviceId)
  assert.ok(!JSON.stringify(list).includes(scope.proof))
  const socket = 'wss://local.test/ws/user-chat-bridge?device=' + deviceId
  assert.equal(request(socket)['X-Clarvy-Local-Proof'], scope.proof)
  for (state of ['starting', 'folder', 'paused', 'failed']) {
    assert.equal(request(socket)['X-Clarvy-Local-Proof'], undefined)
  }
  state = 'ready'
  // P1-11: allow extra benign query params while still rejecting duplicate/mismatched device params.
  assert.equal(request(socket + '&resume=1')['X-Clarvy-Local-Proof'], scope.proof)
  assert.equal(
    request('wss://local.test/ws/user-chat-bridge?v=2&device=' + deviceId)['X-Clarvy-Local-Proof'],
    scope.proof,
  )
  for (const input of [
    request(socket, { webContentsId: 2 }),
    request(socket, { frame: { parent: {} } }),
    request(socket + '&device=' + enrollment_id),
    request(socket.replace('local.test', 'wrong.test')),
    request(socket.replace(deviceId, enrollment_id)),
  ]) {
    assert.ok(!JSON.stringify(input).includes(scope.proof))
  }
  request(origin + '/api/auth/logout', { method: 'POST' })
  assert.equal(exited, true)
})

test('installLocalRequests notifies onRoutingMode on 2xx POST /api/desktop/routing-mode for this device only', () => {
  const routingEvents = []
  let beforeReq, completed, errored
  const ses = {
    webRequest: {
      onBeforeSendHeaders() {},
      onBeforeRequest(_filter, fn) { beforeReq = fn },
      onCompleted(_filter, fn) { completed = fn },
      onErrorOccurred(_filter, fn) { errored = fn },
    },
  }
  const wc = { session: ses, id: 9, isDestroyed: () => false, getURL: () => origin + '/' }
  installLocalRequests(ses, {
    origin,
    current: () => wc,
    observe: () => {},
    logout: () => {},
    getView: () => ({ id: deviceId, state: 'ready', proof: 'p' }),
    onRoutingMode: (change) => routingEvents.push(change),
  })

  const sendRouting = (id, body, statusCode, overrides = {}) => {
    beforeReq(
      {
        id,
        webContentsId: 9,
        method: 'POST',
        url: origin + '/api/desktop/routing-mode',
        uploadData: [{ bytes: Buffer.from(JSON.stringify(body)) }],
        ...overrides,
      },
      () => {},
    )
    if (statusCode === 'error') {
      errored({ id })
      return
    }
    completed({
      id,
      webContentsId: 9,
      method: 'POST',
      url: origin + '/api/desktop/routing-mode',
      statusCode,
      ...overrides,
    })
  }

  // Current device pause & resume syncs cleanly.
  sendRouting(1, { mode: 'cloud', device_id: deviceId }, 200)
  sendRouting(2, { mode: 'desktop', device_id: deviceId }, 200)
  // Different device, non-2xx status, network error, or subframe must NOT trigger local sync.
  sendRouting(3, { mode: 'cloud', device_id: enrollment_id }, 200)
  sendRouting(4, { mode: 'cloud', device_id: deviceId }, 500)
  sendRouting(5, { mode: 'cloud', device_id: deviceId }, 'error')
  sendRouting(6, { mode: 'cloud', device_id: deviceId }, 200, { frame: { parent: {} } })

  assert.deepEqual(routingEvents, [
    { mode: 'cloud', deviceId },
    { mode: 'desktop', deviceId },
  ])
})

test('opening a project cannot grant a drive, the whole account, private desktop data or a symlink to them', async () => {
  const { projectRoot } = await import('../src/nativeLocal.mjs')
  const { mkdtemp, mkdir, symlink, rm, realpath } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const home = await mkdtemp(path.join(tmpdir(), 'clarvy-scope-'))
  try {
    const privateDir = path.join(home, 'private')
    const project = path.join(home, 'project')
    const link = path.join(home, 'link')
    const options = { home, protectedRoots: [privateDir] }
    await mkdir(privateDir)
    await mkdir(project)
    await symlink(privateDir, link, 'junction')
    for (const bad of [home, privateDir, link, path.parse(home).root, '.']) assert.equal(await projectRoot(bad, options), null)
    assert.equal(await projectRoot(project, options), await realpath(project))
  } finally { await rm(home, { recursive: true, force: true }) }
})
