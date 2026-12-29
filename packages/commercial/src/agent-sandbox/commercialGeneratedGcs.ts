import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { hostname } from 'node:os'
import { COLD_SEAL_OVERHEAD } from '../crypto/coldVolumeEnvelope.js'
import {
  COMMERCIAL_GCS_BUCKET,
  GCS_REF_PREFIX,
  type GcsVersion,
  SEALED_MAX_BYTES,
  parseGcsVersion,
} from './coldGeneratedStore.js'
import type { ColdVolumeFileBlobStore } from './coldVolumeFiles.js'

export const GCS_ENDPOINT = 'https://storage.googleapis.com'
export const GCS_PREFIX = 'commercial/generated/ocv1'
const tokenDirectory = '/run/openclaude-generated-gcs'
const maxBytes = SEALED_MAX_BYTES + COLD_SEAL_OVERHEAD
const maxMetadata = 4096
const timeoutMs = 60_000
type Role = 'reader' | 'writer'
type Ticket = {
  role: Role
  hostname: string
  bucket: string
  expiresMs: number
  accessToken: string
}
type Transport = {
  hostname: string
  ticket: (role: Role) => Promise<Ticket>
  request: typeof fetch
}

// A separate operator-managed issuer atomically rotates the two credentials.
// Never read ADC, a service account key, a personal mount, or a user-supplied path.
async function readTicket(role: Role): Promise<Ticket> {
  const dir = await lstat(tokenDirectory)
  if (
    !dir.isDirectory() ||
    dir.uid !== 0 ||
    (dir.mode & 0o077) !== 0 ||
    (await realpath(tokenDirectory)) !== tokenDirectory
  )
    throw new Error('Invalid ticket directory')
  const file = await open(
    `${tokenDirectory}/${role}.json`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const s = await file.stat()
    if (
      !s.isFile() ||
      s.uid !== 0 ||
      s.nlink !== 1 ||
      (s.mode & 0o077) !== 0 ||
      s.size < 1 ||
      s.size > 16384
    )
      throw new Error('Invalid ticket file')
    return JSON.parse(await file.readFile('utf8'))
  } finally {
    await file.close()
  }
}

async function bearer(io: Transport, role: Role, bucket: string) {
  try {
    // Refuse to create an object if we already know we can't check it. Don't
    // cache the preflight reader: the generation GET must see any rotation.
    const [ticket, reader] = await Promise.all([
      io.ticket(role),
      role === 'writer' ? io.ticket('reader') : undefined,
    ])
    const now = Date.now()
    const usable = (t: Ticket, expected: Role, budget: number) =>
      t.hostname === io.hostname &&
      t.bucket === bucket &&
      t.role === expected &&
      Number.isSafeInteger(t.expiresMs) &&
      t.expiresMs - now > budget &&
      t.expiresMs - now <= 3600000 &&
      typeof t.accessToken === 'string' &&
      /^[A-Za-z0-9._~+\/-]{16,8192}={0,2}$/.test(t.accessToken)

    if (
      usable(ticket, role, timeoutMs) &&
      (role === 'reader' ||
        (reader && usable(reader, 'reader', 2 * timeoutMs) && reader.accessToken !== ticket.accessToken))
    )
      return `Bearer ${ticket.accessToken}`
  } catch {
    // Never propagate parse errors containing credentials.
  }
  throw new Error('Commercial GCS identity unavailable')
}

async function bounded(response: Response, limit: number, exact: boolean): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing GCS body')
  try {
    const length = response.headers.get('content-length')
    if (
      length !== null &&
      (!/^\d+$/.test(length) || Number(length) > limit || (exact && Number(length) !== limit))
    )
      throw new Error('GCS length mismatch')
    const out = Buffer.allocUnsafe(limit)
    let used = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (used + value.byteLength > limit) throw new Error('Oversize GCS response')
      out.set(value, used)
      used += value.byteLength
    }
    if (exact && used !== limit) throw new Error('Short GCS response')
    return out.subarray(0, used)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

const objectName = (sha: string) => `${GCS_PREFIX}/${sha.slice(0, 2)}/${sha}`
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function commercialGeneratedGcs(
  bucket: string | undefined,
  mode: 'read' | 'copy',
  io: Transport = { hostname: hostname(), ticket: readTicket, request: fetch },
): ColdVolumeFileBlobStore | null {
  if (!bucket || !COMMERCIAL_GCS_BUCKET.test(bucket) || !io.hostname || io.hostname === 'v3-dev-sg')
    return null

  const targetBucket = bucket
  async function request(
    url: URL,
    role: Role,
    length: number,
    payload?: Uint8Array,
    version?: string,
  ) {
    const authorization = await bearer(io, role, targetBucket)
    let status: number | undefined
    try {
      const response = await io.request(url, {
        method: payload ? 'POST' : 'GET',
        headers: {
          authorization,
          'accept-encoding': 'identity',
          ...(payload ? { 'content-type': 'application/octet-stream' } : {}),
        },
        ...(payload ? { body: new Uint8Array(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      const gen = response.headers.get('x-goog-generation')
      if (
        response.status !== 200 ||
        response.redirected ||
        (version && gen !== null && gen !== version) ||
        response.headers.has('content-range') ||
        (response.headers.get('content-encoding') ?? 'identity') !== 'identity'
      ) {
        await response.body?.cancel().catch(() => {})
        throw new Error('Unexpected GCS response')
      }
      return await bounded(response, length, !payload)
    } catch (cause) {
      // Preserve the proxy's outage/integrity distinction, never provider text,
      // ticket contents or response headers. No automatic retry here.
      const failure = new Error('Commercial GCS transfer failed')
      if (status !== undefined && status >= 400 && status < 600)
        throw Object.assign(failure, { status })
      if (cause instanceof Error && ['AbortError', 'TimeoutError'].includes(cause.name))
        throw Object.assign(failure, { code: 'TIMEOUT' })
      if (status === undefined || cause instanceof TypeError)
        throw Object.assign(failure, { code: 'NETWORK' })
      throw failure
    }
  }

  return {
    async storePhysicalObject(bytes, opts) {
      if (
        mode !== 'copy' ||
        bytes.byteLength <= COLD_SEAL_OVERHEAD ||
        bytes.byteLength > maxBytes ||
        !Buffer.from(bytes.subarray(0, 4)).equals(Buffer.from('OCV1'))
      )
        throw new Error('Only sealed commercial copies are allowed')
      if (opts?.objectKey !== undefined && !/^[0-9a-f]{64}$/.test(opts.objectKey))
        throw new Error('Invalid GCS object key')
      const sha256 = digest(bytes)
      const name = objectName(opts?.objectKey ?? sha256)
      const url = new URL(`/upload/storage/v1/b/${bucket}/o`, GCS_ENDPOINT)
      url.search = new URLSearchParams({
        uploadType: 'media',
        name,
        ifGenerationMatch: '0',
        fields: 'bucket,name,generation,size',
      }).toString()
      // A 412 (including a lost successful reply) is NOT a successful receipt.
      const raw = await request(url, 'writer', maxMetadata, bytes)
      try {
        const meta = JSON.parse(raw.toString('utf8'))
        const storageUri = `${GCS_REF_PREFIX}${bucket}:${meta.generation}:${sha256}`
        if (
          meta.bucket === bucket &&
          meta.name === name &&
          meta.size === String(bytes.byteLength) &&
          typeof meta.generation === 'string' &&
          parseGcsVersion(storageUri)
        )
          return { sha256, sizeBytes: bytes.byteLength, storageUri }
      } catch {
        // Server text is not an operator-safe diagnostic.
      }
      throw new Error('Invalid GCS upload response')
    },
    async readGcsGeneration(v: GcsVersion, size: number, opts) {
      if (
        v.bucket !== bucket ||
        !/^[0-9a-f]{64}$/.test(v.sha) ||
        !/^[1-9][0-9]{0,19}$/.test(v.generation) ||
        !Number.isSafeInteger(size) ||
        size <= COLD_SEAL_OVERHEAD ||
        size > maxBytes ||
        (opts?.objectKey !== undefined && !/^[0-9a-f]{64}$/.test(opts.objectKey))
      )
        throw new Error('Unexpected GCS target')
      const fetchByKey = (keyId: string) => {
        const path = encodeURIComponent(objectName(keyId))
        const url = new URL(`/storage/v1/b/${bucket}/o/${path}`, GCS_ENDPOINT)
        url.search = new URLSearchParams({ alt: 'media', generation: v.generation }).toString()
        return request(url, 'reader', size, undefined, v.generation)
      }
      const primaryKey = opts?.objectKey ?? v.sha
      try {
        return await fetchByKey(primaryKey)
      } catch (err) {
        // Backwards compatibility: historical GCS objects uploaded before HMAC naming
        // live under their ciphertext SHA-256 with the exact same pinned generation.
        if (
          opts?.objectKey &&
          opts.objectKey !== v.sha &&
          typeof (err as { status?: unknown })?.status === 'number' &&
          (err as { status: number }).status === 404
        ) {
          return await fetchByKey(v.sha)
        }
        throw err
      }
    },
    // Never handle a legacy plaintext file, or verify by an unversioned GET.
    async readPhysicalObject() {
      return null
    },
  }
}
