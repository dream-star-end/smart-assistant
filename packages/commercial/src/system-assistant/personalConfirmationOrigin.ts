/**
 * The personal instance also serves its web UI through its own Quick Tunnel.
 * No inference from Host, Origin, forwarded headers or a DNS suffix. Only an
 * operator pin for the current local tunnel invocation can supply an alias.
 */
import { constants } from 'node:fs'
import { lstat, open, readlink } from 'node:fs/promises'
import { join } from 'node:path'

const HOST_RUN = '/run/openclaude-v5-selfhost'
const INVOCATION = '/run/systemd/units/invocation:cloudflared-v5-selfhost.service'
const PIN_FILE = 'confirmation-origin.json'
const HTTPS_TUNNEL = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/

export function decodeConfirmationOrigin(raw: string, invocation: string): string | null {
  if (!/^[a-f0-9]{32}$/.test(invocation)) return null
  try {
    const pin: unknown = JSON.parse(raw)
    if (!pin || typeof pin !== 'object' || !('invocation' in pin) ||
        pin.invocation !== invocation || !('origin' in pin) || typeof pin.origin !== 'string' ||
        !HTTPS_TUNNEL.test(pin.origin) || new URL(pin.origin).origin !== pin.origin) return null
    return pin.origin
  } catch {
    return null
  }
}

/** No cache: removing the pin or replacing the tunnel invalidates an open sheet. */
export async function readPersonalConfirmationOrigin(): Promise<string | null> {
  try {
    const parent = await lstat(HOST_RUN)
    if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o777) !== 0o700) return null
    const file = await open(join(HOST_RUN, PIN_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
          stat.size < 1 || stat.size > 512) return null
      return decodeConfirmationOrigin(await file.readFile('utf8'), await readlink(INVOCATION))
    } finally {
      await file.close()
    }
  } catch {
    // Missing/invalid private state never changes the canonical origin.
    return null
  }
}
