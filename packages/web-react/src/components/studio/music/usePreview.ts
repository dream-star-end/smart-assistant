// OCV5-593 FE-5: at most one preview per music page. A hidden track must never
// start playing when its ticket arrives or leave the user without a stop button.

import { useCallback, useEffect, useRef, useState } from 'react'

import { blobTicketUrl } from '../../../hooks/useBlobUrl'
import type { AuthSession } from '../../../lib/types'

export interface Preview {
  playing: string | null
  loading: string | null
  toggle(sha: string): void
  stop(): void
}

export function usePreview(auth: AuthSession, onError: (err: unknown) => void): Preview {
  const owner = useRef<{ sha: string; audio: HTMLAudioElement } | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [loading, setLoading] = useState<string | null>(null)
  const errRef = useRef(onError)
  errRef.current = onError

  const release = useCallback(() => {
    const current = owner.current
    owner.current = null
    if (current) {
      current.audio.onended = null
      current.audio.pause()
    }
  }, [])
  useEffect(() => release, [release])

  const stop = useCallback(() => {
    release()
    setPlaying(null)
    setLoading(null)
  }, [release])

  const toggle = useCallback(
    (sha: string) => {
      const same = owner.current?.sha === sha
      stop()
      if (same) return
      // Distinct owners even for A → B → A. A stale play() must not pause a later preview.
      const request = { sha, audio: new Audio() }
      const epoch = auth.snapshot().epoch
      owner.current = request
      const current = () => owner.current === request && auth.snapshot().epoch === epoch
      setLoading(sha)
      request.audio.onended = () => {
        if (current()) stop()
      }
      blobTicketUrl(auth, sha)
        .then(async (url) => {
          if (!current()) return
          request.audio.src = url
          await request.audio.play()
          if (!current()) {
            request.audio.pause()
            return
          }
          setPlaying(sha)
          setLoading(null)
        })
        .catch((err) => {
          if (!current()) return
          stop()
          errRef.current(err)
        })
    },
    [auth, stop],
  )
  return { playing, loading, toggle, stop }
}
