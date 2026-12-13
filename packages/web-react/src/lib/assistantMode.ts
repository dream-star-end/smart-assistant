import type { AssistantInflightResponse } from '@openclaude/protocol'
import { fetchAuthenticatedJson } from './api'
import type { AuthSession } from './types'

export const ASSISTANT_MODE_STORAGE_KEY = 'oc_v5_assistant_mode'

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

export function fetchAssistantInflight(auth: AuthSession) {
  return fetchAuthenticatedJson<AssistantInflightResponse>(auth, '/api/assistant/inflight', { signal: AbortSignal.timeout?.(12_000) })
}

export function cancelAssistantWorker(auth: AuthSession, jobId: string, parentSessionId?: string) {
  return fetchAuthenticatedJson<{ ok: true; jobId: string }>(
    auth, `/api/assistant/workers/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST', body: JSON.stringify({ parentSessionId }), signal: AbortSignal.timeout?.(12_000) },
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
