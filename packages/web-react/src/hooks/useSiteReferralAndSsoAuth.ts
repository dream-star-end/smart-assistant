import { type MutableRefObject, useEffect, useRef } from 'react'
import {
  captureLandingSiteReferralFromUrl,
  consumeSafeSsoReturnTo,
  flushAuthedSiteReferral,
  peekSafeSsoReturnTo,
} from '../lib/siteReferralAndSsoReturn'

type SiteReferralAuth = Parameters<typeof flushAuthedSiteReferral>[0]

/**
 * Encapsulates hosted-site referral attribution and safe PKCE SSO return-to
 * navigation for `App.tsx` (OCV5-933 / OCV5-928).
 */
export function useSiteReferralAndSsoAuth(opts: {
  demo: boolean
  setAuthMode: (mode: 'login' | 'register' | 'forgot' | 'reset') => void
  setView: (view: 'home' | 'app') => void
}) {
  const { demo, setAuthMode, setView } = opts
  const registeredInSessionRef = useRef(false)

  useEffect(() => {
    if (demo) return
    captureLandingSiteReferralFromUrl(window.location)
    if (peekSafeSsoReturnTo(window.location)) {
      setAuthMode('login')
      setView('app')
    }
  }, [demo, setAuthMode, setView])

  return {
    resetRegistrationFlag: () => {
      registeredInSessionRef.current = false
    },
    markRegistered: () => {
      registeredInSessionRef.current = true
    },
    clearAuthDestination: (): 'app' | 'home' =>
      peekSafeSsoReturnTo(window.location) ? 'app' : 'home',
    handleBootAuthed: (): boolean => Boolean(consumeSafeSsoReturnTo(window.location)),
    handleLoginSuccess: (authRef: MutableRefObject<SiteReferralAuth>) => {
      const isNewRegistration = registeredInSessionRef.current
      registeredInSessionRef.current = false
      if (isNewRegistration) {
        void flushAuthedSiteReferral(authRef.current, { stage: 'signup' })
      }
      consumeSafeSsoReturnTo(window.location)
    },
    flushActiveReferral: (authRef: MutableRefObject<SiteReferralAuth>) => {
      if (!demo) void flushAuthedSiteReferral(authRef.current, { stage: 'active' })
    },
  }
}
