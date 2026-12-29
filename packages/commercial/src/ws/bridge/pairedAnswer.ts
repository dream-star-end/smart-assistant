import { isRecord } from '@openclaude/kernel'
import { formatChatErrorReason } from '../../chatApps/chatErrorReason.js'
import { previewPage } from '../../chatApps/chatPages.js'
import { extractArtifacts } from '../../chatApps/sendMedia.js'
import { interactiveHint, staticCard } from './staticCard.js'

// Raw fences and attachment manifests do not spend the displayed prose budget.
// Match the order of magnitude of a materialized tape read, not an unbounded
// stream. Retain a sentinel to distinguish an exact fit from an incomplete tail.
export const answerLimit = 1024 * 1024
export const previewLimit = 16000

const GENERATED_PREFIX = '/home/agent/.openclaude/generated/'

function isSafeGeneratedPath(filePath: string): boolean {
  if (!filePath.startsWith(GENERATED_PREFIX)) return false
  const rel = filePath.slice(GENERATED_PREFIX.length)
  if (!rel || /[\\\p{Cc}]/u.test(rel)) return false
  const segments = rel.split('/')
  if (segments.length === 0 || segments.length > 31) return false
  return segments.every((seg) => Boolean(seg) && !seg.startsWith('.'))
}

function deliverables(card: Record<string, unknown>, files: Set<string>) {
  if (card.type !== 'deliverables' || !Array.isArray(card.items)) return
  for (const item of card.items) {
    if (files.size >= 21) return
    if (typeof item?.path === 'string' && isSafeGeneratedPath(item.path)) files.add(item.path)
  }
}

// Only closed, standalone UI blocks can publish artifacts or display fields.
// A fence literal inside a JSON string is not a closing line. Hide incomplete
// and malformed blocks rather than leaking predictions or action payloads.
function project(raw: string) {
  const files = new Set<string>()
  let hinted = false
  const text = raw
    .slice(0, answerLimit)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(
      /\x60{3}[ \t]*(openui|ui)\b([\s\S]*?)(\x60{3}[ \t]*(?=\r?\n|$)|$)/gi,
      (_block, tag: string, payload: string, end: string, pos: number) => {
        if (!end || !/^[ \t]*\r?\n/.test(payload) || !/\n[ \t]*$/.test(payload)) return ''
        if (raw.slice(raw.lastIndexOf('\n', pos - 1) + 1, pos).trim()) return ''
        let line = interactiveHint
        if (tag.toLowerCase() === 'ui') {
          try {
            const card = JSON.parse(payload)
            if (!isRecord(card)) return ''
            deliverables(card, files)
            line = staticCard(card)
          } catch {
            return ''
          }
        }
        if (line === interactiveHint) {
          if (hinted) return ''
          hinted = true
        }
        return line
      },
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text, paths: [...files] }
}

// Keep the preview an immutable prefix even on QQ. Inline UI is expanded only
// on the successful final frame, never incrementally from incomplete JSON.
export function visibleText(raw: string, final: boolean): string {
  if (final) return project(raw).text
  const text = raw
    .slice(0, previewLimit)
    .split(/\x60{3}[ \t]*(?:open)?ui\b/i, 1)[0]!
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if ('[error]'.startsWith(text) || text.startsWith('[error]')) return ''
  return text.replace(/(?:\x60{1,2}|\x60{3}[ \t]*(?:o|op|ope|open|openu|u)?)$/i, '').trimEnd()
}

export function cardFiles(raw: string) {
  return project(raw).paths
}

// Promote only a complete, explicitly labelled last line. A quoted or fenced
// occurrence (including a lazy continuation of a Markdown quote) isn't the
// assistant's conclusion. Never infer a summary from arbitrary trailing text.
function conclusion(text: string) {
  const last = text.slice(text.lastIndexOf('\n') + 1)
  if (!/^结论[：:].{1,156}$/.test(last) || /[\x60<>{}\[\]|]/.test(last)) return ''
  let fence = ''
  let quote = false
  for (const line of text.split('\n')) {
    if (quote) {
      if (!line.trim()) quote = false
      continue
    }
    const marker = /^[ \t]*(\x60{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
      continue
    }
    if (marker) fence = marker
    else if (/^\s*>/.test(line)) quote = true
  }
  return fence || quote ? '' : last
}

function lead(head: string, excerpt: string, immutable: boolean) {
  if (!excerpt) return head
  const label = `【末段摘录】${excerpt}`
  // A QQ preview's accepted prefix cannot be replaced. Insert the excerpt
  // just after that prefix instead of forcing a second passive message.
  const prefix = immutable ? previewPage(head, 'qq') : ''
  if (!prefix) return `${label}\n\n${head}`
  return `${prefix}…\n\n${label}\n\n（接上文）${head.slice(prefix.length)}`
}

function boundedProse(text: string, immutable: boolean, complete: boolean) {
  if (text.length <= 64000) return text
  // Keep complete lines where possible. If one line alone exceeds the
  // budget, don't manufacture a partial URL as the last visible word.
  const line = text.lastIndexOf('\n', 59400)
  let end = line > 56000 ? line : 59400
  let start = text.length - 4096
  const next = text.indexOf('\n', start)
  if (next >= start && next < start + 3800) start = next + 1
  for (const url of text.matchAll(/(?:https?:\/\/|www\.)[^\s<\x60，。！？、；：]*/giu)) {
    const from = url.index!
    const to = from + url[0].length
    if (from < end && to > end) end = from
    if (from < start && to > start) start = to
  }
  let head = text.slice(0, end).replace(/[\uD800-\uDBFF]$/, '')
  if (complete) head = lead(head, conclusion(text), immutable)
  const tail = text.slice(start).replace(/^[\uDC00-\uDFFF]/, '')
  return `${head.trimEnd()}\n\n（正文过长，中段已省略，全文请在从简原会话查看。以下为末段。）\n\n${tail.trimStart()}`
}

// Shared by first delivery and 取结果. Extract every authorized file reference
// before truncating prose so a long middle section cannot hide the manifest.
export function channelAnswer(
  raw: string,
  immutable = false,
  opts?: { redactPrivatePaths?: boolean },
): { text: string; files: string[]; errorReason?: string } {
  const { text, paths } = project(raw)
  const result = extractArtifacts(text, paths, opts)
  // An excerpt must never mask a terminal error or publish its file card.
  if (result.text.startsWith('[error]')) {
    const errorReason = formatChatErrorReason(undefined, result.text.slice(7))
    return { text: '[error]', files: [], ...(errorReason ? { errorReason } : {}) }
  }
  const notice = raw.length > answerLimit ? '\n（结果过长，完整内容请在从简原会话查看。）' : ''
  return {
    text: boundedProse(result.text, immutable, !notice) + notice,
    files: result.files.map((f) => f.path),
  }
}

// An IM turn may be stopped through either its still-open paired socket or
// a later command. Both must submit the exact same durable control identity.
export function pairedStopFrame(uid: string, peer: string, message: string) {
  if (!/^[1-9][0-9]{0,18}$/.test(uid) || !/^im-[a-f0-9]{32}$/.test(message)) return
  return {
    type: 'inbound.control.stop' as const,
    channel: 'webchat',
    controlId: ['im-stop', uid, message].join(':'),
    clientMessageId: message,
    peer: { id: peer, kind: 'dm' as const },
  }
}
