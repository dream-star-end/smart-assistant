import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { setAssistantOrchestratorMode } from '../lib/assistantMode'
import type { AuthSession } from '../lib/types'
import type { UseChatSocket } from './useChatSocket'

export function useAssistantSession({
  enabled, setEnabled, auth, activeId, draftSessionId, agentId, sockRef, selectSession, draftAllowed,
}: {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  auth: AuthSession | null
  activeId?: string
  draftSessionId: string
  agentId: string
  sockRef: RefObject<Pick<UseChatSocket, 'ensureServerSession'> | null>
  selectSession: (id: string) => void
  draftAllowed: boolean
}) {
  const epoch = auth?.snapshot().epoch
  const sessionId = activeId ?? (draftAllowed ? draftSessionId : undefined)
  const retry = useRef<(() => void) | null>(null)
  const owner = useMemo(() => enabled && auth && sessionId ? { auth, epoch, sessionId } : null,
    [enabled, auth, epoch, sessionId])
  const previous = useRef<{ auth: AuthSession; epoch?: number; id?: string } | null>(null)
  const [confirmed, setConfirmed] = useState<typeof owner>(null)
  const [failed, setFailed] = useState(false)
  const serial = useRef(Promise.resolve())
  const [closing, setClosing] = useState<Promise<void> | null>(null)

  useEffect(() => {
    if (!enabled || !auth) previous.current = null
    else if (previous.current?.auth !== auth || previous.current.epoch !== epoch) {
      previous.current = { auth, epoch, id: activeId }
    }
  }, [enabled, auth, epoch, activeId])

  // Keep the same identity through the first send: the socket promotes this exact draft ID.
  const draft = useRef({ activeId, agentId })
  draft.current = { activeId, agentId }
  useEffect(() => {
    setConfirmed(null)
    setFailed(false)
    if (!owner) return
    let live = true
    let started = false
    const sameAccount = () => owner.auth.snapshot().epoch === owner.epoch
    const activate = async () => {
      if (!live || !sameAccount()) return
      if (!draft.current.activeId) {
        const created = await sockRef.current?.ensureServerSession(owner.sessionId, draft.current.agentId, '新对话')
        if (!live || !sameAccount()) return
        if (!created) throw new Error('Session unavailable')
      }
      started = true
      const result = await setAssistantOrchestratorMode(owner.auth, owner.sessionId, true)
      if (!live || !sameAccount()) return
      if (!result.ok || result.sessionId !== owner.sessionId || !result.enabled || result.mode !== 'assistant_orchestrator') {
        throw new Error('Mode unavailable')
      }
      setConfirmed(owner)
    }
    // Never allow a late enable to undo a subsequent exit or session switch.
    const schedule = () => {
      retry.current = null
      setFailed(false)
      serial.current = serial.current.then(activate).catch(() => {
        if (!live || !sameAccount()) return
        retry.current = schedule
        setFailed(true)
      })
    }
    schedule()
    return () => {
      live = false
      retry.current = null
      if (!started || !sameAccount()) return
      const close = serial.current.then(async () => {
        if (sameAccount()) await setAssistantOrchestratorMode(owner.auth, owner.sessionId, false)
      }).catch(() => {})
      serial.current = close
      setClosing(close)
      void close.then(() => setClosing(pending => pending === close ? null : pending))
    }
  }, [owner, sockRef])

  const ready = enabled ? Boolean(owner && owner === confirmed) : !closing && !confirmed
  const fence = useRef({ enabled, owner, ready })
  fence.current = { enabled, owner, ready }
  const canSend = useCallback((id: string) => {
    const now = fence.current
    return now.enabled === enabled && now.owner === owner && now.ready &&
      (!enabled || (owner?.sessionId === id && owner.auth.snapshot().epoch === owner.epoch))
  }, [owner, enabled])

  return {
    enabled, ready, failed, canSend,
    retry: () => retry.current?.(),
    enter: () => setEnabled(true),
    exit: (target?: string) => {
      const prior = previous.current
      const id = target ?? (prior && prior.auth === auth && prior.epoch === epoch ? prior.id : undefined)
      setEnabled(false)
      if (id && id !== activeId) selectSession(id)
    },
  }
}

export type AssistantSession = ReturnType<typeof useAssistantSession>
