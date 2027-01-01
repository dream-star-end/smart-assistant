// OCV5-593: whether the studio is open to this account (GET /api/studio/providers answers 200 only
// for OC_STUDIO_ENABLED + allowlisted users) and the per-kind provider state. A cold failure means
// "not available"; a failed refresh keeps the current editor and its draft.

import { useEffect, useState } from 'react'

import {
  AuthEpochStaleError,
  assertAuthResponseCurrent,
  fetchAuthenticated,
} from '../lib/api'
import type { MediaKind, ProviderKindView, ProvidersView } from '../lib/studio/types'
import type { AuthSession } from '../lib/types'

export type StudioAvailability =
  | { state: 'checking' }
  | { state: 'unavailable' }
  | { state: 'available'; providers: ProvidersView }

// Match the server's negative Sound probe window. No timer: check age on entry only.
const REVALIDATE_AFTER_MS = 20_000

interface StudioProbe {
  epoch: number
  success?: { view: ProvidersView; writtenAt: number }
  pending?: Promise<ProvidersView | null>
}

let cache: StudioProbe | undefined

async function fetchStudioProviders(auth: AuthSession): Promise<ProvidersView> {
  const response = await fetchAuthenticated(auth, '/api/studio/providers')
  const value = (await response.json().catch(() => ({}))) as Record<string, unknown>
  assertAuthResponseCurrent(response)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  if (!Array.isArray(value?.kinds)) throw new Error('Invalid studio providers')
  return value as unknown as ProvidersView
}

export function probeStudio(auth: AuthSession, force = false): Promise<ProvidersView | null> {
  const { epoch } = auth.snapshot()
  if (cache?.epoch !== epoch) cache = { epoch }
  const entry = cache
  if (!force && entry.success) return Promise.resolve(entry.success.view)
  // Mounts, foreground transitions and manual rechecks share the same request.
  if (entry.pending) return entry.pending
  entry.pending = fetchStudioProviders(auth)
    .then(view => {
      if (auth.snapshot().epoch !== epoch) throw new AuthEpochStaleError()
      entry.success = { view, writtenAt: Date.now() }
      return view
    })
    .catch(err => {
      if (err instanceof AuthEpochStaleError) throw err
      return null
    })
    .finally(() => { entry.pending = undefined })
  return entry.pending
}

/** Test seam. */
export function __resetStudioProbeCache(): void {
  cache = undefined
}

export function useStudioAvailability(auth: AuthSession | null | undefined): StudioAvailability {
  const epoch = auth?.snapshot().epoch
  const cached = cache?.epoch === epoch ? cache?.success?.view : undefined
  const [result, setResult] = useState<{ epoch: number; view: ProvidersView | null }>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-probe exactly when the identity changes
  useEffect(() => {
    if (!auth || epoch === undefined || auth.snapshot().epoch !== epoch) return
    let live = true
    const current = () => live && auth.snapshot().epoch === epoch
    const refresh = () => {
      if (!current()) return
      void probeStudio(auth, true).then(view => {
        if (current() && view) setResult({ epoch, view })
      }).catch(() => {})
    }
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    const entry = cache?.epoch === epoch ? cache : undefined
    if (entry?.success) {
      // A preflight may have settled between render and effect registration.
      if (cached !== entry.success.view) setResult({ epoch, view: entry.success.view })
      document.addEventListener('visibilitychange', refreshVisible)
      if (entry.pending || Date.now() - entry.success.writtenAt >= REVALIDATE_AFTER_MS) refresh()
    } else {
      void probeStudio(auth).then(view => {
        if (!current()) return
        setResult({ epoch, view })
        if (view) document.addEventListener('visibilitychange', refreshVisible)
      }).catch(() => {
        if (current()) setResult({ epoch, view: null })
      })
    }
    return () => {
      live = false
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [auth, epoch])
  // Use a warm snapshot on the very first render, never the previous account's frame.
  if (epoch === undefined) return { state: 'unavailable' }
  const view = cached ?? (result?.epoch === epoch ? result.view : undefined)
  if (view === undefined) return { state: 'checking' }
  return view ? { state: 'available', providers: view } : { state: 'unavailable' }
}

export function kindView(
  view: ProvidersView | null | undefined,
  kind: MediaKind,
): ProviderKindView {
  return (
    view?.kinds.find((k) => k.kind === kind) ?? {
      kind,
      state: 'unconfigured',
      reason: 'NO_PROVIDER',
      providers: [],
    }
  )
}
