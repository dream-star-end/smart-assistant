// OCV5-593: a take's media inside a stage box — image, or the first frame of a video. Falls back
// to the textured stage placeholder while the ticket loads or when there is no media yet.

import type { CSSProperties, ReactNode } from 'react'

import { useBlobUrl } from '../../hooks/useBlobUrl'
import { takeMediaKind } from '../../lib/studio/model'
import type { StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'

export function isVideoTake(take: StudioTake | null): boolean {
  return !!take && takeMediaKind(take) === 'video'
}

export function MediaThumb(props: {
  auth: AuthSession
  take: StudioTake | null
  className?: string
  style?: CSSProperties
  dim?: boolean
  playbackLabel?: string
  children?: ReactNode
}) {
  const url = useBlobUrl(props.auth, props.take?.blobSha)
  const video = isVideoTake(props.take)
  return (
    <div
      className={`st-media st-placeholder ${video && props.playbackLabel ? '' : 'shade'} ${props.className ?? ''}`}
      style={{ ...props.style, ...(props.dim ? { filter: 'grayscale(1) brightness(.45)' } : {}) }}
    >
      {url && video ? (
        <video
          className="st-media-fill"
          src={props.playbackLabel ? url : `${url}#t=0.1`}
          muted={!props.playbackLabel}
          controls={!!props.playbackLabel}
          playsInline
          preload="metadata"
          style={props.playbackLabel ? { objectFit: 'contain' } : undefined}
          tabIndex={props.playbackLabel ? 0 : -1}
          aria-label={props.playbackLabel}
          aria-hidden={!props.playbackLabel}
        />
      ) : url ? (
        <img className="st-media-fill" src={url} alt="" loading="lazy" decoding="async" />
      ) : null}
      {props.children}
    </div>
  )
}
