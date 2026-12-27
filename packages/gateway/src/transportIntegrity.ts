import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/** Compare the exact received bytes. Decoding and input validity are protocol-specific. */
export function equalWireBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

export function webhookMacHex(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex')
}

/** Unpadded URL-safe tag for the exact serialized UTF-8 wire payload. */
export function signedWireTag(secret: Buffer, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('base64url')
}

/** The bridge signature has its own key domain. The caller canonicalizes the
 * route, request metadata and body digest before signing. */
export function internalBridgeV2Signature(sharedContainerSecretHex: string, payload: string): string {
  const signingKey = createHmac('sha256', Buffer.from(sharedContainerSecretHex, 'hex'))
    .update('openclaude:internal-bridge-sig:v2')
    .digest()
  return createHmac('sha256', signingKey).update(payload).digest('hex')
}

/** Memory events use a text key, not a decoded hex key, and a normalized ID. */
export function memoryUsageLookupTag(key: string, value: string): string {
  return createHmac('sha256', key).update(value.normalize('NFKC').trim()).digest('hex')
}

/** Remote stdout frames carry a digest of the decoded bytes (not their base64 representation). */
export function wireBytesSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
