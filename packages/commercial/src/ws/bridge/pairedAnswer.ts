// The web client renders UI fences (including next-input predictions). A channel
// must never receive their raw payload, even when the opening fence, tag or
// closing fence is split over multiple deltas. Keep ordinary code fences intact.
export function visibleText(raw: string, final: boolean): string {
  const text = raw
    .replace(/\x60{3}[ \t]*(?:open)?ui\b[\s\S]*?(?:\x60{3}|$)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (final) return text
  if ('[error]'.startsWith(text) || text.startsWith('[error]')) return ''
  return text.replace(/(?:\x60{1,2}|\x60{3}[ \t]*(?:o|op|ope|open|openu|u)?)$/i, '').trimEnd()
}

// Only the final, successful assistant frame may publish deliverables.
// Never forward a UI payload, suggested input, external URL or tool result.
export function cardFiles(raw: string) {
  const paths = new Set<string>()
  for (const match of raw.matchAll(
    /^\s*\x60{3}[ \t]*ui[ \t]*\r?\n([\s\S]*?)^\s*\x60{3}[ \t]*$/gim,
  )) {
    try {
      const card = JSON.parse(match[1]!)
      if (card?.type !== 'deliverables' || !Array.isArray(card.items)) continue
      for (const item of card.items) {
        if (
          typeof item?.path === 'string' &&
          /^\/home\/agent\/\.openclaude\/generated\/[^/\\\p{Cc}]+$/u.test(item.path)
        )
          paths.add(item.path)
        if (paths.size === 21) return [...paths]
      }
    } catch {
      /* incomplete UI is not a delivery request */
    }
  }
  return [...paths]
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
