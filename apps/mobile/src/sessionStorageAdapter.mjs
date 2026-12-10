/**
 * Mobile `SessionStorageAdapter` (OCV5-1185 P1-3C):
 * - Namespace isolated by `(profileId, userId)` using injective length-prefixed store keys;
 * - Serialized FIFO async transactions (`withTx`) over an injected Preferences/SQLite KV bridge;
 * - Bounded atomic persistence (`maxSessions`, `maxMessagesPerSession`, `maxPayloadBytes`,
 *   `maxSettledRecords`) so mobile bridge writes stay deterministic and never evict sessions with
 *   unresolved pending dispatches/controls;
 * - Schema v1 -> v2 migration + journal hydration (`getAllForHydration`), writeEpoch fencing
 *   (`decideSessionPut`), chat/steer channel claim (`claimPendingDispatch`), attempt-aware
 *   settlement tombstones (`deletePendingDispatch`), and fail-closed `wipe()` / `close()`.
 */
import { createMemoryPreferencesBridge } from './adapters/mobileKeyValueStorage.mjs'

export const MOBILE_SESSION_SCHEMA_VERSION = 2
export const DEFAULT_MOBILE_MAX_SESSIONS = 128
export const DEFAULT_MOBILE_MAX_MESSAGES_PER_SESSION = 400
export const DEFAULT_MOBILE_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024
export const DEFAULT_MOBILE_MAX_SETTLED_RECORDS = 512
export const DEFAULT_MOBILE_DISPATCH_LEASE_TTL_MS = 15_000
const SETTLED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const USER_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/

function encodePart(value) {
  return `${value.length}:${value}`
}

function assertNamespaceIds(profileId, userId) {
  if (typeof profileId !== 'string' || !PROFILE_ID_PATTERN.test(profileId)) {
    throw new TypeError('invalid mobile session storage profileId')
  }
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new TypeError('invalid mobile session storage userId')
  }
}

export function buildMobileSessionStoreKey(profileId, userId) {
  assertNamespaceIds(profileId, userId)
  return `ocv5_mobile_sessions|${encodePart(profileId)}|${encodePart(userId)}`
}

export function buildMobileDispatchStoreKey(profileId, userId) {
  assertNamespaceIds(profileId, userId)
  return `ocv5_mobile_dispatches|${encodePart(profileId)}|${encodePart(userId)}`
}

function clone(value) {
  return structuredClone(value)
}

function normalizeWriteEpoch(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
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

function decideSessionPut(existing, incoming) {
  const incomingEpoch = normalizeWriteEpoch(incoming?._writeEpoch)
  const existingEpoch = normalizeWriteEpoch(existing?._writeEpoch)
  if (existing && existingEpoch > incomingEpoch) {
    return {
      written: false,
      writeEpoch: existingEpoch,
      newerRemote: stripSessionJournalFields(existing),
    }
  }
  return { written: true, writeEpoch: incomingEpoch }
}

function pendingDispatchKey(sessId, msgId) {
  return `${sessId}\0${msgId}`
}

function pendingControlKey(sessId, controlId) {
  return `control\0${sessId}\0${controlId}`
}

function tabLeaseKey(ownerId) {
  return `lease\0${ownerId}`
}

function parseDispatchAttempt(idempotencyKey) {
  if (typeof idempotencyKey !== 'string') return 0
  const match = /:(\d+)$/.exec(idempotencyKey)
  if (!match) return 0
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function isValidAttemptNum(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function shouldKeepNewerQueuedDispatchRetry(pendingIdempotencyKey, opts) {
  if (opts?.terminal) return false
  const hasExplicitAck =
    isValidAttemptNum(opts?.attempt) || typeof opts?.idempotencyKey === 'string'
  if (!hasExplicitAck || !pendingIdempotencyKey) return false
  const pendingAttempt = parseDispatchAttempt(pendingIdempotencyKey)
  const ackAttempt = isValidAttemptNum(opts?.attempt)
    ? opts.attempt
    : parseDispatchAttempt(opts?.idempotencyKey)
  return pendingAttempt > ackAttempt && pendingIdempotencyKey !== opts?.idempotencyKey
}

function decideDispatchSettlement(key, settledAt, prevSettled, existingPending, opts) {
  const hasExplicitAck =
    isValidAttemptNum(opts?.attempt) || typeof opts?.idempotencyKey === 'string'
  const terminal = Boolean(
    prevSettled?.terminal ||
      opts?.terminal ||
      (!hasExplicitAck && existingPending?._dispatchChannel === 'steer'),
  )
  const ackAttempt = isValidAttemptNum(opts?.attempt)
    ? opts.attempt
    : parseDispatchAttempt(
        hasExplicitAck ? opts?.idempotencyKey : existingPending?.payload?.idempotencyKey,
      )
  const fallbackIdem = hasExplicitAck
    ? prevSettled?.settledIdempotencyKey
    : existingPending?.payload?.idempotencyKey
  const settledIdempotencyKey =
    opts?.idempotencyKey ?? fallbackIdem ?? prevSettled?.settledIdempotencyKey
  const keepNewerRetry =
    !terminal &&
    existingPending !== undefined &&
    existingPending._dispatchChannel !== 'steer' &&
    shouldKeepNewerQueuedDispatchRetry(existingPending.payload?.idempotencyKey, opts)
  return {
    nextSettled: {
      key,
      settledAt,
      settledAttempt: Math.max(prevSettled?.settledAttempt ?? 0, ackAttempt),
      ...(settledIdempotencyKey ? { settledIdempotencyKey } : {}),
      ...(terminal ? { terminal: true } : {}),
    },
    shouldDeletePending: !keepNewerRetry,
  }
}

function isDispatchItemAlreadySettled(settled, item) {
  if (!settled) return false
  if (settled.terminal === true) return true
  const idem = item?.payload?.idempotencyKey
  if (settled.settledIdempotencyKey && idem === settled.settledIdempotencyKey) return true
  const itemAttempt = parseDispatchAttempt(idem)
  const settledAttempt = typeof settled.settledAttempt === 'number' ? settled.settledAttempt : 0
  return itemAttempt <= settledAttempt
}

function isOtherDispatchOwnerAlive(
  existing,
  callerOwnerId,
  callerClaimToken,
  otherLease,
  nowMs,
  leaseTtlMs,
) {
  if (!existing?._dispatchClaimToken || existing._dispatchClaimToken === callerClaimToken) {
    return false
  }
  const existingOwner = existing._dispatchOwnerId
  if (!existingOwner) {
    const claimedAt = typeof existing._dispatchClaimedAt === 'number' ? existing._dispatchClaimedAt : 0
    return claimedAt > 0 && nowMs - claimedAt <= leaseTtlMs
  }
  if (existingOwner === callerOwnerId) return true
  if (!otherLease || otherLease.closed === true) return false
  return typeof otherLease.heartbeatAt === 'number' && nowMs - otherLease.heartbeatAt <= leaseTtlMs
}

function decideDispatchChannelClaim(sessId, item, opts, settled, existing, otherLease) {
  if (isDispatchItemAlreadySettled(settled, item)) {
    return { result: { status: /** @type {'conflict_settled'} */ ('conflict_settled') } }
  }
  const conflict = () => ({
    result: {
      status: /** @type {'conflict_other_channel'} */ ('conflict_other_channel'),
      ...(existing?._steerPendingKey ? { steerPendingKey: existing._steerPendingKey } : {}),
    },
  })
  if (opts.action === 'release') {
    const owns =
      existing !== undefined &&
      existing._dispatchOwnerId === opts.ownerId &&
      existing._dispatchClaimToken === opts.claimToken &&
      existing._dispatchChannel === opts.channel
    if (!owns) return conflict()
    const allowClear = opts.clearSteerPendingKey === true && !existing._steerHasPriorAttempt
    const keptSteerKey = allowClear ? undefined : existing._steerPendingKey || item._steerPendingKey
    const markPriorAttempt = !allowClear && Boolean(keptSteerKey)
    return {
      result: {
        status: /** @type {'acquired'} */ ('acquired'),
        payload: existing.payload,
        enqueuedAt: existing.enqueuedAt,
        ...(keptSteerKey ? { steerPendingKey: keptSteerKey } : {}),
        ...(markPriorAttempt ? { hadPriorSteerAttempt: true } : {}),
      },
      nextRecord: {
        sessId,
        msgId: item.msgId,
        payload: existing.payload,
        enqueuedAt: existing.enqueuedAt,
        ...(keptSteerKey ? { _steerPendingKey: keptSteerKey } : {}),
        ...(markPriorAttempt ? { _steerHasPriorAttempt: true } : {}),
      },
    }
  }
  const otherAlive = isOtherDispatchOwnerAlive(
    existing,
    opts.ownerId,
    opts.claimToken,
    otherLease,
    opts.nowMs,
    opts.leaseTtlMs,
  )
  const existingChannel = existing?._dispatchChannel
  if (opts.channel === 'chat') {
    const itemAttempt = parseDispatchAttempt(item.payload?.idempotencyKey)
    const existingAttempt = existing ? parseDispatchAttempt(existing.payload?.idempotencyKey) : -1
    const supersedes = existingChannel === 'chat' && itemAttempt > existingAttempt
    const heldSteer = Boolean(existing?._steerPendingKey) && !opts.overrideAmbiguousSteer
    const blocked =
      otherAlive && (existingChannel === 'steer' || (existingChannel === 'chat' && !supersedes))
    if (heldSteer || blocked) return conflict()
    const useIncoming = !existing || itemAttempt >= existingAttempt
    const effectivePayload = useIncoming ? item.payload : existing.payload
    const effectiveEnqueuedAt = useIncoming ? item.enqueuedAt : existing.enqueuedAt
    return {
      result: {
        status: /** @type {'acquired'} */ ('acquired'),
        payload: effectivePayload,
        enqueuedAt: effectiveEnqueuedAt,
      },
      nextRecord: {
        sessId,
        msgId: item.msgId,
        payload: effectivePayload,
        enqueuedAt: effectiveEnqueuedAt,
        _dispatchChannel: 'chat',
        _dispatchOwnerId: opts.ownerId,
        _dispatchClaimToken: opts.claimToken,
        _dispatchClaimedAt: opts.nowMs,
      },
    }
  }
  if (existingChannel === 'chat' || (existingChannel === 'steer' && otherAlive)) {
    return conflict()
  }
  const hadPriorSteerAttempt = Boolean(
    existing?._steerPendingKey || existing?._steerHasPriorAttempt || item._steerHasPriorAttempt,
  )
  const effectiveSteerKey = existing?._steerPendingKey || item._steerPendingKey
  return {
    result: {
      status: /** @type {'acquired'} */ ('acquired'),
      ...(effectiveSteerKey ? { steerPendingKey: effectiveSteerKey } : {}),
      ...(hadPriorSteerAttempt ? { hadPriorSteerAttempt: true } : {}),
    },
    nextRecord: {
      sessId,
      msgId: item.msgId,
      payload: existing?.payload ?? item.payload,
      enqueuedAt: existing?.enqueuedAt ?? item.enqueuedAt,
      ...(effectiveSteerKey ? { _steerPendingKey: effectiveSteerKey } : {}),
      ...(hadPriorSteerAttempt ? { _steerHasPriorAttempt: true } : {}),
      _dispatchChannel: 'steer',
      _dispatchOwnerId: opts.ownerId,
      _dispatchClaimToken: opts.claimToken,
      _dispatchClaimedAt: opts.nowMs,
    },
  }
}

function sessionTitleFromText(raw) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return '新对话'
  return cleaned.length > 32 ? `${cleaned.slice(0, 32)}…` : cleaned
}

function reconstructDispatchUserMessage(item) {
  const payload = item.payload
  const displayText = payload?.content?.displayText ?? payload?.content?.text ?? ''
  const attempt = parseDispatchAttempt(payload?.idempotencyKey)
  const media = payload?.content?.media
  return {
    id: item.msgId,
    role: 'user',
    text: displayText,
    ts: payload?.ts ?? item.enqueuedAt,
    status: 'queued',
    ...(displayText !== payload?.content?.text ? { _modelText: payload?.content?.text } : {}),
    ...(Array.isArray(media) ? { _media: media.filter((m) => m?.hidden !== true) } : {}),
    ...(payload?.content?.replyTo ? { _replyTo: payload.content.replyTo } : {}),
    ...(typeof item._steerPendingKey === 'string' && item._steerPendingKey
      ? { _steerPendingKey: item._steerPendingKey }
      : {}),
    _routing: {
      model: payload?.model,
      teamMode: payload?.teamMode === true,
      ...(typeof payload?.swarmMode === 'boolean' ? { swarmMode: payload.swarmMode } : {}),
      effortLevel: payload?.effortLevel ?? null,
    },
    _sendAttempt: attempt,
  }
}

function reconstructDispatchOnlySession(sessId, items) {
  items.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  const first = items[0]
  const messages = items.map(reconstructDispatchUserMessage)
  const firstText = first.payload?.content?.displayText ?? first.payload?.content?.text ?? ''
  const routing = messages.at(-1)?._routing
  const hasSteer = items.some(
    (entry) => typeof entry._steerPendingKey === 'string' && entry._steerPendingKey.length > 0,
  )
  return {
    id: sessId,
    agentId: first.payload?.agentId ?? 'main',
    title: sessionTitleFromText(firstText),
    messages,
    createdAt: first.enqueuedAt,
    lastAt: items.at(-1).enqueuedAt,
    ...(hasSteer ? { _dispatchPaused: true } : {}),
    ...(routing ? { _lastRouting: routing } : {}),
    ...(routing?.model ? { _selectedModelId: routing.model } : {}),
    _pendingDispatches: items,
  }
}

function reconstructControlOnlySession(sessId, controls) {
  controls.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  const first = controls[0]
  return {
    id: sessId,
    agentId: first.agentId || 'main',
    title: '恢复中的会话',
    messages: [],
    createdAt: first.enqueuedAt,
    lastAt: controls.at(-1).enqueuedAt,
    ...(first.controlKind === 'stop' && first.clientMessageId
      ? { _sendingInFlight: true, _activeClientMessageId: first.clientMessageId }
      : {}),
    _pendingControls: controls,
  }
}

function sessionTimestamp(session) {
  const ts = session?.lastAt ?? session?.updatedAt ?? session?.createdAt ?? 0
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : 0
}

function trimSessionMessages(session, maxMessagesPerSession) {
  if (!Array.isArray(session.messages) || session.messages.length <= maxMessagesPerSession) {
    return session
  }
  return {
    ...session,
    messages: session.messages.slice(-maxMessagesPerSession),
  }
}

function utf8ByteLength(str) {
  return Buffer.byteLength(str, 'utf8')
}

export function createMobileSessionStorageAdapter({
  profileId = 'prod',
  userId = 'anonymous',
  bridge = createMemoryPreferencesBridge(),
  ownerId: explicitOwnerId,
  leaseTtlMs = DEFAULT_MOBILE_DISPATCH_LEASE_TTL_MS,
  maxSessions = DEFAULT_MOBILE_MAX_SESSIONS,
  maxMessagesPerSession = DEFAULT_MOBILE_MAX_MESSAGES_PER_SESSION,
  maxPayloadBytes = DEFAULT_MOBILE_MAX_PAYLOAD_BYTES,
  maxSettledRecords = DEFAULT_MOBILE_MAX_SETTLED_RECORDS,
  now = () => Date.now(),
  onRemoteNewerSession: initialOnRemoteNewer,
} = {}) {
  if (
    !bridge ||
    typeof bridge.get !== 'function' ||
    typeof bridge.set !== 'function' ||
    typeof bridge.remove !== 'function'
  ) {
    throw new TypeError('session storage bridge with get/set/remove is required')
  }
  const sessionKey = buildMobileSessionStoreKey(profileId, userId)
  const dispatchKey = buildMobileDispatchStoreKey(profileId, userId)
  const effectiveLeaseTtlMs = Math.max(50, leaseTtlMs)
  const ownerId =
    explicitOwnerId ??
    `mob_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`
  let onRemoteNewerSession = initialOnRemoteNewer
  let dead = false
  /** @type {Promise<unknown>} */
  let txTail = Promise.resolve()

  /** @type {{ loaded: boolean, sessions: Map<string, any>, pending: Map<string, any>, settled: Map<string, any> }} */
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

  async function readBridgeJson(key) {
    const rawResult = await bridge.get({ key })
    const raw = typeof rawResult === 'string' ? rawResult : rawResult?.value ?? null
    if (typeof raw !== 'string' || raw.length === 0) return null
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }

  function protectedSessionIds() {
    const ids = new Set()
    for (const entry of state.pending.values()) {
      if (entry && typeof entry.sessId === 'string' && entry.sessId) {
        ids.add(entry.sessId)
      }
    }
    return ids
  }

  function enforceBounds() {
    const protectedIds = protectedSessionIds()
    if (state.sessions.size > maxSessions) {
      const evictable = [...state.sessions.values()]
        .filter((s) => !protectedIds.has(s.id))
        .sort((a, b) => sessionTimestamp(a) - sessionTimestamp(b))
      while (state.sessions.size > maxSessions && evictable.length > 0) {
        const victim = evictable.shift()
        state.sessions.delete(victim.id)
      }
    }
    if (state.settled.size > maxSettledRecords) {
      const sortedSettled = [...state.settled.entries()].sort(
        (a, b) => (a[1]?.settledAt ?? 0) - (b[1]?.settledAt ?? 0),
      )
      while (state.settled.size > maxSettledRecords && sortedSettled.length > 0) {
        const [k] = sortedSettled.shift()
        state.settled.delete(k)
      }
    }
  }

  function serializeSessionsBounded() {
    enforceBounds()
    const serialize = () =>
      JSON.stringify({
        schemaVersion: MOBILE_SESSION_SCHEMA_VERSION,
        sessions: [...state.sessions.values()],
      })
    let json = serialize()
    if (utf8ByteLength(json) <= maxPayloadBytes) return json

    const protectedIds = protectedSessionIds()
    const evictable = [...state.sessions.values()]
      .filter((s) => !protectedIds.has(s.id))
      .sort((a, b) => sessionTimestamp(a) - sessionTimestamp(b))
    while (utf8ByteLength(json) > maxPayloadBytes && evictable.length > 0) {
      const victim = evictable.shift()
      state.sessions.delete(victim.id)
      json = serialize()
    }
    if (utf8ByteLength(json) > maxPayloadBytes) {
      throw new RangeError(
        `mobile session payload (${utf8ByteLength(json)} bytes) exceeds maxPayloadBytes (${maxPayloadBytes})`,
      )
    }
    return json
  }

  function serializeDispatches() {
    return JSON.stringify({
      schemaVersion: MOBILE_SESSION_SCHEMA_VERSION,
      pending: [...state.pending.entries()],
      settled: [...state.settled.entries()],
    })
  }

  async function commitSessions() {
    const payload = serializeSessionsBounded()
    await bridge.set({ key: sessionKey, value: payload })
  }

  async function commitDispatches() {
    enforceBounds()
    await bridge.set({ key: dispatchKey, value: serializeDispatches() })
  }

  async function ensureHydrated() {
    if (state.loaded) return
    const [rawSessions, rawDispatches] = await Promise.all([
      readBridgeJson(sessionKey),
      readBridgeJson(dispatchKey),
    ])
    let migratedInlineJournal = false
    let migratedSessions = false

    if (rawDispatches && typeof rawDispatches === 'object') {
      const pendingEntries = Array.isArray(rawDispatches.pending) ? rawDispatches.pending : []
      for (const pair of pendingEntries) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]) {
          state.pending.set(pair[0], pair[1])
        }
      }
      const settledEntries = Array.isArray(rawDispatches.settled) ? rawDispatches.settled : []
      for (const pair of settledEntries) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]) {
          state.settled.set(pair[0], pair[1])
        }
      }
    }

    const sessionList = Array.isArray(rawSessions)
      ? rawSessions
      : Array.isArray(rawSessions?.sessions)
        ? rawSessions.sessions
        : []
    const isLegacySessionEnvelope =
      rawSessions !== null &&
      (Array.isArray(rawSessions) || rawSessions.schemaVersion !== MOBILE_SESSION_SCHEMA_VERSION)
    if (isLegacySessionEnvelope && sessionList.length > 0) {
      migratedSessions = true
    }

    for (const rec of sessionList) {
      if (!rec || typeof rec.id !== 'string' || !rec.id) continue
      if (Array.isArray(rec._pendingDispatches) && rec._pendingDispatches.length > 0) {
        for (const item of rec._pendingDispatches) {
          if (!item?.msgId) continue
          const dKey = pendingDispatchKey(rec.id, item.msgId)
          if (!state.pending.has(dKey)) {
            state.pending.set(dKey, clone({ sessId: rec.id, ...item }))
            migratedInlineJournal = true
          }
        }
        migratedSessions = true
      }
      if (Array.isArray(rec._pendingControls) && rec._pendingControls.length > 0) {
        for (const ctrl of rec._pendingControls) {
          if (!ctrl?.controlId) continue
          const cKey = pendingControlKey(rec.id, ctrl.controlId)
          if (!state.pending.has(cKey)) {
            state.pending.set(cKey, clone({ ...ctrl, kind: 'control', sessId: rec.id }))
            migratedInlineJournal = true
          }
        }
        migratedSessions = true
      }
      const cleaned = trimSessionMessages(
        stripSessionJournalFields(clone(rec)),
        maxMessagesPerSession,
      )
      state.sessions.set(cleaned.id, cleaned)
    }

    state.loaded = true
    if (migratedInlineJournal) await commitDispatches()
    if (migratedSessions) await commitSessions()
  }

  function sweepExpiredSettled(nowMs = now()) {
    const cutoff = nowMs - SETTLED_RETENTION_MS
    let removed = false
    for (const [key, item] of [...state.settled]) {
      if (typeof item?.settledAt === 'number' && item.settledAt > 0 && item.settledAt < cutoff) {
        state.settled.delete(key)
        removed = true
      }
    }
    return removed
  }

  function collectControls() {
    const out = []
    for (const value of state.pending.values()) {
      if (
        value?.kind === 'control' &&
        typeof value.sessId === 'string' &&
        value.sessId.length > 0 &&
        typeof value.controlId === 'string' &&
        value.controlId.length > 0 &&
        !state.settled.has(pendingControlKey(value.sessId, value.controlId))
      ) {
        out.push(clone(value))
      }
    }
    return out.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  }

  function collectDispatches() {
    const unresolved = new Map()
    for (const value of state.pending.values()) {
      if (!value || value.kind === 'control' || value.kind === 'tab_lease') continue
      if (
        typeof value.sessId !== 'string' ||
        !value.sessId ||
        typeof value.msgId !== 'string' ||
        !value.msgId
      ) {
        continue
      }
      const key = pendingDispatchKey(value.sessId, value.msgId)
      if (!isDispatchItemAlreadySettled(state.settled.get(key), value) && !unresolved.has(key)) {
        unresolved.set(key, clone(value))
      }
    }
    return [...unresolved.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  }

  function applySessionPutInTx(s) {
    const existing = state.sessions.get(s.id)
    const decision = decideSessionPut(existing, s)
    if (!decision.written) {
      const newer = clone(decision.newerRemote)
      onRemoteNewerSession?.(newer)
      return { written: false, writeEpoch: decision.writeEpoch, newerRemote: newer }
    }
    const cleaned = trimSessionMessages(stripSessionJournalFields(clone(s)), maxMessagesPerSession)
    state.sessions.set(s.id, cleaned)
    return { written: true, writeEpoch: decision.writeEpoch }
  }

  const adapter = {
    userId,
    ownerId,
    profileId,

    setOnRemoteNewerSession(cb) {
      onRemoteNewerSession = cb
    },

    putSessionWithResult(s) {
      return withTx(async () => {
        if (dead || !s?.id) return { written: false, writeEpoch: s?._writeEpoch ?? 0 }
        await ensureHydrated()
        const prev = state.sessions.get(s.id)
        const result = applySessionPutInTx(s)
        if (result.written) {
          try {
            await commitSessions()
          } catch (err) {
            if (prev) state.sessions.set(s.id, prev)
            else state.sessions.delete(s.id)
            throw err
          }
        }
        return result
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
        const prev = state.sessions.get(s.id)
        const result = applySessionPutInTx(s)
        if (result.written) {
          try {
            await commitSessions()
          } catch (err) {
            if (prev) state.sessions.set(s.id, prev)
            else state.sessions.delete(s.id)
            throw err
          }
        }
      })
    },

    putPendingDispatch(sessId, item) {
      return withTx(async () => {
        if (dead) throw new Error('session store is closed')
        if (!sessId || !item?.msgId) throw new Error('pending dispatch identity is required')
        await ensureHydrated()
        state.pending.set(pendingDispatchKey(sessId, item.msgId), clone({ sessId, ...item }))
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
        sweepExpiredSettled(nowMs)
        const key = pendingDispatchKey(sessId, item.msgId)
        const existing = state.pending.get(key)
        const otherOwnerId = existing?._dispatchOwnerId
        const otherLease =
          otherOwnerId && otherOwnerId !== ownerId
            ? state.pending.get(tabLeaseKey(otherOwnerId))
            : undefined
        const step = decideDispatchChannelClaim(
          sessId,
          item,
          { ...opts, ownerId, nowMs, leaseTtlMs: effectiveLeaseTtlMs },
          state.settled.get(key),
          existing,
          otherLease,
        )
        if (step.nextRecord) {
          state.pending.set(tabLeaseKey(ownerId), {
            kind: 'tab_lease',
            ownerId,
            heartbeatAt: nowMs,
          })
          state.pending.set(key, clone(step.nextRecord))
          await commitDispatches()
        }
        return step.result
      })
    },

    deletePendingDispatch(sessId, msgId, opts) {
      return withTx(async () => {
        if (dead || !sessId || !msgId) return
        await ensureHydrated()
        const key = pendingDispatchKey(sessId, msgId)
        const decision = decideDispatchSettlement(
          key,
          now(),
          state.settled.get(key),
          state.pending.get(key),
          opts,
        )
        state.settled.set(key, decision.nextSettled)
        if (decision.shouldDeletePending) state.pending.delete(key)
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
        state.pending.set(pendingControlKey(item.sessId, item.controlId), clone(item))
        await commitDispatches()
      })
    },

    deletePendingControl(sessId, controlId) {
      return withTx(async () => {
        if (dead || !sessId || !controlId) return
        await ensureHydrated()
        const key = pendingControlKey(sessId, controlId)
        const decision = decideDispatchSettlement(
          key,
          now(),
          state.settled.get(key),
          state.pending.get(key),
          { terminal: true },
        )
        state.settled.set(key, decision.nextSettled)
        if (decision.shouldDeletePending) state.pending.delete(key)
        await commitDispatches()
      })
    },

    getPendingControls() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        if (sweepExpiredSettled()) await commitDispatches()
        return collectControls()
      })
    },

    getPendingDispatches() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        if (sweepExpiredSettled()) await commitDispatches()
        return collectDispatches()
      })
    },

    getAllForHydration() {
      return withTx(async () => {
        if (dead) return []
        await ensureHydrated()
        if (sweepExpiredSettled()) await commitDispatches()
        const sessions = [...state.sessions.values()].map(clone)
        const pending = collectDispatches()
        const controls = collectControls()

        const bySession = new Map()
        for (const item of pending) {
          const list = bySession.get(item.sessId) ?? []
          const { sessId: _sid, ...rest } = item
          void _sid
          list.push(rest)
          bySession.set(item.sessId, list)
        }
        const controlsBySession = new Map()
        for (const ctrl of controls) {
          const list = controlsBySession.get(ctrl.sessId) ?? []
          list.push(ctrl)
          controlsBySession.set(ctrl.sessId, list)
        }

        const hydrated = sessions.map((session) => {
          const items = bySession.get(session.id)
          const ctrls = controlsBySession.get(session.id)
          bySession.delete(session.id)
          controlsBySession.delete(session.id)
          const prefix = `${session.id}\0`
          const unresolvedIds = new Set((items ?? []).map((i) => i.msgId))
          const settledIds = []
          for (const [k, rec] of state.settled) {
            if (!k.startsWith(prefix) || k.length <= prefix.length) continue
            const msgId = k.slice(prefix.length)
            if (rec?.terminal === true || !unresolvedIds.has(msgId)) settledIds.push(msgId)
          }
          if (items?.length) items.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
          if (ctrls?.length) ctrls.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
          return {
            ...stripSessionJournalFields(session),
            ...(items?.length ? { _pendingDispatches: items } : {}),
            ...(ctrls?.length ? { _pendingControls: ctrls } : {}),
            ...(settledIds.length ? { _settledDispatchMsgIds: settledIds } : {}),
          }
        })

        for (const [sessId, items] of bySession) {
          hydrated.push(reconstructDispatchOnlySession(sessId, items))
        }
        for (const [sessId, ctrls] of controlsBySession) {
          hydrated.push(reconstructControlOnlySession(sessId, ctrls))
        }
        return hydrated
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
        const nowMs = now()
        for (const item of collectDispatches()) {
          if (item.sessId !== id) continue
          const key = pendingDispatchKey(id, item.msgId)
          const decision = decideDispatchSettlement(
            key,
            nowMs,
            state.settled.get(key),
            state.pending.get(key),
            { terminal: true },
          )
          state.settled.set(key, decision.nextSettled)
          state.pending.delete(key)
        }
        for (const ctrl of collectControls()) {
          if (ctrl.sessId !== id) continue
          const key = pendingControlKey(id, ctrl.controlId)
          const decision = decideDispatchSettlement(
            key,
            nowMs,
            state.settled.get(key),
            state.pending.get(key),
            { terminal: true },
          )
          state.settled.set(key, decision.nextSettled)
          state.pending.delete(key)
        }
        state.sessions.delete(id)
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
        await Promise.all([
          bridge.remove({ key: sessionKey }),
          bridge.remove({ key: dispatchKey }),
        ])
      })
    },

    close() {
      dead = true
      void withTx(async () => {
        if (!state.loaded) return
        state.pending.set(tabLeaseKey(ownerId), {
          kind: 'tab_lease',
          ownerId,
          heartbeatAt: 0,
          closed: true,
        })
        await commitDispatches().catch(() => {})
      })
    },
  }

  return adapter
}
