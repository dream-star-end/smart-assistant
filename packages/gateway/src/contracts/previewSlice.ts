/** UTF-16 surrogate-safe head slice (never splits a surrogate pair). */
export function safeSliceHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff && end > 1) end -= 1
  return text.slice(0, end)
}

/** UTF-16 surrogate-safe tail slice (never splits a surrogate pair). */
export function safeSliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let start = text.length - maxChars
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) start += 1
  return text.slice(start)
}

/** UTF-8 byte-budget truncation that never splits a multi-byte character. */
export function truncateUtf8Safe(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  // Verify we didn't leave an incomplete multi-byte leader at buf[end-1]
  if (end > 0) {
    let lead = end - 1
    while (lead > 0 && (buf[lead]! & 0xc0) === 0x80) lead -= 1
    const first = buf[lead]!
    const seqLen =
      (first & 0x80) === 0 ? 1 :
      (first & 0xe0) === 0xc0 ? 2 :
      (first & 0xf0) === 0xe0 ? 3 :
      (first & 0xf8) === 0xf0 ? 4 : 1
    if (lead + seqLen > end) end = lead
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true }
}
