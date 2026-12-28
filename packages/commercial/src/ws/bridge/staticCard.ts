import { isRecord } from '@openclaude/kernel'

// Render only known *display* fields. Never walk arbitrary JSON, execute UI,
// follow links or turn a cell into a generated-file delivery request.
function cell(value: unknown) {
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const s = String(value).trim().replace(/\s+/gu, ' ')
  if (/[<>\x60{}]|\p{Cf}|\/home\/agent|:\/\/|@(?:all|所有人)/iu.test(s)) return '（请在从简查看）'
  return s.length <= 200 ? s : `${Array.from(s.slice(0, 200)).slice(0, 96).join('')}…`
}

function tableRows(card: Record<string, unknown>) {
  if (!Array.isArray(card.rows) || !Array.isArray(card.columns)) return []
  const columns = card.columns
    .slice(0, 8)
    .map((c) => (isRecord(c) ? [cell(c.label), cell(c.unit)].filter(Boolean).join('/') : cell(c)))
  const lines: string[] = []
  for (const row of card.rows.slice(0, 16)) {
    if (!Array.isArray(row)) continue
    const line = columns
      .map((label, i) => [label, cell(row[i]) || '—'].filter(Boolean).join('：'))
      .join(' · ')
    if (line) lines.push(`• ${line}`)
  }
  if (card.columns.length > 8 || card.rows.length > 16) lines.push('完整表格请在从简查看。')
  return lines
}

function itemText(kind: string, item: unknown) {
  if (!isRecord(item)) return kind === 'list' ? cell(item) : ''
  if (kind === 'steps' || kind === 'list' || kind === 'timeline') {
    return [
      kind === 'timeline' && cell(item.time),
      cell(item.title) || cell(item.label),
      cell(item.detail) || cell(item.text),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  if (kind === 'compare') {
    return [cell(item.name), cell(item.price), cell(item.summary)].filter(Boolean).join(' · ')
  }
  const max = kind === 'progress' && cell(item.max)
  const metric = [cell(item.value), max].filter(Boolean).join('/') + cell(item.unit)
  const detail = kind === 'stats' ? cell(item.basis) : cell(item.note)
  return [cell(item.label), metric, detail].filter(Boolean).join('：')
}

export const interactiveHint = '互动内容请回到从简原会话查看。'

export function staticCard(card: Record<string, unknown>) {
  const kind = card.type
  if (typeof kind !== 'string' || kind === 'next' || kind === 'deliverables') return ''
  const parts: string[] = []
  if (kind === 'table') parts.push(...tableRows(card))
  else if (kind === 'callout') parts.push(cell(card.body))
  else if (
    ['steps', 'list', 'timeline', 'compare', 'stats', 'kv', 'progress'].includes(kind) &&
    Array.isArray(card.items)
  ) {
    for (const item of card.items.slice(0, 16)) {
      const line = itemText(kind, item)
      if (line) parts.push((kind === 'steps' ? `${String(parts.length + 1)}. ` : '• ') + line)
    }
    if (card.items.length > 16) parts.push('完整清单请在从简查看。')
    if (kind === 'compare') parts.push(cell(card.verdict))
  } else return interactiveHint
  const source = cell(card.source)
  return (
    [cell(card.title), ...parts, source && `来源：${source}`].filter(Boolean).join('\n') ||
    '完整内容请在从简查看。'
  )
}
