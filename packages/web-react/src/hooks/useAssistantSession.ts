import { isAssistantPrimarySessionId } from '@openclaude/protocol/browser'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ASSISTANT_RETURN_TARGET_DRAFT,
  clearAssistantReturnTarget,
  ensureAssistantPrimarySession,
  readAssistantReturnTarget,
  writeAssistantReturnTarget,
} from '../lib/assistantMode'
import type { AuthSession } from '../lib/types'

export type UseAssistantSessionOptions = {
  enabled: boolean
  /** 用户持久偏好是否处于助理模式（工单详情等临时覆盖层打开时仍为 true，防止误清理状态）。 */
  preferred?: boolean
  setEnabled: (enabled: boolean) => void
  auth: AuthSession | null
  userId?: string | null
  activeId?: string
  sessions?: readonly { id: string }[]
  serverListSettled?: boolean
  selectSession: (id: string) => void
  ensureSession?: (id: string, agentId: string, title?: string) => void
  newSession?: () => void
  ensureAllowed?: boolean
}

type ConfirmedPrimary = {
  owner: { auth: AuthSession; epoch?: number; userId: string | null }
  sessionId: string
  agentId: string
  title: string
}

export function useAssistantSession({
  enabled,
  preferred,
  setEnabled,
  auth,
  userId,
  activeId,
  sessions,
  serverListSettled,
  selectSession,
  ensureSession,
  newSession,
  ensureAllowed = true,
}: UseAssistantSessionOptions) {
  const activePreferred = preferred ?? enabled
  const epoch = auth?.snapshot().epoch
  const normalizedUserId = userId?.trim() || null
  const owner = useMemo(
    () => (activePreferred && auth && ensureAllowed ? { auth, epoch, userId: normalizedUserId } : null),
    [activePreferred, auth, epoch, normalizedUserId, ensureAllowed],
  )
  const retryRef = useRef<(() => void) | null>(null)
  const previousRef = useRef<{
    auth: AuthSession
    epoch?: number
    userId: string | null
    target: string
  } | null>(null)
  const [confirmed, setConfirmed] = useState<ConfirmedPrimary | null>(null)
  const [failed, setFailed] = useState(false)
  const serial = useRef(Promise.resolve())

  const latestRef = useRef({
    activeId,
    auth,
    epoch,
    userId: normalizedUserId,
    sessions,
    serverListSettled,
    selectSession,
    ensureSession,
    newSession,
    setEnabled,
  })
  latestRef.current = {
    activeId,
    auth,
    epoch,
    userId: normalizedUserId,
    sessions,
    serverListSettled,
    selectSession,
    ensureSession,
    newSession,
    setEnabled,
  }

  // Keep returnTarget per account; never clear while temporarily covered by a non-chat view (preferred=true).
  // Cross-tab exit / gate disable (P1-8): if assistant mode turns off while viewing hidden web-assistant-*,
  // restore the saved returnTarget or open a clean draft session so the user is never stranded.
  useEffect(() => {
    if (!activePreferred || !auth) {
      const cur = latestRef.current
      if (cur.activeId && isAssistantPrimarySessionId(cur.activeId)) {
        const prior = previousRef.current
        const samePrior =
          prior && prior.auth === cur.auth && prior.epoch === cur.epoch && prior.userId === cur.userId
            ? prior.target
            : null
        const savedTarget = samePrior ?? readAssistantReturnTarget(cur.userId)
        previousRef.current = null
        clearAssistantReturnTarget(cur.userId)
        if (
          savedTarget &&
          savedTarget !== ASSISTANT_RETURN_TARGET_DRAFT &&
          !isAssistantPrimarySessionId(savedTarget)
        ) {
          const hasList = cur.sessions !== undefined
          const exists =
            !hasList || cur.sessions!.some((s) => s.id === savedTarget) || cur.serverListSettled === false
          if (exists) {
            if (savedTarget !== cur.activeId) cur.selectSession(savedTarget)
            return
          }
        }
        if (cur.newSession) {
          cur.newSession()
        }
        return
      }
      previousRef.current = null
      return
    }
    const prev = previousRef.current
    if (prev && prev.auth === auth && prev.epoch === epoch && prev.userId === normalizedUserId) return
    const persisted = readAssistantReturnTarget(normalizedUserId)
    const fallbackTarget =
      persisted ??
      (activeId && !isAssistantPrimarySessionId(activeId) ? activeId : ASSISTANT_RETURN_TARGET_DRAFT)
    previousRef.current = { auth, epoch, userId: normalizedUserId, target: fallbackTarget }
    if (!persisted && fallbackTarget !== ASSISTANT_RETURN_TARGET_DRAFT) {
      writeAssistantReturnTarget(fallbackTarget, normalizedUserId)
    }
  }, [activePreferred, auth, epoch, normalizedUserId, activeId])

  useEffect(() => {
    setConfirmed(null)
    setFailed(false)
    if (!owner) return
    let live = true
    const sameAccount = () =>
      owner.auth.snapshot().epoch === owner.epoch && latestRef.current.userId === owner.userId
    const activate = async () => {
      if (!live || !sameAccount()) return
      const result = await ensureAssistantPrimarySession(owner.auth)
      if (!live || !sameAccount()) return
      if (
        !result.ok ||
        !isAssistantPrimarySessionId(result.sessionId) ||
        result.mode !== 'assistant_orchestrator'
      ) {
        throw new Error('Assistant primary session unavailable')
      }
      latestRef.current.ensureSession?.(result.sessionId, result.agentId, result.title)
      setConfirmed({
        owner,
        sessionId: result.sessionId,
        agentId: result.agentId,
        title: result.title,
      })
      if (latestRef.current.activeId !== result.sessionId) {
        latestRef.current.selectSession(result.sessionId)
      }
    }
    const schedule = () => {
      retryRef.current = null
      setFailed(false)
      serial.current = serial.current.then(activate).catch(() => {
        if (!live || !sameAccount()) return
        retryRef.current = schedule
        setFailed(true)
      })
    }
    schedule()
    return () => {
      live = false
      retryRef.current = null
    }
  }, [owner])

  // If chat surface re-appears while assistant primary session is already confirmed, keep it selected.
  useEffect(() => {
    if (!enabled || !owner || !confirmed || confirmed.owner !== owner) return
    latestRef.current.ensureSession?.(confirmed.sessionId, confirmed.agentId, confirmed.title)
    if (activeId !== confirmed.sessionId) {
      latestRef.current.selectSession(confirmed.sessionId)
    }
  }, [enabled, owner, confirmed, activeId])

  const primarySessionId = owner && confirmed?.owner === owner ? confirmed.sessionId : undefined
  const ready = enabled ? Boolean(primarySessionId && activeId === primarySessionId) : true

  const fence = useRef({ enabled, owner, confirmed, ready })
  fence.current = { enabled, owner, confirmed, ready }

  const canSend = useCallback(
    (id: string) => {
      const now = fence.current
      if (now.enabled !== enabled || now.owner !== owner || !now.ready) return false
      if (!enabled) return !isAssistantPrimarySessionId(id)
      return Boolean(
        now.confirmed &&
          now.confirmed.owner === owner &&
          id === now.confirmed.sessionId &&
          isAssistantPrimarySessionId(id) &&
          owner?.auth.snapshot().epoch === owner.epoch &&
          latestRef.current.userId === owner.userId,
      )
    },
    [owner, enabled],
  )

  const enter = useCallback(() => {
    const cur = latestRef.current
    if (cur.auth && (!cur.activeId || !isAssistantPrimarySessionId(cur.activeId))) {
      const target = cur.activeId ?? ASSISTANT_RETURN_TARGET_DRAFT
      previousRef.current = {
        auth: cur.auth,
        epoch: cur.epoch,
        userId: cur.userId,
        target,
      }
      writeAssistantReturnTarget(target, cur.userId)
    }
    cur.setEnabled(true)
  }, [])

  const exit = useCallback((drilldownId?: string) => {
    // Never kick the user out of assistant mode into the hidden assistant primary session.
    if (drilldownId && isAssistantPrimarySessionId(drilldownId)) {
      return
    }
    const cur = latestRef.current
    const prior = previousRef.current
    const samePrior =
      prior && prior.auth === cur.auth && prior.epoch === cur.epoch && prior.userId === cur.userId
        ? prior.target
        : null
    const savedTarget = samePrior ?? readAssistantReturnTarget(cur.userId)
    previousRef.current = null
    clearAssistantReturnTarget(cur.userId)
    cur.setEnabled(false)

    if (drilldownId) {
      if (drilldownId !== cur.activeId) cur.selectSession(drilldownId)
      return
    }

    if (
      savedTarget &&
      savedTarget !== ASSISTANT_RETURN_TARGET_DRAFT &&
      !isAssistantPrimarySessionId(savedTarget)
    ) {
      const hasList = cur.sessions !== undefined
      const exists = !hasList || cur.sessions!.some((s) => s.id === savedTarget) || cur.serverListSettled === false
      if (exists) {
        if (savedTarget !== cur.activeId) cur.selectSession(savedTarget)
        return
      }
    }

    if (cur.newSession) {
      cur.newSession()
    }
  }, [])

  const retry = useCallback(() => {
    retryRef.current?.()
  }, [])

  return {
    enabled,
    preferred: activePreferred,
    ready,
    failed,
    primarySessionId,
    canSend,
    retry,
    enter,
    exit,
  }
}

export type AssistantSession = ReturnType<typeof useAssistantSession>
