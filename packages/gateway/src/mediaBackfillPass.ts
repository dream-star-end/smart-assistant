import type { MediaIndexResult } from '@openclaude/storage'

export type MediaAttempt = Pick<
  MediaIndexResult,
  'status' | 'reason' | 'embeddingStatus' | 'embeddingTransport' | 'retryAfterMs'
>

// Only a failure attributable to this particular original may put it aside.
// Unrecognised errors interrupt the pass; never put raw provider text in the log.
const badOriginal = new Set([
  'file_not_found', 'not_a_file', 'empty_file', 'file_too_large', 'file_read_failed',
  'digest_mismatch', 'unsupported_mime', 'video_duration_exceeded', 'audio_split_unavailable',
  'pdf_split_unavailable', 'empty_pdf', 'media_conversion_failed',
])

const interrupted = new Set([
  'cancelled', 'consent_changed', 'proof_unavailable', 'vector_store_unavailable',
  'provider_changed', 'multimodal_provider_unavailable', 'embedding_dimension_mismatch',
])

/** An instance represents one scan, never a source of permission for subsequent scans. */
export class MediaBackfillPass {
  tried = 0
  indexed = 0
  deduped = 0
  stopped?: string
  retryMs = 0
  readonly skipped: Record<string, number> = {}

  private pause(reason: string, retryMs = 0) {
    this.stopped = reason
    this.retryMs = retryMs
    return 'stop' as const
  }

  record(result: MediaAttempt): 'continue' | 'coolFile' | 'stop' {
    this.tried++
    if (result.status !== 'skipped') {
      if (result.status === 'deduped') this.deduped++
      else this.indexed++
      return 'continue'
    }
    const reason = result.reason ?? ''
    const status = result.embeddingStatus
    let itemFailure = reason
    if (reason === 'embedding_failed') {
      if (status === 429) return this.pause('http_429', result.retryAfterMs ?? 60_000)
      if (status === 400 || status === 413 || status === 415 || status === 422) {
        itemFailure = `http_${status}`
      } else {
        return this.pause(status ? `http_${status}` : result.embeddingTransport ?? reason, 30_000)
      }
    } else if (!badOriginal.has(reason)) {
      return this.pause(interrupted.has(reason) ? reason : 'index_unavailable')
    }
    this.skipped[itemFailure] = (this.skipped[itemFailure] ?? 0) + 1
    return 'coolFile'
  }
}
