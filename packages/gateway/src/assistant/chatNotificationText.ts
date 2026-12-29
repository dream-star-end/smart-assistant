import { normalizeInlineUiFences } from '../uiFenceNormalize.js'

// Project only the text already authorized for this notification. Do not
// inspect card payloads, open files or mint external download links here.
function visibleNotificationText(raw: string): string {
  const lines: string[] = []
  let fence = ''
  for (const line of normalizeInlineUiFences(raw.replace(/\r\n?/g, '\n')).split('\n')) {
    if (fence) {
      if (line.trimStart().startsWith(fence)) fence = ''
      continue
    }
    const start = /(\x60{3,}|~{3,})[ \t]*(?:openui(?:-lang)?|ui)\b/i.exec(line)
    if (!start) lines.push(line)
    else {
      lines.push(line.slice(0, start.index))
      fence = start[1]!
    }
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

// Match the atomic links in commercial/chatApps/chatPages. Our RPC cap is
// UTF-16 units, not a count of code points, and it also applies to previews.
function clip(text: string, limit: number, suffix: string): string {
  if (text.length <= limit) return text
  const end = Math.max(0, limit - suffix.length)
  let cut = graphemes.segment(text).containing(end)?.index ?? end
  const links = /(?:!?\[[^\]\n]{0,256}\]\(|<)?(?:https?:\/\/|www\.)[^\s<\x60，。！？、；：]*/giu
  for (const link of text.matchAll(links)) {
    if (link.index! >= cut) break
    if (link.index! + link[0].length > cut) {
      cut = link.index!
      break
    }
  }
  return text.slice(0, cut).trimEnd() + suffix
}

export function chatNotificationText(raw: string, limit: number, singleLine = false): string {
  // Don't turn a private path into an actionable link. For a generated
  // artifact (including safe subdirectories up to 6 levels deep), keep only
  // the basename, never the directory, query or fragment.
  let attachment = false
  // Consume web links atomically first: a public /tmp/... URL is not a
  // local path and must not be rewritten into a different destination.
  const webOrLocal =
    /(?:https?:\/\/|www\.)[^\s<\x60，。！？、；：]*|(?:sandbox:|file:\/\/)?(?:\/home\/agent|~\/\.openclaude|\/tmp|\/opt\/openclaude|\/var\/lib\/docker)\/[^\s\x60"'()\[\]<>，。！？、；：]*/giu
  let text = visibleNotificationText(raw)
    .replace(/[\uD800-\uDFFF]/gu, '')
    .replace(
      /!?\[[^\]\n]{0,256}\]\(((?:sandbox:|file:\/\/)?(?:\/home\/agent|~\/\.openclaude|\/tmp|\/opt\/openclaude|\/var\/lib\/docker)\/[^)\n]+)\)/gu,
      '$1',
    )
    .replace(webOrLocal, (path) => {
      if (/^(?:https?:\/\/|www\.)/iu.test(path)) return path
      const rel =
        /^(?:sandbox:|file:\/\/)?(?:\/home\/agent|~)\/\.openclaude\/generated\/([^\\?#\p{Cc}]+?)(?:[?#].*)?$/u.exec(
          path,
        )?.[1]
      if (!rel || rel.length > 380 || rel.includes('..')) return '（本地文件）'
      const parts = rel.split('/')
      if (
        parts.length < 1 ||
        parts.length > 6 ||
        !parts.every((part) => part.length > 0 && !part.startsWith('.') && !/[\p{Cc}\p{Cf}`"<>|]/u.test(part))
      ) {
        return '（本地文件）'
      }
      attachment = true
      return parts.at(-1)!
    })
  if (singleLine) text = text.replace(/\s+/g, ' ')
  const hint = attachment && !singleLine ? '\n附件请在从简原会话查看。' : ''
  const more = singleLine || hint ? '…' : '…（完整内容请在从简原会话查看）'
  return clip(text, limit - hint.length, more) + hint
}
