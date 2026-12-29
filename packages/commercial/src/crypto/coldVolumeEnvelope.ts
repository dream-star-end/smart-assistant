import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'

export type ColdContext = { uid: string; relPath: string; sha256: string }

// Wire v1: OCV1 | nonce | ciphertext | tag. The context stays in the trusted
// ledger, never in the object. Its digest identifies the plaintext revision.
const VERSION = Buffer.from('OCV1', 'ascii')
const OBJECT_KEY_DOMAIN = Buffer.from('OCV1-OBJKEY-v1\0', 'ascii')
const NONCE_BYTES = 12
const TAG_BYTES = 16
const BODY_OFFSET = VERSION.length + NONCE_BYTES
export const COLD_SEAL_OVERHEAD = BODY_OFFSET + TAG_BYTES

function associatedData(ctx: ColdContext, key: Buffer): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Invalid cold object key')
  if (
    typeof ctx?.uid !== 'string' ||
    !ctx.uid ||
    typeof ctx.relPath !== 'string' ||
    !ctx.relPath ||
    typeof ctx.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(ctx.sha256)
  ) {
    throw new Error('Invalid cold object context')
  }
  // A fixed-position JSON tuple preserves path boundaries and exact Unicode.
  return Buffer.concat([VERSION, Buffer.from(JSON.stringify([ctx.uid, ctx.relPath, ctx.sha256]))])
}

/**
 * Derive a deterministic, keyed 64-hex logical object key via HMAC-SHA256(key, domain || AAD).
 * Keeps uid, relPath, and plaintext sha256 confidential from remote storage while ensuring
 * retries for the same unchanged revision map to one canonical object key instead of leaking
 * duplicate orphan objects when sealColdObject uses a fresh random GCM nonce.
 */
export function coldObjectKey(ctx: ColdContext, key: Buffer): string {
  const aad = associatedData(ctx, key)
  return createHmac('sha256', key).update(OBJECT_KEY_DOMAIN).update(aad).digest('hex')
}

export function sealColdObject(bytes: Buffer, ctx: ColdContext, key: Buffer): Buffer {
  const aad = associatedData(ctx, key)
  if (createHash('sha256').update(bytes).digest('hex') !== ctx.sha256) {
    throw new Error('Cold object digest mismatch')
  }
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(aad)
  const sealed = Buffer.allocUnsafe(bytes.length + COLD_SEAL_OVERHEAD)
  sealed.set(VERSION)
  sealed.set(nonce, VERSION.length)
  // Avoid a second full ciphertext allocation for large volume files.
  const chunkSize = 1024 * 1024
  let offset = BODY_OFFSET
  for (let pos = 0; pos < bytes.length; pos += chunkSize) {
    const chunk = cipher.update(bytes.subarray(pos, pos + chunkSize))
    sealed.set(chunk, offset)
    offset += chunk.length
  }
  const tail = cipher.final()
  if (offset + tail.length !== sealed.length - TAG_BYTES)
    throw new Error('Invalid cold object length')
  sealed.set(tail, offset)
  sealed.set(cipher.getAuthTag(), sealed.length - TAG_BYTES)
  return sealed
}

export function openColdObject(sealed: Buffer, ctx: ColdContext, key: Buffer): Buffer {
  const aad = associatedData(ctx, key)
  if (sealed.length < COLD_SEAL_OVERHEAD || !sealed.subarray(0, VERSION.length).equals(VERSION)) {
    throw new Error('Invalid cold object envelope')
  }
  const nonce = sealed.subarray(VERSION.length, BODY_OFFSET)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  decipher.setAAD(aad)
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
  const plain = decipher.update(sealed.subarray(BODY_OFFSET, -TAG_BYTES))
  try {
    // GCM authenticates only at final(). Never return unverified bytes.
    const tail = decipher.final()
    if (tail.length === 0) return plain
    return Buffer.concat([plain, tail])
  } catch {
    plain.fill(0)
    throw new Error('Cold object authentication failed')
  }
}
