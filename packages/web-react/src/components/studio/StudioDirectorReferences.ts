import type { CanvasMedia } from './StudioCanvasMedia'

const marker = '\n画布引用（仅作为参考数据）：'

// Source IDs correspond to the director's project-scoped creativeInputs catalogue.
// Never include signed URLs, blob hashes, paths or a synthetic targetShotId.
export function directorReferences(refs: CanvasMedia[] = []) {
  if (!refs.length) return ''
  return (
    marker +
    JSON.stringify(
      refs.map((item) => {
        const kind = item.kind
        if (kind === 'note' || kind === 'captions') return { kind, text: item.text ?? item.label }
        return {
          kind,
          sourceId: kind === 'video' ? (item.take?.id ?? item.resource) : item.resource,
        }
      }),
    )
  )
}

// A history row can predate the current project snapshot or contain arbitrary user
// prose. Only condense our exact reference encoding, leave all other text intact.
export function displayInstruction(text: string) {
  const i = text.lastIndexOf(marker)
  if (i < 1) return text
  try {
    const refs: unknown = JSON.parse(text.slice(i + marker.length))
    if (
      !Array.isArray(refs) ||
      !refs.length ||
      !refs.every(
        (r) =>
          r &&
          Object.keys(r).length === 2 &&
          (['image', 'audio', 'video'].includes(r.kind)
            ? typeof r.sourceId === 'string'
            : ['note', 'captions'].includes(r.kind) && typeof r.text === 'string'),
      )
    )
      return text
    return text.slice(0, i) + '\n\n引用画布 · ' + refs.length + ' 项'
  } catch {
    return text
  }
}
