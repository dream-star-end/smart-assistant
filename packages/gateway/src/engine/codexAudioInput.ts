// Per-turn attachment budget, shared by current-upload materialization and
// native submission. Never turn a model-supplied path/URL into an input.
export const CODEX_AUDIO_MAX_FILES = 3
export const CODEX_AUDIO_MAX_BYTES = 6 * 1024 * 1024
const audioTypes = ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm'] as const
export type CodexAudioMime = typeof audioTypes[number]

export function inlineAudioUrls(input: string | readonly { type: string; source?: unknown }[]): string[] {
  if (typeof input === 'string') return []
  const urls: string[] = []
  let remaining = CODEX_AUDIO_MAX_BYTES
  for (const block of input) {
    if (block.type !== 'audio') continue
    const { type, media_type: mime, data } = (block.source ?? {}) as Record<string, unknown>
    if (type !== 'base64' || typeof mime !== 'string' || !audioTypes.includes(mime as CodexAudioMime)
        || typeof data !== 'string' || !data || data.length % 4 !== 0 || urls.length >= CODEX_AUDIO_MAX_FILES
        || data.length > 4 * Math.ceil(remaining / 3)) continue
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length > remaining || bytes.toString('base64') !== data) continue
    remaining -= bytes.length
    urls.push(`data:${mime};base64,${data}`)
  }
  return urls
}
