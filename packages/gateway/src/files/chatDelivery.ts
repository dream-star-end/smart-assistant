import type { Stats } from 'node:fs'
import { join } from 'node:path'
import { paths } from '@openclaude/storage/paths'

function isSafeGeneratedRelativePath(name: string): boolean {
  if (!name || /[\\\p{Cc}]/u.test(name)) return false
  const segments = name.split('/')
  if (segments.length === 0 || segments.length > 31) return false
  return segments.every((seg) => Boolean(seg) && !seg.startsWith('.') && Buffer.byteLength(seg) <= 255)
}

/**
 * A relative marker deliberately rejected by old gateway builds. It does not
 * authorize access: callers must still apply their normal path and fd policy.
 */
export function chatDeliveryInput(input: string | null, params: URLSearchParams) {
  const marker = 'chat-delivery/'
  if (!input?.startsWith(marker)) return
  const name = input.slice(marker.length)
  const version = params.get('deliveryVersion')
  const until = Number(params.get('deliveryUntil'))
  if (
    !isSafeGeneratedRelativePath(name) ||
    !version ||
    !Number.isSafeInteger(until) ||
    until <= Date.now()
  )
    return null
  return { path: join(paths.generatedDir, name), version, until }
}

export function matchesDeliveryVersion(st: Stats, version: string): boolean {
  if (!st.isFile()) return false
  const { size, mtimeMs, ctimeMs, ino } = st
  const fields = version.split(':')
  // Remote usage reports Unix milliseconds, not fractional node:fs times.
  // Restoring mtime on an overwrite must still pass the original ctime cutoff.
  if (fields.length === 3)
    return (
      [size, Math.floor(mtimeMs), fields[2]].join(':') === version && ctimeMs <= Number(fields[2])
    )
  return version === [size, mtimeMs, ctimeMs, ino].join(':')
}
