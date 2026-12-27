import { createHmac, timingSafeEqual } from 'node:crypto'

/** Compare the exact received bytes. Decoding and input validity are protocol-specific. */
export function equalWireBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

export function webhookMacHex(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex')
}
