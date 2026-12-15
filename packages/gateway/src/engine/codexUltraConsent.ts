import { createHash } from 'node:crypto'
import { ULTRA_CONSENT, type ConsentSession, type Offer } from '../contracts/ultraConsentPort.js'

// Only a trusted launcher with an already fenced turn can wait for consent.
// This module cannot create runners, turn keys, grants or model calls. The
// launcher must still recheck its independent execution permit after the wait.
export function waitForUltraConsent(session: ConsentSession, offer: Offer, signal: AbortSignal,
                                    text: string, valid: () => boolean): Promise<boolean> {
  const ms = offer.expiresAt - Date.now()
  if (!text.trim() || signal.aborted || !valid() || session[ULTRA_CONSENT] || !Object.isExtensible(session) ||
      !Number.isSafeInteger(ms) || ms <= 0 || ms > 30_000) return Promise.resolve(false)
  const deadline = performance.now() + ms
  const runner = session.runner
  const turn = session._currentTurnKey
  const message = session._runningClientMessageId
  const owner = session.userId
  return new Promise(resolve => {
    const abort = () => entry.finish(false)
    const timer = setTimeout(abort, ms)
    const entry = {
      engineId: 'codex' as const,
      offer,
      digest: createHash('sha256').update(text).digest('hex'),
      valid: () => !signal.aborted && Date.now() < offer.expiresAt && performance.now() < deadline &&
        !!turn && session._currentTurnKey === turn && !!message && session._runningClientMessageId === message &&
        session.userId === owner && session.runner === runner && session._collabModeTurn === offer.mode && valid(),
      finish(accepted: boolean) {
        if (session[ULTRA_CONSENT] !== entry) return
        delete session[ULTRA_CONSENT]
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        resolve(accepted)
      },
    }
    Object.defineProperty(session, ULTRA_CONSENT, { value: entry, configurable: true })
    signal.addEventListener('abort', abort, { once: true })
  })
}
