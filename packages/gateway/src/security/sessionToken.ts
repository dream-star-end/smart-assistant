import { createHmac } from 'node:crypto'

/** Sign the compact input directly. The caller validates claims and decodes the wire format. */
export function sessionSignature(header: string, body: string, secret: string | Uint8Array): Buffer {
  return createHmac('sha256', secret).update(`${header}.${body}`).digest()
}

export function checkToken(provided: string | null | undefined, expected: string): boolean {
  if (!provided) return false
  if (provided.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i)
  }
  return diff === 0
}

// ── Lightweight JWT (HMAC-SHA256, no external deps) ──

export interface JwtPayload {
  userId: string
  exp: number // unix seconds
}

export function signJwt(payload: JwtPayload, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = sessionSignature(header, body, secret).toString('base64url')
  return `${header}.${body}.${sig}`
}

export function verifyJwt(token: string, secret: string): JwtPayload | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, body, sig] = parts
  const expected = sessionSignature(header, body, secret).toString('base64url')
  if (sig.length !== expected.length) return null
  let diff = 0
  for (let i = 0; i < sig.length; i++) {
    diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i)
  }
  if (diff !== 0) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as JwtPayload
    if (payload.exp && payload.exp < Date.now() / 1000) return null // expired
    return payload
  } catch {
    return null
  }
}
