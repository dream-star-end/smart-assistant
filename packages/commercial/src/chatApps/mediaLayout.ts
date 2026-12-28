import type { MediaRef } from '@openclaude/protocol'
import type { InboundMedia } from './protocol.js'

/** Keep the public caption plain. Positions come only from channel descriptors,
 * never from text supplied by the user, and are relative to the trimmed text. */
export function trimPost(raw: string, items: InboundMedia[]) {
  const text = raw.trim()
  const left = raw.length - raw.trimStart().length
  for (const item of items) {
    if (item.textOffset !== undefined)
      item.textOffset = Math.min(text.length, Math.max(0, item.textOffset - left))
  }
  return text
}

interface Marker {
  at: number
  value: string
}

function insert(text: string, markers: Marker[]) {
  let cursor = 0
  let out = ''
  for (const { at, value } of markers.sort((a, b) => a.at - b.at)) {
    out += text.slice(cursor, at) + value
    cursor = at
  }
  return out + text.slice(cursor)
}

const labels = { image: '图', file: '文件', video: '视频', audio: '音频' }

/** Gateway attachments are compacted on failure and grouped by type. Explicitly
 * project original positions onto those lists (including same-name pictures). */
export function mediaLayout(
  caption: string,
  quote: string,
  items: Pick<InboundMedia, 'kind' | 'quoted' | 'textOffset'>[],
  directCount: number,
  saved: Array<MediaRef | undefined>,
) {
  const direct: Marker[] = []
  const quoted: Marker[] = []
  const original = { image: 0, file: 0, video: 0, audio: 0 }
  const kept = { ...original }
  const legend: string[] = []
  for (const [i, item] of items.entries()) {
    const ref = saved[i]
    const fromQuote = item.quoted || i >= directCount
    const kind = ref?.mimeType?.startsWith('image/')
      ? 'image'
      : (ref?.kind ?? (item.kind === 'voice' ? 'audio' : item.kind))
    const label = `${fromQuote ? '引用' : ''}${labels[kind]}${++original[kind]}`
    const target = fromQuote ? quoted : direct
    const source = fromQuote ? quote : caption
    const at = Math.max(0, Math.min(source.length, item.textOffset ?? source.length))
    target.push({ at, value: `[${label}${ref ? '' : '·未收到'}]` })
    if (ref) {
      const actual = `已收${labels[ref.kind]}${++kept[ref.kind]}`
      if (fromQuote || label !== `${labels[ref.kind]}${kept[ref.kind]}`)
        legend.push(`${label}对应${actual}`)
    }
  }
  return {
    caption: insert(caption, direct),
    quote: insert(quote, quoted),
    legend: legend.length ? `[附件对应] ${legend.join('；')}（按各类型的接收顺序）。` : '',
  }
}
