/** Stable v1 action envelope. The store owns canonicalization, size limits,
 * nonce lifetimes, row binding and key lifecycle. Never retain a key here. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export function digest(s: string): string { return createHash('sha256').update(s).digest('hex') }

export function sameHash(a: string | null, b: string): boolean {
  return Boolean(typeof b === 'string' && b.length <= 128 && a && /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(digest(b), 'hex')))
}

export function sealAction(plain: string, key: Buffer, aad: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const out = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), out.toString('base64url')].join('.')
}

export function openAction(sealed: string, key: Buffer, aad: Buffer): string {
  const [version, iv, tag, bytes] = sealed.split('.')
  if (version !== 'v1' || !iv || !tag || !bytes) throw new Error('Invalid sealed action')
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  cipher.setAAD(aad); cipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([cipher.update(Buffer.from(bytes, 'base64url')), cipher.final()]).toString('utf8')
}
