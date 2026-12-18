import {
  type AssistantArtifactKind,
  type AssistantArtifactListResponse,
  type AssistantArtifactPreviewResponse,
  type AssistantConfirmationResolveRequest,
  type AssistantConfirmationResolveResponse,
  type AssistantInflightResponse,
  type AssistantLearningResetResponse,
  type AssistantMarkReadRequest,
  type AssistantMarkReadResponse,
  type AssistantMetricsResponse,
  type AssistantPreferences,
  type AssistantPreferencesPatch,
  type AssistantPreferencesResponse,
  type AssistantPrimarySessionResponse,
  type AssistantScheduleListResponse,
  type AssistantScheduleMutateResponse,
  type AssistantSchedulePatchRequest,
  type AssistantWorkerRetryRequest,
  type AssistantWorkerRetryResponse,
  type AssistantWorkerSteerRequest,
  type AssistantWorkerSteerResponse,
  isAssistantPrimarySessionId,
} from '@openclaude/protocol/browser'
import { ApiError, fetchAuthenticatedJson } from './api'
import { cacheAssistantPreferencesForEpoch } from './assistantDesktopNotify'
import type { AuthSession, Session, SessionMeta } from './types'

export type AssistantPendingDecisionSource =
  | 'turn_permission'
  | 'connector_write'
  | 'taskboard'
  | 'browser_handoff'

export type AssistantPendingDecisionAction = 'approve' | 'deny'

export interface AssistantPendingDecisionItem {
  readonly id: string
  readonly source: AssistantPendingDecisionSource
  readonly sourceId: string
  readonly userId?: string
  readonly sessionId: string | null
  readonly title: string
  readonly summary: string
  readonly riskLevel: 'low' | 'medium' | 'high' | 'critical'
  readonly status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled'
  readonly metadata: Record<string, unknown>
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly allowedActions: readonly AssistantPendingDecisionAction[]
}

export interface AssistantPendingDecisionResolveResponse {
  readonly id: string
  readonly source: AssistantPendingDecisionSource
  readonly sourceId: string
  readonly decision: AssistantPendingDecisionAction
  readonly status: 'approved' | 'denied'
  readonly idempotentReplay?: boolean
  readonly resolvedAt?: string
  readonly message?: string
}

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

export function steerAssistantWorker(
  auth: AuthSession,
  jobId: string,
  message: string,
  parentSessionId?: string,
) {
  const body: AssistantWorkerSteerRequest = parentSessionId
    ? { message, parentSessionId }
    : { message }
  return fetchAuthenticatedJson<AssistantWorkerSteerResponse>(
    auth,
    `/api/assistant/workers/${encodeURIComponent(jobId)}/steer`,
    { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout?.(12_000) },
  )
}

/**
 * Lightweight Assistant Mode pending-decisions loader (never statically imports `wave4Api.ts`,
 * keeping first-screen bundle under budget). Only 404 means this endpoint is absent.
 */
export async function fetchAssistantPendingDecisions(
  auth: AuthSession,
): Promise<AssistantPendingDecisionItem[]> {
  try {
    const data = await fetchAuthenticatedJson<{ items?: AssistantPendingDecisionItem[] }>(
      auth,
      '/api/me/pending-decisions?status=pending',
      { signal: AbortSignal.timeout?.(12_000) },
    )
    return Array.isArray(data?.items)
      ? data.items.filter((item) => !item.status || item.status === 'pending')
      : []
  } catch (err: unknown) {
    if (err instanceof ApiError && err.status === 404) {
      return []
    }
    throw err
  }
}

export function resolveAssistantPendingDecision(
  auth: AuthSession,
  id: string,
  decision: AssistantPendingDecisionAction,
) {
  return fetchAuthenticatedJson<AssistantPendingDecisionResolveResponse>(
    auth,
    `/api/me/pending-decisions/${encodeURIComponent(id)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        idempotencyKey: `web-assistant-${id}-${decision}`,
        originChannel: 'web',
      }),
      signal: AbortSignal.timeout?.(12_000),
    },
  )
}

export function fetchAssistantArtifacts(
  auth: AuthSession,
  opts?: { kind?: AssistantArtifactKind | 'doc'; limit?: number; cursor?: string },
) {
  const params = new URLSearchParams()
  if (opts?.kind) params.set('kind', opts.kind)
  if (opts?.cursor) params.set('cursor', opts.cursor)
  if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0) {
    params.set('limit', String(Math.floor(opts.limit)))
  }
  const qs = params.toString()
  const path = qs ? `/api/assistant/artifacts?${qs}` : '/api/assistant/artifacts'
  return fetchAuthenticatedJson<AssistantArtifactListResponse>(auth, path, {
    signal: AbortSignal.timeout?.(12_000),
  })
}

export function fetchAssistantArtifactPreview(auth: AuthSession, path: string) {
  return fetchAuthenticatedJson<AssistantArtifactPreviewResponse>(
    auth,
    `/api/assistant/artifacts/preview?path=${encodeURIComponent(path)}`,
    { signal: AbortSignal.timeout?.(12_000) },
  )
}

export function fetchAssistantMetrics(auth: AuthSession, windowHours = 168) {
  const hours = Number.isFinite(windowHours) && windowHours > 0 ? Math.floor(windowHours) : 168
  return fetchAuthenticatedJson<AssistantMetricsResponse>(
    auth,
    `/api/assistant/metrics?windowHours=${encodeURIComponent(String(hours))}`,
    { signal: AbortSignal.timeout?.(12_000) },
  )
}

export function resetAssistantLearning(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantLearningResetResponse>(
    auth,
    '/api/assistant/preferences/reset-learning',
    {
      method: 'POST',
      body: JSON.stringify({}),
      signal: AbortSignal.timeout?.(12_000),
    },
  )
}

export const DEFAULT_ASSISTANT_PREFERENCES: AssistantPreferences = {
  defaultNotifyPolicy: 'immediate',
  quietHoursEnabled: false,
  quietHoursStart: '23:00',
  quietHoursEnd: '08:00',
  timezoneOffsetMinutes: 0,
  budgetNoticeEnabled: false,
  chatAppsSyncEnabled: false,
  adaptiveRoutingEnabled: true,
  desktopNotificationsEnabled: false,
  updatedAt: 0,
}

export function normalizeAssistantPreferences(
  raw?: Partial<AssistantPreferences> | null,
): AssistantPreferences {
  return {
    ...DEFAULT_ASSISTANT_PREFERENCES,
    ...raw,
    chatAppsSyncEnabled: raw?.chatAppsSyncEnabled === true,
    adaptiveRoutingEnabled: raw?.adaptiveRoutingEnabled !== false,
    desktopNotificationsEnabled: raw?.desktopNotificationsEnabled === true,
  }
}

export async function fetchAssistantPreferences(
  auth: AuthSession,
): Promise<AssistantPreferencesResponse> {
  const reqEpoch = auth.snapshot().epoch
  const res = await fetchAuthenticatedJson<AssistantPreferencesResponse>(
    auth,
    '/api/assistant/preferences',
    { signal: AbortSignal.timeout?.(12_000) },
  )
  if (!res?.ok || !res.preferences) return res
  const preferences = normalizeAssistantPreferences(res.preferences)
  if (auth.snapshot().epoch === reqEpoch) {
    cacheAssistantPreferencesForEpoch(reqEpoch, preferences)
  }
  return { ...res, preferences }
}

export async function updateAssistantPreferences(
  auth: AuthSession,
  patch: AssistantPreferencesPatch,
): Promise<AssistantPreferencesResponse> {
  const reqEpoch = auth.snapshot().epoch
  const res = await fetchAuthenticatedJson<AssistantPreferencesResponse>(
    auth,
    '/api/assistant/preferences',
    {
      method: 'PUT',
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout?.(12_000),
    },
  )
  if (!res?.ok || !res.preferences) return res
  const preferences = normalizeAssistantPreferences(res.preferences)
  if (auth.snapshot().epoch === reqEpoch) {
    cacheAssistantPreferencesForEpoch(reqEpoch, preferences)
  }
  return { ...res, preferences }
}

export function fetchAssistantSchedules(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantScheduleListResponse>(auth, '/api/assistant/schedules', {
    signal: AbortSignal.timeout?.(12_000),
  })
}

export function patchAssistantSchedule(
  auth: AuthSession,
  id: string,
  patch: AssistantSchedulePatchRequest,
) {
  return fetchAuthenticatedJson<AssistantScheduleMutateResponse>(
    auth,
    `/api/assistant/schedules/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout?.(12_000),
    },
  )
}

export function deleteAssistantSchedule(auth: AuthSession, id: string) {
  return fetchAuthenticatedJson<AssistantScheduleMutateResponse>(
    auth,
    `/api/assistant/schedules/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      signal: AbortSignal.timeout?.(12_000),
    },
  )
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
