// Wire compatibility for both image and generic attachments. MIME/extension
// handling, size limits and URL selection stay with their respective consumers.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export function prepareIlinkUpload(plaintext: Buffer) {
  const aesKey = randomBytes(16)
  const aesKeyHex = aesKey.toString('hex')
  const encrypted = encryptAes128Ecb(plaintext, aesKey)
  const filekey = randomBytes(16).toString('hex')
  const md5 = createHash('md5').update(plaintext).digest('hex')
  return { aesKeyHex, encrypted, filekey, md5 }
}

function encryptAes128Ecb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

const HEX_AES_KEY_RE = /^[0-9a-fA-F]{32}$/

/** Raw 16 bytes or a base64-encoded, possibly space-padded hex string. */
export function decodeIlinkKey(encodedText: string | undefined): string | null {
  if (!encodedText) return null
  try {
    const decoded = Buffer.from(encodedText, 'base64')
    if (decoded.length === 16) return decoded.toString('hex')
    const asText = decoded.toString('utf8').trim()
    const textHex = normalizeAesKeyHex(asText)
    if (textHex) return textHex
  } catch {
    return null
  }
  return null
}

export function normalizeAesKeyHex(input: string | undefined | null): string | null {
  if (!input || !HEX_AES_KEY_RE.test(input)) return null
  return input.toLowerCase()
}

export function decryptIlinkPayload(encrypted: Buffer, normalizedKey: string): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(normalizedKey, 'hex'), null)
  return Buffer.concat([decipher.update(encrypted), decipher.final()])
}
