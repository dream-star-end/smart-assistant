/** Main process only. Product pages have no preload and never receive credentials. */
import path from 'node:path'
import { access, constants as fsConstants, realpath, stat } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { DESKTOP_APP_ID, generatePkceVerifier, pkceChallengeS256, enrollPlatformName } from './enroll.mjs'
import { normalizeIdentityRecord } from './identity.mjs'

const DEVICE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const LIST = '/api/desktop/devices'
const ROUTING_MODE = '/api/desktop/routing-mode'
const CHAT = '/ws/user-chat-bridge'
// limit-registered: desktop.local.pending_routing_max
const PENDING_ROUTING_MAX = 64
// limit-registered: desktop.local.routing_body_max
const ROUTING_BODY_MAX = 4096
const err = (code, userMessage) =>
  Object.assign(new Error(code), { code, ...(userMessage ? { userMessage } : {}) })

export function storageErrorMessage(platform = process.platform) {
  if (platform === 'darwin') return '系统安全存储不可用，请在系统弹窗中允许访问钥匙串后重试。'
  if (platform === 'win32') return '系统凭据加密服务异常，请重启从简或重启电脑后重试。'
  return '系统安全存储不可用，请先启用并解锁系统密钥环后重试。'
}

export const LOCAL_ACCOUNT_ERROR_MESSAGES = Object.freeze({
  'feature-disabled': '当前账号暂未开通本机模式。',
  'server-maintenance': '本机连接服务正在维护中，已暂时使用云端模式。',
  'client-outdated': '当前客户端版本过旧，请升级后再使用本机模式。',
  unavailable: '当前服务暂不可用本机模式，请稍后重试。',
})

export function describeLocalAccountError(code, platform = process.platform) {
  if (code === 'storage') return storageErrorMessage(platform)
  return LOCAL_ACCOUNT_ERROR_MESSAGES[code] || LOCAL_ACCOUNT_ERROR_MESSAGES.unavailable
}

export const PROJECT_ROOT_ERROR_MESSAGES = Object.freeze({
  INVALID_PATH: '路径格式无效，请选择电脑上的具体文件夹。',
  NOT_FOUND: '找不到这个文件夹，可能已被移动、删除或所在磁盘未连接。',
  NOT_DIRECTORY: '所选位置不是文件夹，请选择具体的项目文件夹。',
  NO_PERMISSION: '没有访问这个文件夹的权限，请检查系统目录权限后重试。',
  HOME_OR_DRIVE_ROOT: '不能直接授权整个磁盘或用户主目录，请选择具体的子文件夹。',
  PROTECTED_ROOT: '不能选择系统或应用数据目录，请选择具体的项目文件夹。',
})

// Resolve links before the native grant. Never treat a drive, the entire
// home directory or the desktop's protected credentials as a project.
export async function validateProjectRoot(input, { home, protectedRoots = [] } = {}) {
  if (!input || typeof input !== 'string' || !path.isAbsolute(input)) {
    return { ok: false, code: 'INVALID_PATH', message: PROJECT_ROOT_ERROR_MESSAGES.INVALID_PATH }
  }
  let root
  try {
    root = await realpath(input)
  } catch (error) {
    const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'NO_PERMISSION' : 'NOT_FOUND'
    return { ok: false, code, message: PROJECT_ROOT_ERROR_MESSAGES[code] }
  }
  if (!root || path.parse(root).root === root) {
    return { ok: false, code: 'HOME_OR_DRIVE_ROOT', message: PROJECT_ROOT_ERROR_MESSAGES.HOME_OR_DRIVE_ROOT }
  }
  let info
  try {
    info = await stat(root)
  } catch (error) {
    const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'NO_PERMISSION' : 'NOT_FOUND'
    return { ok: false, code, message: PROJECT_ROOT_ERROR_MESSAGES[code] }
  }
  if (!info?.isDirectory()) {
    return { ok: false, code: 'NOT_DIRECTORY', message: PROJECT_ROOT_ERROR_MESSAGES.NOT_DIRECTORY }
  }
  try {
    await access(root, fsConstants.R_OK)
  } catch {
    return { ok: false, code: 'NO_PERMISSION', message: PROJECT_ROOT_ERROR_MESSAGES.NO_PERMISSION }
  }
  const within = (base, target) => {
    const delta = path.relative(base, target)
    return delta !== '..' && !delta.startsWith('..' + path.sep) && !path.isAbsolute(delta)
  }
  if (home && within(root, await realpath(home).catch(() => home))) {
    return { ok: false, code: 'HOME_OR_DRIVE_ROOT', message: PROJECT_ROOT_ERROR_MESSAGES.HOME_OR_DRIVE_ROOT }
  }
  for (const dir of protectedRoots) {
    if (!dir) continue
    const secure = await realpath(dir).catch(() => dir)
    if (within(secure, root) || within(root, secure)) {
      return { ok: false, code: 'PROTECTED_ROOT', message: PROJECT_ROOT_ERROR_MESSAGES.PROTECTED_ROOT }
    }
  }
  return { ok: true, root }
}

export async function projectRoot(input, { home, protectedRoots }) {
  const checked = await validateProjectRoot(input, { home, protectedRoots })
  return checked.ok ? checked.root : null
}

export function newLocalScope() {
  const proof = randomBytes(32).toString('hex')
  return { proof, hash: createHash('sha256').update(proof).digest('hex') }
}

function parseRoutingModePayload(uploadData) {
  if (!Array.isArray(uploadData) || uploadData.length === 0) return null
  const chunks = []
  let total = 0
  for (const part of uploadData) {
    const bytes = part?.bytes
    if (!bytes || typeof bytes.byteLength !== 'number') continue
    total += bytes.byteLength
    if (total > ROUTING_BODY_MAX) return null
    chunks.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
  }
  if (chunks.length === 0) return null
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const mode = parsed?.mode === 'cloud' || parsed?.mode === 'desktop' ? parsed.mode : null
    if (!mode) return null
    const deviceId = typeof parsed.device_id === 'string' && parsed.device_id.length > 0 ? parsed.device_id : null
    return { mode, deviceId }
  } catch {
    // Ignore malformed or non-JSON routing-mode bodies.
    return null
  }
}

// Only one pinned top-level product, not OAuth windows, frames or the shell.
// Electron attaches the capability after the page has constructed its WebSocket.
export function installLocalRequests(ses, { origin, current, observe, logout, getView, onRoutingMode }) {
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
        if (
          view?.state === 'ready' && view.id &&
          view.proof &&
          url.searchParams.get('device') === view.id &&
          url.searchParams.getAll('device').length === 1
        ) {
          headers['X-Clarvy-Local-Proof'] = view.proof
        }
      }
    } catch { return next({ cancel: true }) }
    next({ requestHeaders: headers })
  })

  if (
    typeof onRoutingMode === 'function' &&
    typeof ses.webRequest.onBeforeRequest === 'function' &&
    typeof ses.webRequest.onCompleted === 'function'
  ) {
    const routingFilter = { urls: [pinned + ROUTING_MODE] }
    const pendingRouting = new Map()
    ses.webRequest.onBeforeRequest(routingFilter, (details, next) => {
      try {
        if (
          matches(details) &&
          details.method === 'POST' &&
          new URL(details.url).pathname === ROUTING_MODE &&
          details.id != null
        ) {
          const payload = parseRoutingModePayload(details.uploadData)
          if (payload) {
            if (pendingRouting.size >= PENDING_ROUTING_MAX) {
              const oldest = pendingRouting.keys().next().value
              if (oldest !== undefined) pendingRouting.delete(oldest)
            }
            pendingRouting.set(details.id, payload)
          }
        }
      } catch {
        // Never block routing-mode requests if body parsing fails.
      }
      next({})
    })
    ses.webRequest.onCompleted(routingFilter, (details) => {
      if (details.id == null) return
      const entry = pendingRouting.get(details.id)
      pendingRouting.delete(details.id)
      if (!entry) return
      if (typeof details.statusCode !== 'number' || details.statusCode < 200 || details.statusCode >= 300) return
      try {
        if (!matches(details)) return
        const view = getView()
        if (view?.id && (!entry.deviceId || entry.deviceId === view.id)) {
          onRoutingMode({ mode: entry.mode, deviceId: view.id })
        }
      } catch {
        // Ignore routing sync callback failures after response completion.
      }
    })
    if (typeof ses.webRequest.onErrorOccurred === 'function') {
      ses.webRequest.onErrorOccurred(routingFilter, (details) => {
        if (details.id != null) pendingRouting.delete(details.id)
      })
    }
  }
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
  if (doc?.kill_switch === true) {
    throw err('server-maintenance', LOCAL_ACCOUNT_ERROR_MESSAGES['server-maintenance'])
  }
  if (doc?.local_mode_available === false) {
    throw err('feature-disabled', LOCAL_ACCOUNT_ERROR_MESSAGES['feature-disabled'])
  }
  if (doc?.native_local && doc.native_local.version != null && doc.native_local.version !== 1) {
    throw err('client-outdated', LOCAL_ACCOUNT_ERROR_MESSAGES['client-outdated'])
  }
  if (doc?.native_local?.version !== 1 || !/^[1-9]\d*$/.test(user) || !Array.isArray(doc.devices) ||
      doc.local_mode_available !== true || doc.kill_switch !== false) {
    throw err('unavailable', LOCAL_ACCOUNT_ERROR_MESSAGES.unavailable)
  }
  return { user: String(user), devices: doc.devices }
}

// Only complete a challenge generated here. Never confirm a URL, enrollment ID,
// account, verifier or workspace proposed by a page or an external deep link.
export async function prepareLocalIdentity({ origin, auth, store, legacy, devices, isCurrent,
  publicName, platform = enrollPlatformName(), fetchImpl, repair = false }) {
  const active = () => { if (!isCurrent()) throw err('cancelled') }
  if (store.kind !== 'encrypted-file') throw err('storage', storageErrorMessage(process.platform))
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
