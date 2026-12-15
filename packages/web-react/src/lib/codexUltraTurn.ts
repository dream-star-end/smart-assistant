import { isCodexManagedProbeModel } from '@openclaude/protocol/browser'
import { createContext, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** Display-only handle to one server offer. Not a grant or a PreferenceEffort.
 * Until the online worker is certified no public session supplies an offer. */
type Context = { session: string; model: string; mode: string; engine: string; standardSpeed: boolean }
export type UltraOffer = Readonly<{ id: string; session: string; model: string; mode: string; expiresAt: number }>
export type UltraPicker = { model: string; active: boolean; select: (value: boolean) => void }
// A portal keeps the originating composer's provider, including on mobile.
// Never look up a decision in a global store or in another conversation.
export const UltraPickerContext = createContext<UltraPicker | undefined>(undefined)

export function supportsUltraContext(context: Context) {
  return isCodexManagedProbeModel(context.model) && context.engine === 'codex' &&
    context.standardSpeed && (context.mode === 'team' || context.mode === 'swarm')
}

export function useCodexUltraTurn(context: Context, offer?: UltraOffer) {
  const [choice, setChoice] = useState<UltraOffer>()
  const pending = useRef<UltraOffer | undefined>(undefined)
  const consumed = useRef(new Set<string>())
  const submitting = useRef(false)
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!offer || consumed.current.has(offer.id)) return
    const remaining = offer.expiresAt - Date.now()
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60_000) {
      consumed.current.add(offer.id)
      refresh(n => n + 1)
      return
    }
    const timer = setTimeout(() => {
      consumed.current.add(offer.id)
      refresh(n => n + 1)
    }, remaining)
    return () => clearTimeout(timer)
  }, [offer?.id, offer?.expiresAt])
  function current() {
    const remaining = offer && offer.expiresAt - Date.now()
    return offer && offer.id && !consumed.current.has(offer.id) && offer.session === context.session &&
      offer.model === context.model && offer.mode === context.mode && supportsUltraContext(context) &&
      Number.isFinite(offer.expiresAt) && remaining && remaining > 0 && remaining <= 60_000 ? offer : undefined
  }
  function select(value: boolean) {
    // If the offer expired between paint and click, preserve the intention
    // as stale, so a subsequent submit cannot silently fall through to Max.
    pending.current = value && offer ? { ...offer } : undefined
    setChoice(pending.current)
  }
  const available = current()
  const matches = (a: UltraOffer, b: UltraOffer | undefined) => b != null && a.id === b.id && a.model === b.model &&
    a.session === b.session && a.mode === b.mode && a.expiresAt === b.expiresAt
  const stale = choice !== undefined && !matches(choice, available)
  useLayoutEffect(() => {
    if (stale && choice) consumed.current.add(choice.id)
  }, [choice, stale])
  // Use the ref synchronously so double clicks cannot spend an offer twice.
  // A selected but invalid offer must block sending, not silently use Max.
  function take() {
    if (submitting.current) return { kind: 'blocked' as const }
    const selected = pending.current
    if (!selected) return choice ? { kind: 'blocked' as const } : { kind: 'ordinary' as const }
    if (!matches(selected, current())) return { kind: 'blocked' as const }
    submitting.current = true
    consumed.current.add(selected.id)
    select(false)
    return { kind: 'once' as const, id: selected.id }
  }
  const picker: UltraPicker | undefined = available && !stale
    ? { model: available.model, active: !!choice, select } : undefined
  // The composer clears only after a receipt or explicit user reset, never
  // because React happened to render between two clicks.
  return { picker, stale, take, clear: () => { submitting.current = false; select(false) } }
}
