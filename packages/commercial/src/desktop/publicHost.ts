/**
 * Public hostname / port knobs for desktop bootstrap + origin SAN.
 * Master-facing env only (not injected into user containers).
 */

import { desktopPublicHostCandidate } from '../configRegistry/desktopNetwork.js'
import net from 'node:net'

export {
  readDesktopPublicTlsPort,
  readDesktopPublicEgressPort,
  readDesktopMinAppVersion,
  readDesktopRuntimeManifestPath,
} from '../configRegistry/desktopNetwork.js'

const DNS_HOST_RE = /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/

/** Validated OC_DESKTOP_PUBLIC_HOST, or null if unset/invalid. Never returns localhost-as-default. */
export function readDesktopPublicHost(env?: NodeJS.ProcessEnv): string | null {
  const raw = desktopPublicHostCandidate(env)
  if (!raw) return null
  if (net.isIP(raw)) return raw
  if (raw.includes('/') || raw.includes(':') || raw.includes(' ')) return null
  if (!DNS_HOST_RE.test(raw)) return null
  return raw
}

export function isIpLiteral(host: string): boolean {
  return net.isIP(host) !== 0
}

export function formatDesktopHostForUrl(host: string): string {
  return net.isIP(host) === 6 ? `[${host}]` : host
}
