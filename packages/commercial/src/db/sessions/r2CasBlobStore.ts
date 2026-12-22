import { createHash, createHmac } from 'node:crypto'
import { type TapeColdBlobStore, readLocalCasObjectBySha256 } from '../tapePayloadCodec.js'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const DEFAULT_R2_REGION = 'auto'
const DEFAULT_MAX_BLOB_BYTES = 256 * 1024 * 1024
export const DEFAULT_R2_FETCH_TIMEOUT_MS = 30_000 // limit-registered: r2-cas-fetch-timeout-ms
const S3_SERVICE = 's3'
const AWS4_ALGORITHM = 'AWS4-HMAC-SHA256'
const AWS4_TERMINATOR = 'aws4_request'

export interface R2CasBlobStoreConfig {
  readonly endpoint: string
  readonly bucket: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly region?: string
  readonly prefix?: string
  readonly maxBlobBytes?: number
  readonly fetchTimeoutMs?: number
  readonly localFallbackDir?: string
}

export interface R2CasBlobStoreOptions extends R2CasBlobStoreConfig {
  readonly fetchFn?: typeof globalThis.fetch
  readonly now?: () => Date
  readonly localFallbackReader?: (sha256: string) => Promise<Buffer | null> | Buffer | null
}

export interface R2SigV4SignInput {
  readonly method: 'GET' | 'PUT' | 'HEAD'
  readonly url: URL
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly payloadSha256: string
  readonly now: Date
  readonly extraHeaders?: Readonly<Record<string, string>>
}

export interface R2SigV4SignedRequest {
  readonly url: string
  readonly method: 'GET' | 'PUT' | 'HEAD'
  readonly headers: Record<string, string>
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly credentialScope: string
  readonly signedHeaders: string
  readonly signature: string
  readonly amzDate: string
}

export interface R2HeadObjectResult {
  readonly exists: boolean
  readonly sizeBytes?: number
  readonly etag?: string
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Uint8Array | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString()
  if (Number.isNaN(date.getTime())) {
    throw new Error('[r2CasBlobStore] invalid signing timestamp')
  }
  const compact = iso.replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: compact,
    dateStamp: compact.slice(0, 8),
  }
}

function canonicalizeUriPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  return pathname
    .split('/')
    .map((segment) => {
      if (segment.length === 0) return ''
      try {
        return encodeRfc3986(decodeURIComponent(segment))
      } catch {
        return encodeRfc3986(segment)
      }
    })
    .join('/')
}

function canonicalizeQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = []
  searchParams.forEach((val, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(val)])
  })
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

function normalizeHeaderValue(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ')
}

function deriveSigV4SigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  return hmacSha256(kService, AWS4_TERMINATOR)
}

/**
 * Pure AWS Signature Version 4 (`AWS4-HMAC-SHA256`) request signer for S3/R2-compatible
 * object storage endpoints using Node built-in `node:crypto`.
 */
export function buildR2SigV4SignedRequest(input: R2SigV4SignInput): R2SigV4SignedRequest {
  if (!SHA256_HEX_RE.test(input.payloadSha256)) {
    throw new Error('[r2CasBlobStore] SigV4 payloadSha256 must be 64-char lowercase hex')
  }
  const { amzDate, dateStamp } = formatAmzDate(input.now)
  const headerMap = new Map<string, string>()

  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      headerMap.set(k.toLowerCase(), normalizeHeaderValue(v))
    }
  }
  headerMap.set('host', input.url.host.toLowerCase())
  headerMap.set('x-amz-content-sha256', input.payloadSha256)
  headerMap.set('x-amz-date', amzDate)

  const sortedHeaderNames = [...headerMap.keys()].sort()
  const canonicalHeaders = sortedHeaderNames
    .map((name) => `${name}:${headerMap.get(name)!}\n`)
    .join('')
  const signedHeaders = sortedHeaderNames.join(';')

  const canonicalUri = canonicalizeUriPath(input.url.pathname)
  const canonicalQuery = canonicalizeQueryString(input.url.searchParams)
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    input.payloadSha256,
  ].join('\n')

  const credentialScope = `${dateStamp}/${input.region}/${S3_SERVICE}/${AWS4_TERMINATOR}`
  const stringToSign = [AWS4_ALGORITHM, amzDate, credentialScope, sha256Hex(canonicalRequest)].join(
    '\n',
  )

  const signingKey = deriveSigV4SigningKey(
    input.secretAccessKey,
    dateStamp,
    input.region,
    S3_SERVICE,
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  const authorization = `${AWS4_ALGORITHM} Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const headers: Record<string, string> = {}
  for (const name of sortedHeaderNames) {
    if (name === 'host') continue
    headers[name] = headerMap.get(name)!
  }
  headers.authorization = authorization

  return {
    url: input.url.toString(),
    method: input.method,
    headers,
    canonicalRequest,
    stringToSign,
    credentialScope,
    signedHeaders,
    signature,
    amzDate,
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return ''
  const cleaned = prefix.trim().replace(/^\/+|\/+$/g, '')
  if (cleaned.includes('..') || hasControlChar(cleaned)) {
    throw new Error('[r2CasBlobStore] invalid R2 object key prefix')
  }
  return cleaned
}

function validateNonEmptyField(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? ''
  if (!trimmed || hasControlChar(trimmed)) {
    throw new Error(`[r2CasBlobStore] missing or invalid ${name}`)
  }
  return trimmed
}

/**
 * Resolve R2 CAS blob store configuration from an environment dictionary.
 * Returns `null` when no R2 env vars are set; throws fail-closed if partially configured.
 */
export function resolveR2CasBlobStoreConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): R2CasBlobStoreConfig | null {
  const endpoint = env.COMMERCIAL_TAPE_COLD_R2_ENDPOINT?.trim()
  const bucket = env.COMMERCIAL_TAPE_COLD_R2_BUCKET?.trim()
  const accessKeyId = env.COMMERCIAL_TAPE_COLD_R2_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.COMMERCIAL_TAPE_COLD_R2_SECRET_ACCESS_KEY?.trim()
  const anyConfigured = Boolean(endpoint || bucket || accessKeyId || secretAccessKey)
  if (!anyConfigured) return null

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      '[r2CasBlobStore] incomplete COMMERCIAL_TAPE_COLD_R2_* configuration: ENDPOINT, BUCKET, ACCESS_KEY_ID, and SECRET_ACCESS_KEY are all required',
    )
  }

  const region = env.COMMERCIAL_TAPE_COLD_R2_REGION?.trim() || DEFAULT_R2_REGION
  const prefix = env.COMMERCIAL_TAPE_COLD_R2_PREFIX?.trim()
  const localFallbackDir = env.COMMERCIAL_TAPE_COLD_CAS_DIR?.trim()
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    ...(prefix ? { prefix } : {}),
    ...(localFallbackDir ? { localFallbackDir } : {}),
  }
}

/**
 * S3 / Cloudflare R2 Content-Addressed Blob Store matching `TapeColdBlobStore`
 * (`LocalCasArtifactBlobStore.storePhysicalObject` + `readPhysicalObject` contract).
 */
export class R2CasBlobStore implements TapeColdBlobStore {
  private readonly endpointUrl: URL
  private readonly basePath: string
  private readonly bucket: string
  private readonly accessKeyId: string
  private readonly secretAccessKey: string
  private readonly region: string
  private readonly prefix: string
  private readonly maxBlobBytes: number
  private readonly fetchTimeoutMs: number
  private readonly fetchFn: typeof globalThis.fetch
  private readonly now: () => Date
  private readonly localFallbackDir: string | null
  private readonly localFallbackReader:
    | ((sha256: string) => Promise<Buffer | null> | Buffer | null)
    | null

  constructor(options: R2CasBlobStoreOptions) {
    const endpointRaw = validateNonEmptyField(options.endpoint, 'endpoint')
    let parsed: URL
    try {
      parsed = new URL(endpointRaw)
    } catch {
      throw new Error(`[r2CasBlobStore] invalid R2 endpoint URL: ${endpointRaw}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`[r2CasBlobStore] unsupported R2 endpoint protocol: ${parsed.protocol}`)
    }
    if (parsed.search || parsed.hash) {
      throw new Error('[r2CasBlobStore] R2 endpoint URL must not include query string or hash')
    }
    this.endpointUrl = new URL(parsed.origin)
    this.basePath = parsed.pathname.replace(/\/+$/g, '')
    this.bucket = validateNonEmptyField(options.bucket, 'bucket')
    if (this.bucket.includes('/')) {
      throw new Error('[r2CasBlobStore] bucket name must not contain "/"')
    }
    this.accessKeyId = validateNonEmptyField(options.accessKeyId, 'accessKeyId')
    this.secretAccessKey = validateNonEmptyField(options.secretAccessKey, 'secretAccessKey')
    this.region = options.region?.trim() || DEFAULT_R2_REGION
    this.prefix = normalizePrefix(options.prefix)
    const maxBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error('[r2CasBlobStore] invalid maxBlobBytes')
    }
    this.maxBlobBytes = maxBytes
    const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_R2_FETCH_TIMEOUT_MS
    if (!Number.isSafeInteger(fetchTimeoutMs) || fetchTimeoutMs <= 0) {
      throw new Error('[r2CasBlobStore] invalid fetchTimeoutMs')
    }
    this.fetchTimeoutMs = fetchTimeoutMs
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    if (typeof this.fetchFn !== 'function') {
      throw new Error('[r2CasBlobStore] global fetch is unavailable')
    }
    this.now = options.now ?? (() => new Date())
    const rawFallbackDir = options.localFallbackDir?.trim() ?? ''
    if (rawFallbackDir && hasControlChar(rawFallbackDir)) {
      throw new Error('[r2CasBlobStore] invalid localFallbackDir')
    }
    this.localFallbackDir = rawFallbackDir || null
    this.localFallbackReader =
      options.localFallbackReader ??
      (this.localFallbackDir
        ? (sha256: string) => readLocalCasObjectBySha256(this.localFallbackDir!, sha256)
        : null)
  }

  buildObjectKey(sha256: string): string {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new Error(`[r2CasBlobStore] invalid CAS sha256: ${sha256}`)
    }
    const rel = `objects/${sha256.slice(0, 2)}/${sha256}`
    return this.prefix ? `${this.prefix}/${rel}` : rel
  }

  private buildObjectUrl(sha256: string): URL {
    const key = this.buildObjectKey(sha256)
    const encodedBucket = encodeRfc3986(this.bucket)
    const encodedKey = key
      .split('/')
      .map((seg) => encodeRfc3986(seg))
      .join('/')
    const fullPath = `${this.basePath}/${encodedBucket}/${encodedKey}`
    return new URL(fullPath, this.endpointUrl)
  }

  async headPhysicalObject(sha256: string): Promise<R2HeadObjectResult> {
    const url = this.buildObjectUrl(sha256)
    const signed = buildR2SigV4SignedRequest({
      method: 'HEAD',
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      payloadSha256: EMPTY_PAYLOAD_SHA256,
      now: this.now(),
    })
    const res = await this.fetchFn(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    })
    if (res.status === 404) {
      return { exists: false }
    }
    if (!res.ok) {
      throw new Error(`[r2CasBlobStore] HEAD failed for ${sha256} with HTTP ${res.status}`)
    }
    const rawLen = res.headers.get('content-length')
    const parsedLen = rawLen !== null && rawLen.trim() !== '' ? Number(rawLen) : undefined
    const sizeBytes =
      parsedLen !== undefined && Number.isSafeInteger(parsedLen) && parsedLen >= 0
        ? parsedLen
        : undefined
    const etag = res.headers.get('etag') ?? undefined
    return {
      exists: true,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(etag !== undefined ? { etag } : {}),
    }
  }

  async storePhysicalObject(bytes: Uint8Array): Promise<{
    readonly sha256: string
    readonly sizeBytes: number
    readonly storageUri: string
  }> {
    if (!(bytes instanceof Uint8Array)) {
      throw new Error('[r2CasBlobStore] bytes must be a Uint8Array')
    }
    if (bytes.byteLength > this.maxBlobBytes) {
      throw new Error(
        `[r2CasBlobStore] blob size ${bytes.byteLength} exceeds maxBlobBytes ${this.maxBlobBytes}`,
      )
    }
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    const sha256 = sha256Hex(buf)
    const head = await this.headPhysicalObject(sha256)
    if (!head.exists || (head.sizeBytes !== undefined && head.sizeBytes !== buf.byteLength)) {
      const url = this.buildObjectUrl(sha256)
      const signed = buildR2SigV4SignedRequest({
        method: 'PUT',
        url,
        region: this.region,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        payloadSha256: sha256,
        now: this.now(),
        extraHeaders: {
          'content-type': 'application/octet-stream',
          'content-length': String(buf.byteLength),
        },
      })
      const res = await this.fetchFn(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: new Uint8Array(buf),
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        throw new Error(
          `[r2CasBlobStore] PUT failed for ${sha256} with HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
        )
      }
    }
    return Object.freeze({
      sha256,
      sizeBytes: buf.byteLength,
      storageUri: `cas://sha256/${sha256}`,
    })
  }

  private async readVerifiedLocalFallback(sha256: string): Promise<Buffer | null> {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new Error(`[r2CasBlobStore] invalid CAS sha256: ${sha256}`)
    }
    if (!this.localFallbackReader) return null
    const local = await this.localFallbackReader(sha256)
    if (local === null) return null
    const buf = Buffer.isBuffer(local) ? local : Buffer.from(local)
    const actualSha256 = sha256Hex(buf)
    if (actualSha256 !== sha256) {
      throw new Error(
        `[r2CasBlobStore] local fallback CAS object SHA-256 integrity mismatch for ${sha256} (got ${actualSha256})`,
      )
    }
    return buf
  }

  async hasRemoteObjectOnly(sha256: string): Promise<boolean> {
    const head = await this.headPhysicalObject(sha256)
    return head.exists
  }

  async hasPhysicalObject(sha256: string): Promise<boolean> {
    if (await this.hasRemoteObjectOnly(sha256)) return true
    const local = await this.readVerifiedLocalFallback(sha256)
    return local !== null
  }

  async has(sha256: string): Promise<boolean> {
    return this.hasPhysicalObject(sha256)
  }

  /**
   * Direct R2 GET + SHA-256 verification with ZERO local CAS fallback (OCV5-1185 B3).
   * Used by `tapeColdArchiver` post-write verification so a missing/404 remote object
   * can never be masked by a same-digest pre-existing local file before clearing PG hot payload.
   */
  async readRemoteObjectOnly(sha256: string): Promise<Buffer | null> {
    const url = this.buildObjectUrl(sha256)
    const signed = buildR2SigV4SignedRequest({
      method: 'GET',
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      payloadSha256: EMPTY_PAYLOAD_SHA256,
      now: this.now(),
    })
    const res = await this.fetchFn(signed.url, {
      method: 'GET',
      headers: signed.headers,
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    })
    if (res.status === 404) {
      return null
    }
    if (!res.ok) {
      throw new Error(`[r2CasBlobStore] GET failed for ${sha256} with HTTP ${res.status}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    const actualSha256 = sha256Hex(buf)
    if (actualSha256 !== sha256) {
      throw new Error(
        `[r2CasBlobStore] CAS object SHA-256 integrity mismatch for ${sha256} (got ${actualSha256})`,
      )
    }
    return buf
  }

  async verifyTargetPhysicalObject(sha256: string): Promise<Buffer | null> {
    return this.readRemoteObjectOnly(sha256)
  }

  createWriteOnlyVerifyAdapter(): {
    storePhysicalObject(bytes: Uint8Array): Promise<{
      readonly sha256: string
      readonly sizeBytes: number
      readonly storageUri: string
    }>
    readPhysicalObject(sha256: string): Promise<Buffer | null>
    verifyTargetPhysicalObject(sha256: string): Promise<Buffer | null>
  } {
    return {
      storePhysicalObject: (bytes) => this.storePhysicalObject(bytes),
      readPhysicalObject: (sha256) => this.readRemoteObjectOnly(sha256),
      verifyTargetPhysicalObject: (sha256) => this.readRemoteObjectOnly(sha256),
    }
  }

  async readPhysicalObject(sha256: string): Promise<Buffer | null> {
    const remote = await this.readRemoteObjectOnly(sha256)
    if (remote !== null) return remote
    return this.readVerifiedLocalFallback(sha256)
  }

  async get(sha256: string): Promise<Buffer | null> {
    return this.readPhysicalObject(sha256)
  }
}

export function createR2CasBlobStoreFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides?: Pick<
    R2CasBlobStoreOptions,
    'fetchFn' | 'now' | 'maxBlobBytes' | 'fetchTimeoutMs' | 'localFallbackDir' | 'localFallbackReader'
  >,
): R2CasBlobStore | null {
  const cfg = resolveR2CasBlobStoreConfigFromEnv(env)
  if (!cfg) return null
  return new R2CasBlobStore({ ...cfg, ...overrides })
}
