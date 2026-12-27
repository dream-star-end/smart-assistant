/** Feishu message bytes only. Timestamp, token, event and card admission
 * remain in the channel verifier; this module cannot accept an action. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function computeFeishuSignature(params: {
  timestamp: string
  nonce: string
  encryptKey: string
  rawBody: string
}): string {
  return createHash('sha256')
    .update(`${params.timestamp}${params.nonce}${params.encryptKey}${params.rawBody}`, 'utf8')
    .digest('hex')
}

/**
 * Official Feishu AES-256-CBC payload decryption:
 *   key = SHA-256(encryptKey)
 *   raw = base64Decode(encrypt)
 *   iv = raw[0..16), ciphertext = raw[16..)
 */
export function decryptFeishuPayload(encryptBase64: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const raw = Buffer.from(encryptBase64, 'base64')
  if (raw.length <= 16) {
    throw new Error('feishu encrypted payload is too short')
  }
  const iv = raw.subarray(0, 16)
  const ciphertext = raw.subarray(16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}

/** Helper primarily for tests and round-trip verification of AES-256-CBC payloads. */
export function encryptFeishuPayload(plaintext: string, encryptKey: string, iv?: Buffer): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const actualIv = iv ?? randomBytes(16)
  if (actualIv.length !== 16) throw new Error('IV must be 16 bytes')
  const cipher = createCipheriv('aes-256-cbc', key, actualIv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([actualIv, encrypted]).toString('base64')
}

export function signFeishuCardAction(params: {
  secret: string
  action: 'approve' | 'deny'
  code: string
  decisionId: string
  chatId: string
  expiresAtMs: number
}): string {
  return createHmac('sha256', params.secret)
    .update(
      `feishu-card\0${params.action}\0${params.code}\0${params.decisionId}\0${params.chatId}\0${params.expiresAtMs}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 32)
}
