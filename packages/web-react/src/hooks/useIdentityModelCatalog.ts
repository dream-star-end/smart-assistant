/** A catalog belongs to verified identity evidence, never to an AuthSession reference alone. */
import { useEffect } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import { api } from '../lib/api'
import { applyIntelligentUiSnapshot } from '../lib/intelligentUi'
import { type PreferenceEffort, type PrefsView, extractPrefs } from '../lib/modelPreferences'
import { type ResolvedIdentity, identityIsCurrent } from '../lib/resolvedIdentity'
import type { AuthSession, LockedPublicModel, PublicModel } from '../lib/types'
import { syncRunningSendBehavior } from './useLocalComposerPrefs'
import { THEME_STORAGE_KEY } from './useTheme'

export type IdentityModelCatalogInput = {
  auth: AuthSession | null
  authRef: RefObject<AuthSession>
  demo: boolean
  resolvedIdentity: ResolvedIdentity | null
  setCatalogOwner: Dispatch<SetStateAction<ResolvedIdentity | null>>
  setModels: Dispatch<SetStateAction<PublicModel[]>>
  setLockedModels: Dispatch<SetStateAction<LockedPublicModel[]>>
  setModelPrefs: Dispatch<SetStateAction<PrefsView>>
  setPreferenceEffort: Dispatch<SetStateAction<PreferenceEffort | undefined>>
  setModelsLoading: Dispatch<SetStateAction<boolean>>
  setTeamLeaderModelId: Dispatch<SetStateAction<string | undefined>>
  syncThemeFromServer?: (serverTheme: unknown, fetchedAtMs?: number) => boolean
}

function hasExplicitLocalTheme(): boolean {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    return raw === 'light' || raw === 'dark'
  } catch {
    return false
  }
}

export function catalogOwnerIsCurrent(
  owner: ResolvedIdentity | null,
  identity: ResolvedIdentity | null,
  auth: AuthSession | null,
  userId: string | undefined,
): boolean {
  return (
    !!owner &&
    !!identity &&
    !!auth &&
    identityIsCurrent(identity, auth, userId) &&
    owner.userId === identity.userId &&
    owner.epoch === identity.epoch &&
    owner.generation === identity.generation
  )
}

export function useIdentityModelCatalog(input: IdentityModelCatalogInput): void {
  const {
    auth,
    authRef,
    demo,
    resolvedIdentity: identity,
    setCatalogOwner,
    setModels,
    setLockedModels,
    setModelPrefs,
    setPreferenceEffort,
    setModelsLoading,
    setTeamLeaderModelId,
    syncThemeFromServer,
  } = input
  useEffect(() => {
    if (demo) return
    if (!auth || !identity) {
      setCatalogOwner(null)
      setTeamLeaderModelId(undefined)
      setModelsLoading(false)
      return
    }
    let cancelled = false
    const current = (): boolean =>
      !cancelled && authRef.current === auth && identityIsCurrent(identity, auth, identity.userId)
    if (!current()) return
    setModelsLoading(true)
    let loaded = false
    const prefsFetchedAtMs = Date.now()
    Promise.all([api.getPublicModels(auth), api.getPreferences(auth).catch(() => undefined)])
      .then(([catalog, snapshot]) => {
        if (!current()) return
        if (snapshot) applyIntelligentUiSnapshot(snapshot)
        const prefs = snapshot ? extractPrefs(snapshot) : ({} as PrefsView)
        setModels(catalog.models)
        setLockedModels(catalog.lockedModels)
        setTeamLeaderModelId(catalog.teamLeaderModelId)
        setModelPrefs(prefs)
        setPreferenceEffort(prefs.default_effort)
        if (prefs.running_send_behavior) {
          syncRunningSendBehavior(prefs.running_send_behavior)
        }
        if (prefs.theme !== undefined && syncThemeFromServer && !hasExplicitLocalTheme()) {
          syncThemeFromServer(prefs.theme, prefsFetchedAtMs)
        }
        setCatalogOwner(identity)
        loaded = true
      })
      .catch(() => {
        /* Keep only a same-owner cache; App masks all other owners immediately. */
      })
      .finally(() => {
        if (current()) setModelsLoading(false)
      })
    // Do not replay unrelated theme / notification settings on focus. A settings
    // save in this page also invalidates any read which started before that save.
    let readingDefaults = false
    let localEdits = 0
    const invalidate = () => { localEdits++ }
    const refreshDefaults = async () => {
      if (!loaded || document.visibilityState === 'hidden' || !current() || readingDefaults) return
      const edit = localEdits
      readingDefaults = true
      try {
        const snapshot = await api.getPreferences(auth)
        if (!snapshot || !current() || edit !== localEdits) return
        const { default_model, default_effort } = extractPrefs(snapshot)
        setModelPrefs(prev => prev.default_model === default_model && prev.default_effort === default_effort
          ? prev : { ...prev, default_model, default_effort })
        setPreferenceEffort(default_effort)
      } catch {
        // Keep the last verified defaults while offline.
      } finally {
        readingDefaults = false
      }
    }
    const refreshModelsOnly = () => {
      if (!current()) return
      api
        .getPublicModels(auth)
        .then((catalog) => {
          if (!current()) return
          setModels(catalog.models)
          setLockedModels(catalog.lockedModels)
          setTeamLeaderModelId(catalog.teamLeaderModelId)
          setCatalogOwner(identity)
        })
        .catch(() => {})
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('openclaude:models-updated', refreshModelsOnly)
      window.addEventListener('openclaude:conversation-preferences-applied', invalidate)
      window.addEventListener('focus', refreshDefaults)
      document.addEventListener('visibilitychange', refreshDefaults)
    }
    return () => {
      cancelled = true
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('openclaude:models-updated', refreshModelsOnly)
        window.removeEventListener('openclaude:conversation-preferences-applied', invalidate)
        window.removeEventListener('focus', refreshDefaults)
        document.removeEventListener('visibilitychange', refreshDefaults)
      }
    }
  }, [
    auth,
    authRef,
    demo,
    identity,
    setCatalogOwner,
    setModels,
    setLockedModels,
    setModelPrefs,
    setPreferenceEffort,
    setModelsLoading,
    setTeamLeaderModelId,
    syncThemeFromServer,
  ])
}
