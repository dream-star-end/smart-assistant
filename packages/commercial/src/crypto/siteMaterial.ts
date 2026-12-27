// SiteDB storage, per-site edge state and map digest have independent salt domains.
// Keep request-path password verification asynchronous; only offline callers may block.
import { hkdfSync, scrypt, scryptSync } from 'node:crypto'
import { timingSafeBufEqual } from './digest.js'

export function deriveSiteDbEnvKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('oc-site-db-env-v1', 'utf8'),
      Buffer.alloc(0),
      32,
    ),
  )
}

export function deriveEdgeEnvKey(edgeSecret: string, slug: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(edgeSecret, 'utf8'),
      Buffer.from('oc-site-edge-env-v1', 'utf8'),
      Buffer.from(slug, 'utf8'),
      32,
    ),
  )
}

export function deriveEnvDigestKey(edgeSecret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(edgeSecret, 'utf8'),
      Buffer.from('oc-site-env-digest-v1', 'utf8'),
      Buffer.alloc(0),
      32,
    ),
  )
}

export function sitePasswordDigest(password: string, salt: string): Buffer {
  return scryptSync(password, salt, 64)
}

export function verifySitePassword(password: string, salt: string, expectedHash: string): boolean {
  if (!password || !salt || !/^[a-f0-9]{128}$/.test(expectedHash)) return false
  const actual = sitePasswordDigest(password, salt)
  const expected = Buffer.from(expectedHash, 'hex')
  return timingSafeBufEqual(actual, expected)
}

export async function verifySitePasswordAsync(
  password: string,
  salt: string,
  expectedHash: string,
): Promise<boolean> {
  if (!password || !salt || !/^[a-f0-9]{128}$/.test(expectedHash)) return false
  const actual = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err)
      else resolve(derivedKey)
    })
  })
  const expected = Buffer.from(expectedHash, 'hex')
  return actual.length === expected.length && timingSafeBufEqual(actual, expected)
}
