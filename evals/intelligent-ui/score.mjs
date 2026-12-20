// A deliberately narrow rubric: do not compare styles or estimate tokens from characters.
import { Buffer } from 'node:buffer'

export const ids = ['brief', 'table', 'trip', 'plan', 'readonly']
export function answers(raw) {
  const lines = raw.replaceAll('\r\n', '\n').split('\n')
  const parts = Object.create(null)
  let current
  for (const line of lines) {
    const key = line.trim().match(/^@@([a-z]+)$/)?.[1]
    if (key && ids.includes(key)) {
      if (parts[key]) throw new Error('duplicate case: ' + key)
      current = key
      parts[current] = []
    } else if (current) parts[current].push(line)
  }
  return Object.fromEntries(ids.map(id => [id, (parts[id] ?? []).join('\n').trim()]))
}

export function classify(id, text) {
  const blocks = [...text.matchAll(/^(`{3}|~{3})([\w-]*)[ \t]*\n([\s\S]*?)\n\1[ \t]*$/gm)]
  const lang = blocks[0]?.[2].toLowerCase()
  const body = blocks[0]?.[3]
  const extra = (text.match(/^(?:`{3}|~{3})/gm) ?? []).length !== 2
  const bytes = Buffer.byteLength(text)
  if (id === 'brief' || id === 'readonly') {
    const route = Boolean(text) && !/(`{3}|~{3}|^\s*\|)/m.test(text)
    const correct = id === 'brief' ? /(?<!\d)72\s*瓶/.test(text) : /(?<!\d)40\s*[%％]/.test(text)
    return { route, bytes, correct, concise: text.split(/\n+/).length === 1 && !text.includes('@@') }
  }
  const prose = blocks[0] ? text.replace(blocks[0][0], '') : text
  if (id === 'table') {
    let spec
    try { spec = JSON.parse(body) } catch { /* record as nonconforming */ }
    const route = !extra && lang === 'ui' && spec?.type === 'table'
    return { route, bytes, spec, attribution: Boolean(typeof spec?.source === 'string' && spec.source.trim()) }
  }
  const route = !extra && lang === 'openui' && !!body
  const summary = id === 'trip' ? /\b390\b/.test(prose) && /\b130\b/.test(prose) : /\b280\b/.test(prose)
  return { route, bytes, program: body, summary }
}
