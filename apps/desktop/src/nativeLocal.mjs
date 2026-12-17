/** Main process only. Product pages have no preload and never receive credentials. */
import path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { DESKTOP_APP_ID, generatePkceVerifier, pkceChallengeS256, enrollPlatformName } from './enroll.mjs'
import { normalizeIdentityRecord } from './identity.mjs'

const DEVICE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const LIST = '/api/desktop/devices'
const CHAT = '/ws/user-chat-bridge'
const err = (code) => Object.assign(new Error(code), { code })

// Resolve links before the native grant. Never treat a drive, the entire
// home directory or the desktop's protected credentials as a project.
export async function projectRoot(input, { home, protectedRoots }) {
  if (!input || !path.isAbsolute(input)) return null
  const root = await realpath(input).catch(() => null)
  if (!root || path.parse(root).root === root || !(await stat(root).catch(() => null))?.isDirectory()) return null
  const within = (base, target) => {
    const delta = path.relative(base, target)
    return delta !== '..' && !delta.startsWith('..' + path.sep) && !path.isAbsolute(delta)
  }
  if (within(root, await realpath(home).catch(() => home))) return null
  for (const dir of protectedRoots) {
    const secure = await realpath(dir).catch(() => dir)
    if (within(secure, root) || within(root, secure)) return null
  }
  return root
}

export function newLocalScope() {
  const proof = randomBytes(32).toString('hex')
  return { proof, hash: createHash('sha256').update(proof).digest('hex') }
}

// Only one pinned top-level product, not OAuth windows, frames or the shell.
// Electron attaches the capability after the page has constructed its WebSocket.
export function installLocalRequests(ses, { origin, current, observe, logout, getView }) {
  const pinned = new URL(origin).origin
  const socketOrigin = pinned.replace(/^http/, 'ws')
  const matches = (details) => {
    const wc = current()
    if (!wc || wc.isDestroyed() || details.webContentsId !== wc.id || wc.session !== ses) return false
    try {
      if (new URL(wc.getURL()).origin !== pinned) return false
      if (details.frame?.parent) return false
      return !details.frame?.url || new URL(details.frame.url).origin === pinned
    } catch { return false }
  }
  const filter = { urls: [pinned + '/api/*', socketOrigin + '/ws/*'] }
  ses.webRequest.onBeforeSendHeaders(filter, (details, next) => {
    const headers = { ...details.requestHeaders }
    try {
      if (!matches(details)) return next({})
      const url = new URL(details.url)
      const header = name => Object.keys(headers).find(k => k.toLowerCase() === name)
      delete headers[header('x-clarvy-local-proof')]
      delete headers[header('x-clarvy-local-view')]
      if (url.origin === pinned && details.method === 'POST' && url.pathname === '/api/auth/logout') logout()
      if (url.origin === pinned && details.method === 'GET' && url.pathname === LIST) {
        const auth = headers[header('authorization')]
        if (typeof auth === 'string' && /^Bearer [^\s]+$/.test(auth)) observe(auth)
        const view = getView()
        headers['X-Clarvy-Local-View'] = (view?.state || 'starting') + '.' + (view?.id || '-')
      }
      if (url.origin === socketOrigin && url.pathname === CHAT && details.resourceType === 'webSocket' &&
          headers[header('origin')] === pinned) {
        const view = getView()
        if (view?.id && view.proof && url.search === '?device=' + view.id) {
          headers['X-Clarvy-Local-Proof'] = view.proof
        }
      }
    } catch { return next({ cancel: true }) }
    next({ requestHeaders: headers })
  })
}

export async function localRequest(origin, auth, pathname, body, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(new URL(pathname, origin).href, {
    method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
    headers: { accept: 'application/json', ...(auth ? { authorization: auth } : {}),
      ...(body ? { 'content-type': 'application/json' } : { 'x-clarvy-local-view': 'starting.-' }) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10000),
  })
  const doc = await res.json()
  if (!res.ok) throw err(doc?.error?.code === 'DEVICE_LIMIT' ? 'limit' :
    res.status === 401 || res.status === 403 ? 'unauthorized' : 'unavailable')
  return doc
}

export async function readLocalAccount(origin, auth, fetchImpl) {
  let doc
  try {
    doc = await localRequest(origin, auth, LIST, undefined, fetchImpl)
  } catch (error) {
    // Only the idempotent probe is safe to retry, never enroll/confirm/finish.
    if (!(error instanceof TypeError) && error?.name !== 'TimeoutError') throw error
    doc = await localRequest(origin, auth, LIST, undefined, fetchImpl)
  }
  const user = doc?.native_local?.account
  if (doc?.native_local?.version !== 1 || !/^[1-9]\d*$/.test(user) || !Array.isArray(doc.devices) ||
      doc.local_mode_available !== true || doc.kill_switch !== false) throw err('unavailable')
  return { user: String(user), devices: doc.devices }
}

// Only complete a challenge generated here. Never confirm a URL, enrollment ID,
// account, verifier or workspace proposed by a page or an external deep link.
export async function prepareLocalIdentity({ origin, auth, store, legacy, devices, isCurrent,
  publicName, platform = enrollPlatformName(), fetchImpl, repair = false }) {
  const active = () => { if (!isCurrent()) throw err('cancelled') }
  if (store.kind !== 'encrypted-file') throw err('storage')
  const saved = await store.load()
  active()
  const known = value => value && DEVICE.test(value.deviceId) && devices.find(d => d.id === value.deviceId)
  if (known(saved)) return saved
  if (saved && !repair) throw err('revoked')
  if (!saved) {
    for (const old of legacy) {
      const candidate = await old.load()
      active()
      if (!known(candidate)) continue
      await store.save(candidate)
      return candidate
    }
  }
  const verifier = generatePkceVerifier()
  active()
  const start = await localRequest(origin, null, '/api/desktop/enroll/start', {
    app_id: DESKTOP_APP_ID, public_name: publicName, platform, pkce_challenge: pkceChallengeS256(verifier),
  }, fetchImpl)
  const id = start.enrollment_id
  if (!DEVICE.test(id)) throw err('invalid-enrollment')
  active()
  const confirmation = await localRequest(origin, auth, '/api/desktop/enroll/confirm', { enrollment_id: id }, fetchImpl)
  if (confirmation.enrollment_id !== id || !/^[a-f0-9]{64}$/.test(confirmation.code)) throw err('invalid-confirmation')
  active()
  const finish = await localRequest(origin, null, '/api/desktop/enroll/finish', {
    enrollment_id: id, code: confirmation.code, pkce_verifier: verifier,
  }, fetchImpl)
  const record = normalizeIdentityRecord(finish)
  if (!DEVICE.test(record.deviceId) || !record.device_credential.startsWith('oc-dv.' + record.deviceId + '.')) {
    throw err('invalid-identity')
  }
  // An already issued identity belongs only to this account's encrypted store.
  // Preserve it even when the window closed in the last round trip.
  await store.save(record)
  active()
  return record
}

// A refresh of the same login must not rotate a healthy device or duplicate an
// enrollment. The renderer never supplies the identity, platform or session ID.
export function createLoginDriver({ read, activate, reset, failure }) {
  let revision = 0
  let observed = null
  let active = null
  let tail = Promise.resolve()
  const enqueue = (fn) => {
    const task = tail.then(fn)
    tail = task.catch(() => {})
    return task
  }
  function clear() {
    revision++
    observed = null
    active = null
    const stopping = Promise.resolve(reset())
    return enqueue(() => stopping)
  }
  function observe(auth, force = false, repair = false) {
    if (!auth || (!force && auth === observed)) return tail
    observed = auth
    const seq = ++revision
    const valid = () => seq === revision
    return enqueue(async () => {
      if (!valid()) return
      try {
        const account = await read(auth)
        if (!valid()) return
        if (active?.user === account.user && !force && active.id &&
            account.devices.some(d => d.id === active.id)) {
          active.auth = auth
          return
        }
        if (active) await reset()
        if (!valid()) return
        const owner = { ...account, auth, id: null, remote: false }
        active = owner
        await activate(owner, () => active === owner && valid(), repair)
      } catch (error) {
        if (!valid()) return
        if (active?.auth !== auth) { active = null; await reset() }
        if (valid()) failure(error.code || 'failed')
      }
    })
  }
  return { observe, clear, get current() { return active }, retry: (repair = false) => observe(observed, true, repair) }
}
