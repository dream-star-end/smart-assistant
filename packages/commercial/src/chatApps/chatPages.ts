import type { Platform } from './protocol.js'

// Allow for 4-byte code points under WeCom's 20 KiB limit and escaped JSON
// under Feishu's 30 KB card limit. QQ's previously displayed prefix cannot
// be retracted: reserve room for a native attachment receipt and its link.
const limits: Record<Platform, number> = {
  wecom: 5000,
  feishu: 4000,
  dingtalk: 1000,
  qq: 1000,
  wechat: 1000,
}
const qqPreview = 450
const footerSpace = 30

interface Block {
  start: number
  end: number
  kind: '代码' | '链接' | '表格'
  pending?: boolean
}

// Only cut on UTF-16 offsets corresponding to complete code points.
function boundary(text: string, budget: number) {
  if (text.length <= budget) return text.length
  let end = 0
  for (const ch of text) {
    if (budget-- <= 0) break
    end += ch.length
  }
  return end
}

function inlineBlocks(line: string, start: number, last: boolean, blocks: Block[]) {
  // Include Markdown link labels and angle brackets when present. A URL
  // ending at the stream cursor might still be receiving more query params.
  const pattern =
    /\x60[^\x60]*?(?:\x60|$)|(?:!?\[[^\]\n]{0,256}\]\(|<)?(?:https?:\/\/|www\.)[^\s<\x60，。！？、；：]*/giu
  for (const match of line.matchAll(pattern)) {
    const token = match[0]
    const offset = start + match.index!
    const code = token.startsWith('`')
    blocks.push({
      start: offset,
      end: offset + token.length,
      kind: code ? '代码' : '链接',
      pending:
        last &&
        match.index! + token.length === line.length &&
        (!code || token.length === 1 || !token.endsWith('`')),
    })
  }
}

function blocksBefore(text: string, cut: number) {
  const blocks: Block[] = []
  const lines = text.split('\n')
  let pos = 0
  for (let i = 0; i < lines.length && pos < cut; i++) {
    const line = lines[i]!
    const start = pos
    pos += line.length + 1
    const fence = /^[ \t]*(\x60{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      let closed = false
      while (i + 1 < lines.length) {
        const next = lines[++i]!
        pos += next.length + 1
        if (next.trim().startsWith(fence)) {
          closed = true
          break
        }
      }
      blocks.push({ start, end: pos - 1, kind: '代码', pending: !closed })
    } else if (line.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*\|/.test(lines[i + 1] ?? '')) {
      while (i + 1 < lines.length && lines[i + 1]!.includes('|')) pos += lines[++i]!.length + 1
      blocks.push({ start, end: pos - 1, kind: '表格', pending: i === lines.length - 1 })
    } else {
      inlineBlocks(line, start, i === lines.length - 1, blocks)
    }
  }
  return blocks
}

export function previewPage(text: string, platform: Platform) {
  const limit = platform === 'qq' ? qqPreview : limits[platform] - footerSpace
  const cut = boundary(text, limit)
  const block = blocksBefore(text, cut).find((b) => b.end > cut || b.pending)
  let head = text.slice(0, block?.start ?? cut)
  if (head.length === text.length) {
    // A partial protocol, link label or fence is not a stable QQ prefix.
    head = head.replace(
      /(?:!?\[[^\]\n]{0,256}(?:\]\(?)?|(?:^|(?<=[\s<（(：]))(?:h|ht|htt|https?:?\/?|w{1,3}\.?)|~{1,2})$/iu,
      '',
    )
  }
  return head.trimEnd()
}

// Prefer intact paragraphs, lines and sentences. Ignore separators *inside*
// a complete atom, and never walk back over an acknowledged QQ prefix.
function naturalEnd(text: string, end: number, minimum: number, blocks: Block[]) {
  const floor = Math.max(minimum, Math.floor(end * 0.6))
  const pieces: string[] = []
  let offset = 0
  for (const block of blocks) {
    if (block.end > end) break
    pieces.push(text.slice(offset, block.start), '_'.repeat(block.end - block.start))
    offset = block.end
  }
  pieces.push(text.slice(offset, end))
  const mask = pieces.join('')
  for (const sep of [/\n\s*\n/g, /\n/g, /[。！？；.!?]/g, /[ \t]/g]) {
    let best = 0
    for (const m of mask.matchAll(sep)) best = m.index! + m[0].length
    if (best >= floor && best > 0) return best
  }
  return end
}

function compactNotice(text: string, room: number) {
  if (text.length <= room || boundary(text, room) === text.length) return text
  // Keep the authenticated link whole even if many attachment errors are
  // reported in the same turn. Never send a partial URL as a fallback.
  const lines = text.split('\n')
  const url = lines.find((s) => /^https:\/\//.test(s))
  const summary = '附件详情请在从简原会话查看。'
  const receipt = url ? `${summary}\n${url}` : summary
  if (boundary(receipt, room) < receipt.length) return summary
  const result = [receipt]
  let left = room - Array.from(receipt).length
  for (const line of lines) {
    if (!line || line === url) continue
    const cost = Array.from(line).length + 1
    if (cost <= left) {
      left -= cost
      result.push(line)
    }
  }
  return result.join('\n')
}

export function replyPage(
  answer: string,
  notice: string,
  platform: Platform,
  displayed: string,
  canContinue: boolean,
) {
  const budget = limits[platform]
  const minimum = platform === 'qq' && answer.startsWith(displayed) ? displayed : ''
  const reserve = Math.max(60, Array.from(minimum).length + footerSpace)
  const receipt = compactNotice(notice, budget - reserve - 2)
  const suffix = receipt ? `${answer ? '\n\n' : ''}${receipt}` : ''
  const room = budget - Array.from(suffix).length
  if (boundary(answer, room) === answer.length) return { text: answer + suffix, rest: '' }
  const cap = boundary(answer, room - footerSpace)
  const blocks = blocksBefore(answer, cap)
  const crossing = blocks.find((b) => b.end > cap)
  let body: string
  let rest: string
  if (crossing && !answer.slice(0, crossing.start).trim()) {
    // A notice may leave too little room for even the first link or table.
    // Move it intact to the next page. For an intrinsically oversized URL,
    // point to the original instead of corrupting it; for long code blocks
    // or Markdown tables, paginate cleanly on line boundaries instead of dropping them.
    const item = answer.slice(0, crossing.end)
    const standalone = item.length === answer.length ? budget : budget - footerSpace
    if (canContinue && receipt && boundary(item, standalone) === item.length) {
      body = `${crossing.kind}见下一条`
      rest = answer
    } else if (crossing.kind === '链接') {
      body = `（${crossing.kind}过长，请在从简查看完整内容）`
      rest = answer.slice(crossing.end)
    } else {
      const end = Math.max(boundary(answer, 1), naturalEnd(answer, cap, minimum.length, []))
      body = answer.slice(0, end)
      rest = answer.slice(end)
    }
  } else {
    const possible = crossing?.start ?? cap
    const end = crossing ? possible : naturalEnd(answer, possible, minimum.length, blocks)
    body = answer.slice(0, end)
    rest = answer.slice(end)
  }
  // A Markdown table can become recognisable only after its header has
  // already streamed. Complete a QQ stream with its accepted prefix rather
  // than forcing a second passive reply. Keep the table on the next page.
  if (minimum && !body.startsWith(minimum) && crossing) {
    body = `${minimum}…`
    rest = answer.slice(crossing.start)
  }
  const hint = pageHint(rest, canContinue)
  return { text: body + hint + suffix, rest: canContinue && hint ? rest : '' }
}

function pageHint(rest: string, canContinue: boolean) {
  return !rest.trim()
    ? ''
    : canContinue
      ? '\n\n（回复“继续阅读”查看后文）'
      : '…（完整结果请在从简查看）'
}
