// The key ring, versioned wire format and owner check belong together.
// The caller still controls the key source, job lookup and HTTP error mapping.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export type TicketPayload = { v: 1 | 2; uid: number; job: string }
export type TicketKey = { kid: string; key: Buffer }

export function parseTicketKeys(raw: string): TicketKey[] {
  const keys = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const split = entry.indexOf(':')
      if (split <= 0) throw new Error('invalid ticket key entry')
      const kid = entry.slice(0, split)
      const key = Buffer.from(entry.slice(split + 1), 'base64')
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid) || key.length !== 32) {
        throw new Error('invalid ticket key')
      }
      return { kid, key }
    })
  if (keys.length === 0) throw new Error('no ticket keys configured')
  return keys
}

export function sealTicket(payload: TicketPayload, key: TicketKey): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key.key, iv)
  cipher.setAAD(Buffer.from(key.kid))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()])
  return [
    key.kid,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.')
}

export function openTicket(ticket: unknown, uid: number, keys: TicketKey[]): TicketPayload {
  if (typeof ticket !== 'string' || ticket.length > 2048) throw new Error('invalid_ticket')
  const [kid, ivRaw, ciphertextRaw, tagRaw, extra] = ticket.split('.')
  if (!kid || !ivRaw || !ciphertextRaw || !tagRaw || extra !== undefined)
    throw new Error('invalid_ticket')
  const key = keys.find((candidate) => candidate.kid === kid)
  if (!key) throw new Error('invalid_ticket')
  try {
    const iv = Buffer.from(ivRaw, 'base64url')
    const ciphertext = Buffer.from(ciphertextRaw, 'base64url')
    const tag = Buffer.from(tagRaw, 'base64url')
    if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid_ticket')
    const decipher = createDecipheriv('aes-256-gcm', key.key, iv)
    decipher.setAAD(Buffer.from(kid))
    decipher.setAuthTag(tag)
    const payload = JSON.parse(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'),
    )
    if (
      (payload?.v !== 1 && payload?.v !== 2) ||
      payload?.uid !== uid ||
      typeof payload?.job !== 'string'
    ) {
      throw new Error('invalid_ticket')
    }
    return payload as TicketPayload
  } catch {
    throw new Error('invalid_ticket')
  }
}
