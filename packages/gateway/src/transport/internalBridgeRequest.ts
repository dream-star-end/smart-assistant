// Shared request encoding for the master client and the container verifier.
// The client never needs the route listener, replay cache, or environment access.
import { createHash, randomBytes } from 'node:crypto'
import { internalBridgeV2Signature } from '../transportIntegrity.js'

/**
 * Canonicalize `pathAndQuery` deterministically so signatures match identically
 * across direct local HTTP and remote Go node-agent tunnels (which re-encode query params).
 */
export function canonicalizeBridgePathAndQuery(rawUrl: string): string {
  const parsed = new URL(rawUrl || '/', 'http://container.internal')
  const entries = Array.from(parsed.searchParams.entries()).sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
  })
  if (entries.length === 0) return parsed.pathname
  const qs = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  return `${parsed.pathname}?${qs}`
}

export function computeInternalBridgeRequestSig(params: {
  containerId?: number | string
  bridgeNonce: string
  ts: string
  reqNonce: string
  method: string
  pathAndQuery: string
  body?: Buffer | string | null
}): string {
  const bodyBuf =
    params.body === undefined || params.body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(params.body)
        ? params.body
        : Buffer.from(params.body, 'utf8')
  const bodySha256 = createHash('sha256').update(bodyBuf).digest('hex')
  const canonicalTarget = canonicalizeBridgePathAndQuery(params.pathAndQuery)
  const payload = [
    String(params.containerId ?? ''),
    params.ts,
    params.reqNonce,
    params.method.toUpperCase(),
    canonicalTarget,
    bodySha256,
  ].join('\n')
  return internalBridgeV2Signature(params.bridgeNonce, payload)
}

/**
 * Build per-request signed internal bridge headers.
 * NEVER transmits the shared per-container secret (`bridgeNonce` / `bridgeToken`) on the wire.
 */
export function buildSignedInternalBridgeHeaders(params: {
  containerId: number | string
  bridgeNonce: string
  method: string
  pathAndQuery: string
  body?: Buffer | string | null
  nowMs?: number
  reqNonce?: string
}): Record<string, string> {
  const ts = String(Math.trunc(params.nowMs ?? Date.now()))
  const reqNonce = params.reqNonce ?? randomBytes(16).toString('hex')
  const sig = computeInternalBridgeRequestSig({
    containerId: params.containerId,
    bridgeNonce: params.bridgeNonce,
    ts,
    reqNonce,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body: params.body,
  })
  return {
    'X-Oc-Container-Id': String(params.containerId),
    'X-Oc-Bridge-Ts': ts,
    'X-Oc-Bridge-Nonce': reqNonce,
    'X-Oc-Bridge-Sig': sig,
  }
}
