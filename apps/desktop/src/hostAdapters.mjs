/**
 * Desktop Electron `@openclaude/client-core` 6-Host Adapter Assembly (OCV5-1185 P1-3C):
 *   1. `KeyValueStorageAdapter`   (`createDesktopKeyValueStorageAdapter`)
 *   2. `AuthCredentialAdapter`    (`createDesktopAuthCredentialAdapter` -> `secureRefreshTokenKey`)
 *   3. `CrossTabSyncAdapter`      (`createDesktopCrossTabSyncAdapter` -> multi-window IPC/memory bus)
 *   4. `RefreshLockAdapter`       (`createDesktopRefreshLockAdapter` -> per-profile FIFO mutex)
 *   5. `RuntimeEnvAdapter`        (`createDesktopRuntimeEnvAdapter` -> `clientKind: 'desktop'` + lifecycle hooks)
 *   6. `SessionStorageAdapter`    (`createDesktopSessionStorageAdapter` -> `sessionStorageKey` / `dispatchStorageKey`)
 */
import {
  createMemorySecureStore,
  dispatchStorageKey,
  secureRefreshTokenKey,
  sessionStorageKey,
} from './profileRegistry.mjs'
import { ProfileOriginRegistry } from './security-policy.mjs'

export const DESKTOP_SESSION_SCHEMA_VERSION = 2
export const DEFAULT_DESKTOP_MAX_SESSIONS = 256
export const DEFAULT_DESKTOP_MAX_MESSAGES_PER_SESSION = 800
export const DEFAULT_DESKTOP_DISPATCH_LEASE_TTL_MS = 15_000
const SETTLED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

function clone(value) {
  return structuredClone(value)
}

export function createDesktopKeyValueStorageAdapter({
  store = createMemorySecureStore(),
  namespace = 'clarvy:desktop:kv:',
} = {}) {
  const prefix = typeof namespace === 'string' ? namespace : ''
  const qualify = (key) => {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('storage key must be a non-empty string')
    }
    return `${prefix}${key}`
  }
  return {
    async getItem(key) {
      const value = await store.get(qualify(key))
      return typeof value === 'string' ? value : null
    },
    async setItem(key, value) {
      if (typeof value !== 'string') throw new TypeError('storage value must be a string')
      await store.set(qualify(key), value)
    },
    async removeItem(key) {
      await store.delete(qualify(key))
    },
  }
}

export function createDesktopAuthCredentialAdapter({
  registry = new ProfileOriginRegistry(),
  secureStore = createMemorySecureStore(),
  defaultUserId = 'desktop-user',
  now = () => Date.now(),
} = {}) {
  if (!(registry instanceof ProfileOriginRegistry)) {
    throw new TypeError('ProfileOriginRegistry instance is required')
  }

  function resolveCredentialKey(profileId, userId = defaultUserId) {
    const profile = registry.getProfile(profileId)
    if (!profile) {
      throw new TypeError(`unknown desktop profileId: ${profileId}`)
    }
    return secureRefreshTokenKey(profileId, userId, profile.instanceUid, profile.origin)
  }

  return {
    mode: /** @type {'token'} */ ('token'),
    async getRefreshToken(profileId, userId = defaultUserId) {
      const key = resolveCredentialKey(profileId, userId)
      const raw = await secureStore.get(key)
      if (typeof raw !== 'string' || raw.length === 0) return null
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null
        if (typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) && parsed.exp <= now()) {
          await secureStore.delete(key)
          return null
        }
        return parsed.token
      } catch {
        return null
      }
    },
    async setRefreshToken(profileId, token, exp, userId = defaultUserId) {
      if (typeof token !== 'string' || token.length === 0) {
        throw new TypeError('refresh token must be a non-empty string')
      }
      const key = resolveCredentialKey(profileId, userId)
      await secureStore.set(key, JSON.stringify({ token, exp }))
    },
    async clearRefreshToken(profileId, userId = defaultUserId) {
      const key = resolveCredentialKey(profileId, userId)
      await secureStore.delete(key)
    },
  }
}

export function createDesktopCrossTabSyncAdapter({
  channelName = 'oc_v5_desktop_ipc',
  tabId = `desktop_win_${Math.random().toString(36).slice(2, 10)}`,
  bus = null,
} = {}) {
  const localListeners = new Set()
  let closed = false

  const emit = (event) => {
    if (closed) return
    if (bus && typeof bus.publish === 'function') {
      bus.publish(channelName, event)
      return
    }
    for (const listener of localListeners) {
      if (event.senderTabId !== tabId) listener(event)
    }
  }

  const busUnsub =
    bus && typeof bus.subscribe === 'function'
      ? bus.subscribe(channelName, (event) => {
          if (closed || !event || event.senderTabId === tabId) return
          for (const listener of localListeners) listener(event)
        })
      : null

  return {
    channelName,
    tabId,
    mode: /** @type {'memory'} */ ('memory'),
    publishSessionPersisted({ sessionId, writeEpoch, updatedAt }) {
      emit({ type: 'session_persisted', sessionId, writeEpoch, updatedAt, senderTabId: tabId })
    },
    publishSessionDeleted({ sessionId }) {
      emit({ type: 'session_deleted', sessionId, senderTabId: tabId })
    },
    publishAuthLogout() {
      emit({ type: 'auth_logout', senderTabId: tabId })
    },
    subscribe(listener) {
      if (closed || typeof listener !== 'function') return () => {}
      localListeners.add(listener)
      return () => {
        localListeners.delete(listener)
      }
    },
    close() {
      closed = true
      localListeners.clear()
      busUnsub?.()
    },
  }
}

export function createDesktopRefreshLockAdapter() {
  const tails = new Map()
  return {
    async withRefreshLock(profileId, run) {
      if (typeof profileId !== 'string' || profileId.length === 0) {
        throw new TypeError('profileId must be a non-empty string')
      }
      const previous = tails.get(profileId) ?? Promise.resolve()
      let release
      const current = new Promise((resolve) => {
        release = resolve
      })
      const tail = previous.then(() => current)
      tails.set(profileId, tail)
      await previous
      try {
        return await run()
      } finally {
        release()
        if (tails.get(profileId) === tail) tails.delete(profileId)
      }
    },
  }
}

export function createDesktopRuntimeEnvAdapter({
  clientVersion = '0.5.0',
  clientBuildId,
  fetchImpl = globalThis.fetch,
  createWebSocket,
  initialBackground = false,
  initialOnline = true,
} = {}) {
  let background = Boolean(initialBackground)
  let online = Boolean(initialOnline)
  const bgListeners = new Set()
  const netListeners = new Set()
  const lifecycleListeners = new Map()

  return {
    clientKind: /** @type {'desktop'} */ ('desktop'),
    clientVersion,
    ...(clientBuildId ? { clientBuildId } : {}),
    isBackground() {
      return background
    },
    isOnline() {
      return online
    },
    createWebSocket(url, protocols) {
      if (typeof createWebSocket === 'function') return createWebSocket(url, protocols)
      if (typeof globalThis.WebSocket === 'function') {
        return new globalThis.WebSocket(url, protocols)
      }
      throw new TypeError('WebSocket factory unavailable')
    },
    fetch(input, init = {}) {
      if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation unavailable')
      const headers = {
        'x-openclaude-client-kind': 'desktop',
        'x-openclaude-client-version': clientVersion,
        'x-openclaude-client-mode': 'native',
        ...(init?.headers ?? {}),
      }
      return fetchImpl(input, { ...init, headers })
    },
    subscribeBackgroundChange(listener) {
      if (typeof listener !== 'function') return () => {}
      bgListeners.add(listener)
      return () => {
        bgListeners.delete(listener)
      }
    },
    subscribeNetworkChange(listener) {
      if (typeof listener !== 'function') return () => {}
      netListeners.add(listener)
      return () => {
        netListeners.delete(listener)
      }
    },
    subscribeLifecycleEvent(event, listener) {
      if (typeof listener !== 'function') return () => {}
      let set = lifecycleListeners.get(event)
      if (!set) {
        set = new Set()
        lifecycleListeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },
    setBackgroundState(next) {
      background = Boolean(next)
      for (const listener of bgListeners) listener(background)
    },
    setOnlineState(next) {
      online = Boolean(next)
      for (const listener of netListeners) listener(online)
    },
    emitLifecycleEvent(event) {
      for (const listener of lifecycleListeners.get(event) ?? []) listener()
    },
  }
}

function stripSessionJournalFields(session) {
  const {
    _pendingDispatches: _legacyPending,
    _pendingControls,
    _settledDispatchMsgIds: _settledMsgIds,
    ...clean
  } = session
  void _legacyPending
  void _pendingControls
  void _settledMsgIds
  return clean
}

function normalizeWriteEpoch(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function parseDispatchAttempt(idempotencyKey) {
  if (typeof idempotencyKey !== 'string') return 0
  const match = /:(\d+)$/.exec(idempotencyKey)
  if (!match) return 0
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function createDesktopSessionStorageAdapter({
  profileId = 'prod',
  userId = 'desktop-user',
  instanceUid,
  store = createMemorySecureStore(),
  ownerId: explicitOwnerId,
  leaseTtlMs = DEFAULT_DESKTOP_DISPATCH_LEASE_TTL_MS,
  maxSessions = DEFAULT_DESKTOP_MAX_SESSIONS,
  maxMessagesPerSession = DEFAULT_DESKTOP_MAX_MESSAGES_PER_SESSION,
  now = () => Date.now(),
  onRemoteNewerSession: initialOnRemoteNewer,
} = {}) {
  const sessKey = sessionStorageKey(profileId, userId, instanceUid)
  const dispKey = dispatchStorageKey(profileId, userId, instanceUid)
  const effectiveLeaseTtlMs = Math.max(50, leaseTtlMs)
  const ownerId =
    explicitOwnerId ??
    `desk_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`
  let onRemoteNewerSession = initialOnRemoteNewer
  let dead = false
  /** @type {Promise<unknown>} */
  let txTail = Promise.resolve()

  const state = {
    loaded: false,
    sessions: new Map(),
    pending: new Map(),
    settled: new Map(),
  }

  /**
   * @template T
   * @param {() => Promise<T> | T} run
   * @returns {Promise<T>}
   */
  function withTx(run) {
    const next = txTail.then(run, run)
    txTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const dispatchRecordKey = (sessId, msgId) => `${sessId}\0${msgId}`
  const controlRecordKey = (sessId, controlId) => `control\0${sessId}\0${controlId}`
  const leaseKey = (oid) => `lease\0${oid}`

  async function ensureHydrated() {
    if (state.loaded) return
    const [rawSess, rawDisp] = await Promise.all([store.get(sessKey), store.get(dispKey)])
    if (typeof rawDisp === 'string' && rawDisp.length > 0) {
      try {
        const parsed = JSON.parse(rawDisp)
        for (const [k, v] of parsed?.pending ?? []) state.pending.set(k, v)
        for (const [k, v] of parsed?.settled ?? []) state.settled.set(k, v)
      } catch {
        /* ignore corrupt snapshot */
      }
    }
    if (typeof rawSess === 'string' && rawSess.length > 0) {
      try {
        const parsed = JSON.parse(rawSess)
        const list = Array.isArray(parsed) ? parsed : (parsed?.sessions ?? [])
        for (const rec of list) {
          if (rec?.id) state.sessions.set(rec.id, stripSessionJournalFields(rec))
        }
      } catch {
        /* ignore corrupt snapshot */
      }
    }
    state.loaded = true
  }

  async function commitSessions() {
    if (state.sessions.size > maxSessions) {
      const protectedIds = new Set(
        [...state.pending.values()].map((e) => e?.sessId).filter(Boolean),
      )
      const evictable = [...state.sessions.values()]
        .filter((s) => !protectedIds.has(s.id))
        .sort((a, b) => (a.lastAt ?? 0) - (b.lastAt ?? 0))
      while (state.sessions.size > maxSessions && evictable.length > 0) {
        state.sessions.delete(evictable.shift().id)
      }
    }
    await store.set(
      sessKey,
      JSON.stringify({
        schemaVersion: DESKTOP_SESSION_SCHEMA_VERSION,
        sessions: [...state.sessions.values()],
      }),
    )
  }

  async function commitDispatches() {
    await store.set(
      dispKey,
      JSON.stringify({
        schemaVersion: DESKTOP_SESSION_SCHEMA_VERSION,
        pending: [...state.pending.entries()],
        settled: [...state.settled.entries()],
      }),
    )
  }

  function isAlreadySettled(settled, item) {
    if (!settled) return false
    if (settled.terminal === true) return true
    const idem = item?.payload?.idempotencyKey
    if (settled.settledIdempotencyKey && idem === settled.settledIdempotencyKey) return true
    return parseDispatchAttempt(idem) <= (settled.settledAttempt ?? 0)
  }

  function sweepSettled(nowMs = now()) {
    const cutoff = nowMs - SETTLED_RETENTION_MS
    for (const [k, rec] of [...state.settled]) {
      if (typeof rec?.settledAt === 'number' && rec.settledAt > 0 && rec.settledAt < cutoff) {
        state.settled.delete(k)
      }
    }
  }

  function collectDispatches() {
    const out = []
    for (const value of state.pending.values()) {
      if (!value || value.kind === 'control' || value.kind === 'tab_lease') continue
      if (!value.sessId || !value.msgId) continue
      if (!isAlreadySettled(state.settled.get(dispatchRecordKey(value.sessId, value.msgId)), value)) {
        out.push(clone(value))
      }
    }
    return out.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  }

  function collectControls() {
    const out = []
    for (const value of state.pending.values()) {
      if (
        value?.kind === 'control' &&
        value.sessId &&
        value.controlId &&
        !state.settled.has(controlRecordKey(value.sessId, value.controlId))
      ) {
        out.push(clone(value))
      }
    }
    return out.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  }

  function applyPutSession(s) {
    const existing = state.sessions.get(s.id)
    const incomingEpoch = normalizeWriteEpoch(s._writeEpoch)
    const existingEpoch = normalizeWriteEpoch(existing?._writeEpoch)
    if (existing && existingEpoch > incomingEpoch) {
      const newer = clone(stripSessionJournalFields(existing))
      onRemoteNewerSession?.(newer)
      return { written: false, writeEpoch: existingEpoch, newerRemote: newer }
    }
    const clean = stripSessionJournalFields(clone(s))
    if (Array.isArray(clean.messages) && clean.messages.length > maxMessagesPerSession) {
      clean.messages = clean.messages.slice(-maxMessagesPerSession)
    }
    state.sessions.set(s.id, clean)
    return { written: true, writeEpoch: incomingEpoch }
  }

  const adapter = {
    userId,
    ownerId,
    setOnRemoteNewerSession(cb) {
      onRemoteNewerSession = cb
    },
    putSessionWithResult(s) {
      return withTx(async () => {
        if (dead || !s?.id) return { written: false, writeEpoch: s?._writeEpoch ?? 0 }
        await ensureHydrated()
        const res = applyPutSession(s)
        if (res.written) await commitSessions()
        return res
      })
    },
    async putSession(s) {
      await adapter.putSessionWithResult(s)
    },
    putSessionDurably(s) {
      return withTx(async () => {
        if (dead) throw new Error('session store is closed')
        if (!s?.id) throw new Error('session id is required')
        await ensureHydrated()
        const res = applyPutSession(s)
        if (res.written) await commitSessions()
      })
    },
    putPendingDispatch(sessId, item) {
      return withTx(async () => {
        if (dead) throw new Error('session store is closed')
        if (!sessId || !item?.msgId) throw new Error('pending dispatch identity is required')
        await ensureHydrated()
        state.pending.set(dispatchRecordKey(sessId, item.msgId), clone({ sessId, ...item }))
        await commitDispatches()
      })
    },
    claimPendingDispatch(sessId, item, opts) {
      return withTx(async () => {
        if (dead) throw new Error('session store is closed')
        if (!sessId || !item?.msgId || !opts?.claimToken) {
          throw new Error('pending dispatch claim identity is required')
        }
        await ensureHydrated()
        const nowMs = now()
        sweepSettled(nowMs)
        const key = dispatchRecordKey(sessId, item.msgId)
        if (isAlreadySettled(state.settled.get(key), item)) {
          return { status: /** @type {'conflict_settled'} */ ('conflict_settled') }
        }
        const existing = state.pending.get(key)
        const otherOwner = existing?._dispatchOwnerId
        const otherLease =
          otherOwner && otherOwner !== ownerId ? state.pending.get(leaseKey(otherOwner)) : undefined
        const otherAlive =
          Boolean(existing?._dispatchClaimToken && existing._dispatchClaimToken !== opts.claimToken) &&
          (otherOwner === ownerId ||
            Boolean(
              otherLease &&
                !otherLease.closed &&
                nowMs - (otherLease.heartbeatAt ?? 0) <= effectiveLeaseTtlMs,
            ))
        if (opts.action === 'release') {
          if (
            !existing ||
            existing._dispatchOwnerId !== ownerId ||
            existing._dispatchClaimToken !== opts.claimToken ||
            existing._dispatchChannel !== opts.channel
          ) {
            return {
              status: /** @type {'conflict_other_channel'} */ ('conflict_other_channel'),
              ...(existing?._steerPendingKey ? { steerPendingKey: existing._steerPendingKey } : {}),
            }
          }
          const allowClear = opts.clearSteerPendingKey === true && !existing._steerHasPriorAttempt
          const keptKey = allowClear ? undefined : existing._steerPendingKey || item._steerPendingKey
          state.pending.set(key, {
            sessId,
            msgId: item.msgId,
            payload: existing.payload,
            enqueuedAt: existing.enqueuedAt,
            ...(keptKey ? { _steerPendingKey: keptKey, _steerHasPriorAttempt: true } : {}),
          })
          await commitDispatches()
          return {
            status: /** @type {'acquired'} */ ('acquired'),
            payload: existing.payload,
            enqueuedAt: existing.enqueuedAt,
            ...(keptKey ? { steerPendingKey: keptKey, hadPriorSteerAttempt: true } : {}),
          }
        }
        if (opts.channel === 'chat') {
          const heldSteer = Boolean(existing?._steerPendingKey) && !opts.overrideAmbiguousSteer
          if (heldSteer || otherAlive) {
            return {
              status: /** @type {'conflict_other_channel'} */ ('conflict_other_channel'),
              ...(existing?._steerPendingKey ? { steerPendingKey: existing._steerPendingKey } : {}),
            }
          }
          state.pending.set(leaseKey(ownerId), { kind: 'tab_lease', ownerId, heartbeatAt: nowMs })
          state.pending.set(key, {
            sessId,
            msgId: item.msgId,
            payload: item.payload,
            enqueuedAt: item.enqueuedAt,
            _dispatchChannel: 'chat',
            _dispatchOwnerId: ownerId,
            _dispatchClaimToken: opts.claimToken,
            _dispatchClaimedAt: nowMs,
          })
          await commitDispatches()
          return {
            status: /** @type {'acquired'} */ ('acquired'),
            payload: item.payload,
            enqueuedAt: item.enqueuedAt,
          }
        }
        if (existing?._dispatchChannel === 'chat' || (existing?._dispatchChannel === 'steer' && otherAlive)) {
          return {
            status: /** @type {'conflict_other_channel'} */ ('conflict_other_channel'),
            ...(existing?._steerPendingKey ? { steerPendingKey: existing._steerPendingKey } : {}),
          }
        }
        const effectiveKey = existing?._steerPendingKey || item._steerPendingKey
        const hadPrior = Boolean(
          existing?._steerPendingKey || existing?._steerHasPriorAttempt || item._steerHasPriorAttempt,
        )
        state.pending.set(leaseKey(ownerId), { kind: 'tab_lease', ownerId, heartbeatAt: nowMs })
        state.pending.set(key, {
          sessId,
          msgId: item.msgId,
          payload: existing?.payload ?? item.payload,
          enqueuedAt: existing?.enqueuedAt ?? item.enqueuedAt,
          ...(effectiveKey ? { _steerPendingKey: effectiveKey } : {}),
          ...(hadPrior ? { _steerHasPriorAttempt: true } : {}),
          _dispatchChannel: 'steer',
          _dispatchOwnerId: ownerId,
          _dispatchClaimToken: opts.claimToken,
          _dispatchClaimedAt: nowMs,
        })
        await commitDispatches()
        return {
          status: /** @type {'acquired'} */ ('acquired'),
          ...(effectiveKey ? { steerPendingKey: effectiveKey } : {}),
          ...(hadPrior ? { hadPriorSteerAttempt: true } : {}),
        }
      })
    },
    deletePendingDispatch(sessId, msgId, opts) {
      return withTx(async () => {
        if (dead || !sessId || !msgId) return
        await ensureHydrated()
        const key = dispatchRecordKey(sessId, msgId)
        const existing = state.pending.get(key)
        const ackAttempt =
          typeof opts?.attempt === 'number'
            ? opts.attempt
            : parseDispatchAttempt(opts?.idempotencyKey ?? existing?.payload?.idempotencyKey)
        state.settled.set(key, {
          key,
          settledAt: now(),
          settledAttempt: ackAttempt,
          ...(opts?.idempotencyKey ? { settledIdempotencyKey: opts.idempotencyKey } : {}),
          ...(opts?.terminal ? { terminal: true } : {}),
        })
        state.pending.delete(key)
        await commitDispatches()
      })
    },
    putPendingControl(item) {
      return withTx(async () => {
        if (dead) throw new Error('session store is closed')
        if (!item?.sessId || !item.controlId || item.kind !== 'control') {
          throw new Error('pending control identity is required')
        }
        await ensureHydrated()
        state.pending.set(controlRecordKey(item.sessId, item.controlId), clone(item))
        await commitDispatches()
      })
    },
    deletePendingControl(sessId, controlId) {
      return withTx(async () => {
        if (dead || !sessId || !controlId) return
        await ensureHydrated()
        const key = controlRecordKey(sessId, controlId)
        state.settled.set(key, { key, settledAt: now(), settledAttempt: 0, terminal: true })
        state.pending.delete(key)
        await commitDispatches()
      })
    },
    getPendingControls() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        sweepSettled()
        return collectControls()
      })
    },
    getPendingDispatches() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        sweepSettled()
        return collectDispatches()
      })
    },
    getAllForHydration() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        sweepSettled()
        const dispatches = collectDispatches()
        const controls = collectControls()
        return [...state.sessions.values()].map((s) => {
          const sessDispatches = dispatches
            .filter((d) => d.sessId === s.id)
            .map(({ sessId: _sid, ...rest }) => {
              void _sid
              return rest
            })
          const sessControls = controls.filter((c) => c.sessId === s.id)
          return {
            ...clone(stripSessionJournalFields(s)),
            ...(sessDispatches.length ? { _pendingDispatches: sessDispatches } : {}),
            ...(sessControls.length ? { _pendingControls: sessControls } : {}),
          }
        })
      })
    },
    getSession(id) {
      return withTx(async () => {
        if (dead) return undefined
        await ensureHydrated()
        const s = state.sessions.get(id)
        return s ? clone(stripSessionJournalFields(s)) : undefined
      })
    },
    getAll() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        return [...state.sessions.values()].map((s) => clone(stripSessionJournalFields(s)))
      })
    },
    deleteSession(id) {
      return withTx(async () => {
        if (dead || !id) return
        await ensureHydrated()
        state.sessions.delete(id)
        for (const [k, v] of [...state.pending]) {
          if (v?.sessId === id) state.pending.delete(k)
        }
        await Promise.all([commitSessions(), commitDispatches()])
      })
    },
    wipe() {
      dead = true
      return withTx(async () => {
        state.sessions.clear()
        state.pending.clear()
        state.settled.clear()
        state.loaded = true
        await Promise.all([store.delete(sessKey), store.delete(dispKey)])
      })
    },
    close() {
      dead = true
    },
  }

  return adapter
}

/**
 * @param {{
 *   registry?: ProfileOriginRegistry,
 *   secureStore?: any,
 *   kvStore?: any,
 *   sessionStore?: any,
 *   profileId?: string,
 *   userId?: string,
 *   clientVersion?: string,
 *   clientBuildId?: string,
 *   fetchImpl?: (input: string, init?: any) => Promise<any>,
 *   createWebSocket?: (url: string, protocols?: string[]) => any,
 *   bus?: any,
 *   now?: () => number,
 * }} [options]
 */
export function createDesktopHostAdapters({
  registry = new ProfileOriginRegistry(),
  secureStore = createMemorySecureStore(),
  kvStore,
  sessionStore,
  profileId = 'prod',
  userId = 'desktop-user',
  clientVersion = '0.5.0',
  clientBuildId,
  fetchImpl,
  createWebSocket,
  bus,
  now,
} = {}) {
  return {
    authCredential: createDesktopAuthCredentialAdapter({
      registry,
      secureStore,
      defaultUserId: userId,
      now,
    }),
    runtimeEnv: createDesktopRuntimeEnvAdapter({
      clientVersion,
      clientBuildId,
      fetchImpl,
      createWebSocket,
    }),
    keyValueStorage: createDesktopKeyValueStorageAdapter({
      store: kvStore ?? secureStore,
    }),
    refreshLock: createDesktopRefreshLockAdapter(),
    crossTabSync: createDesktopCrossTabSyncAdapter({ bus }),
    sessionStorage: createDesktopSessionStorageAdapter({
      profileId,
      userId,
      store: sessionStore ?? secureStore,
      now,
    }),
  }
}
