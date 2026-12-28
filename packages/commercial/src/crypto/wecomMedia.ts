import { createDecipheriv } from 'node:crypto'

// WeCom long connection (101463): every object carries a separate Base64
// AES key. The SDK's PKCS#7 padding unit is 32, not the AES block size.
export function unwrapWecomMedia(bytes: Buffer, key: Buffer) {
  if (!bytes.length || bytes.length % 32) throw new Error('Invalid WeCom resource')
  const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const plain = Buffer.concat([cipher.update(bytes), cipher.final()])
  const pad = plain[plain.length - 1]!
  if (!pad || pad > 32 || pad >= plain.length || !plain.subarray(-pad).every((n) => n === pad))
    throw new Error('Invalid WeCom resource')
  return plain.subarray(0, -pad)
}
