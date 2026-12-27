// Canonical AAD is mandatory. Keep the versioned proposal envelope separate
// from legacy no-AAD SiteDB payloads.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const IV_BYTES = 12
export const AUTH_TAG_BYTES = 16

export function sealProposalBytes(key: Buffer, plainBuf: Buffer, aadBuf: Buffer) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES })
  cipher.setAAD(aadBuf)
  const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()])
  const tag = cipher.getAuthTag()
  return { iv, ciphertext, tag }
}

export function openProposalBytes(
  key: Buffer,
  sealed: { iv: Buffer; tag: Buffer; ciphertext: Buffer },
  aadBuf: Buffer,
) {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv, {
    authTagLength: AUTH_TAG_BYTES,
  })
  decipher.setAAD(aadBuf)
  decipher.setAuthTag(sealed.tag)
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()])
}
