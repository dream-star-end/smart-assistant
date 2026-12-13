import {
  type AssistantArtifactPreviewResponse,
  type AssistantConfirmationResolveRequest,
  type AssistantConfirmationResolveResponse,
  type AssistantInflightResponse,
  type AssistantMarkReadRequest,
  type AssistantMarkReadResponse,
  type AssistantPreferencesPatch,
  type AssistantPreferencesResponse,
  type AssistantPrimarySessionResponse,
  type AssistantWorkerRetryRequest,
  type AssistantWorkerRetryResponse,
  isAssistantPrimarySessionId,
} from '@openclaude/protocol/browser'
import { fetchAuthenticatedJson } from './api'
import type { AuthSession, Session, SessionMeta } from './types'

export const ASSISTANT_MODE_STORAGE_KEY = 'oc_v5_assistant_mode'
export const ASSISTANT_RETURN_TARGET_DRAFT = '__draft__' as const
export const ASSISTANT_RETURN_TARGET_STORAGE_PREFIX = 'oc_v5_assistant_return_target:'

export function readAssistantMode(): boolean {
  try {
    return localStorage.getItem(ASSISTANT_MODE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeAssistantMode(enabled: boolean) {
  try {
    localStorage.setItem(ASSISTANT_MODE_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // The current tab still works when browser storage is unavailable.
  }
}

export function subscribeAssistantMode(update: (enabled: boolean) => void) {
  const sync = (event: StorageEvent) => {
    if (event.key === ASSISTANT_MODE_STORAGE_KEY || event.key === null) update(event.newValue === '1')
  }
  window.addEventListener('storage', sync)
  return () => window.removeEventListener('storage', sync)
}

function returnTargetKey(userId?: string | null): string | null {
  const normalized = userId?.trim()
  return normalized ? `${ASSISTANT_RETURN_TARGET_STORAGE_PREFIX}${normalized}` : null
}

export function readAssistantReturnTarget(userId?: string | null): string | null {
  const key = returnTargetKey(userId)
  if (!key) return null
  try {
    const raw = sessionStorage.getItem(key)?.trim()
    if (!raw || isAssistantPrimarySessionId(raw)) return null
    return raw
  } catch {
    return null
  }
}

export function writeAssistantReturnTarget(target: string | null, userId?: string | null) {
  const key = returnTargetKey(userId)
  if (!key) return
  try {
    const normalized = target?.trim()
    if (!normalized) {
      sessionStorage.removeItem(key)
      return
    }
    if (isAssistantPrimarySessionId(normalized)) return
    sessionStorage.setItem(key, normalized)
  } catch {
    // Storage unavailability must not break in-memory switching.
  }
}

export function clearAssistantReturnTarget(userId?: string | null) {
  const key = returnTargetKey(userId)
  if (!key) return
  try {
    sessionStorage.removeItem(key)
  } catch {
    // Ignore storage cleanup failures.
  }
}

export function fetchAssistantPrimarySession(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantPrimarySessionResponse>(
    auth,
    '/api/assistant/primary-session',
    { signal: AbortSignal.timeout?.(12_000) },
  )
}

export function ensureAssistantPrimarySession(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantPrimarySessionResponse>(
    auth,
    '/api/assistant/primary-session',
    { method: 'POST', body: JSON.stringify({}), signal: AbortSignal.timeout?.(12_000) },
  )
}

export function fetchAssistantInflight(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantInflightResponse>(auth, '/api/assistant/inflight', { signal: AbortSignal.timeout?.(12_000) })
}

export function markAssistantInboxRead(auth: AuthSession, req: AssistantMarkReadRequest) {
  return fetchAuthenticatedJson<AssistantMarkReadResponse>(
    auth,
    '/api/assistant/inbox/mark-read',
    { method: 'POST', body: JSON.stringify(req), signal: AbortSignal.timeout?.(12_000) },
  )
}

export function cancelAssistantWorker(auth: AuthSession, jobId: string, parentSessionId?: string) {
  return fetchAuthenticatedJson<{ ok: true; jobId: string }>(
    auth, `/api/assistant/workers/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST', body: JSON.stringify({ parentSessionId }), signal: AbortSignal.timeout?.(12_000) },
  )
}

export function resolveAssistantConfirmation(
  auth: AuthSession,
  confirmationId: string,
  action: AssistantConfirmationResolveRequest['action'],
) {
  return fetchAuthenticatedJson<AssistantConfirmationResolveResponse>(
    auth,
    `/api/assistant/confirmations/${encodeURIComponent(confirmationId)}/resolve`,
    { method: 'POST', body: JSON.stringify({ action }), signal: AbortSignal.timeout?.(12_000) },
  )
}

export function retryAssistantWorker(
  auth: AuthSession,
  jobId: string,
  options?: AssistantWorkerRetryRequest,
) {
  return fetchAuthenticatedJson<AssistantWorkerRetryResponse>(
    auth,
    `/api/assistant/workers/${encodeURIComponent(jobId)}/retry`,
    { method: 'POST', body: JSON.stringify(options ?? {}), signal: AbortSignal.timeout?.(12_000) },
  )
}

export function fetchAssistantArtifactPreview(auth: AuthSession, path: string) {
  return fetchAuthenticatedJson<AssistantArtifactPreviewResponse>(
    auth,
    `/api/assistant/artifacts/preview?path=${encodeURIComponent(path)}`,
    { signal: AbortSignal.timeout?.(12_000) },
  )
}

export function fetchAssistantPreferences(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantPreferencesResponse>(auth, '/api/assistant/preferences', {
    signal: AbortSignal.timeout?.(12_000),
  })
}

export function updateAssistantPreferences(auth: AuthSession, patch: AssistantPreferencesPatch) {
  return fetchAuthenticatedJson<AssistantPreferencesResponse>(auth, '/api/assistant/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout?.(12_000),
  })
}

export function setAssistantOrchestratorMode(auth: AuthSession, sessionId: string, enabled: boolean) {
  return fetchAuthenticatedJson<{
    ok: true
    sessionId: string
    enabled: boolean
    mode: 'assistant_orchestrator' | 'normal'
  }>(auth, `/api/assistant/sessions/${encodeURIComponent(sessionId)}/orchestrator-mode`, {
    method: 'POST', body: JSON.stringify({ enabled }), signal: AbortSignal.timeout?.(12_000),
  })
}

/**
 * Merge server sessions returned after a system action while keeping hidden
 * assistant primary sessions (`web-assistant-*`) out of the regular sidebar.
 */
export function mergeSyncedSidebarSessions(
  cur: readonly Session[],
  incoming: readonly SessionMeta[],
  ownerUserId: string,
): Session[] {
  const visibleIncoming = incoming.filter((m) => !isAssistantPrimarySessionId(m.id))
  const byId = new Map(visibleIncoming.map((m) => [m.id, m]))
  const seen = new Set<string>()
  const next: Session[] = []

  for (const s of cur) {
    if (isAssistantPrimarySessionId(s.id)) continue
    const m = byId.get(s.id)
    if (!m) {
      next.push(s)
      continue
    }
    seen.add(s.id)
    next.push({
      ...s,
      title: m.title || s.title,
      pinned: m.pinned === true,
      archived: m.archived === true,
      projectId: m.projectId ?? null,
      updatedAt: new Date(m.updatedAt ?? m.lastAt ?? Date.now()).toISOString(),
      ...(m.modelId ? { modelId: m.modelId } : {}),
      ...(m.agentId ? { agentId: m.agentId } : {}),
      ...(m.lastMessagePreview ? { lastMessagePreview: m.lastMessagePreview } : {}),
    })
  }

  for (const m of visibleIncoming) {
    if (seen.has(m.id) || isAssistantPrimarySessionId(m.id)) continue
    next.push({
      id: m.id,
      title: m.title || '新对话',
      ownerUserId,
      createdAt: m.createdAt,
      updatedAt: new Date(m.updatedAt ?? m.lastAt ?? Date.now()).toISOString(),
      messageCount: m.messageCount ?? 0,
      pinned: m.pinned === true,
      projectId: m.projectId ?? null,
      runState: m.runState === 'running' ? 'running' : 'idle',
      lastOutcome: m.lastOutcome ?? null,
      lastErrorCode: m.lastErrorCode ?? null,
      archived: m.archived === true,
      unread: m.unread === true,
      lastAt: m.lastAt,
      ...(m.modelId ? { modelId: m.modelId } : {}),
      ...(m.agentId ? { agentId: m.agentId } : {}),
      ...(m.lastMessagePreview ? { lastMessagePreview: m.lastMessagePreview } : {}),
    })
  }

  return next.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
}
