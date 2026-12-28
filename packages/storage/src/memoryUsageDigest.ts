import { createHmac } from 'node:crypto'

/** Privacy IDs use the existing per-store key and normalized UTF-8 text. */
export function memoryUsageDigest(key: string, normalized: string): string {
  return createHmac('sha256', key).update(normalized).digest('hex')
}
