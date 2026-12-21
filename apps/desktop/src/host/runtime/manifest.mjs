import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MANIFEST_VERSION = 1
const SHA256_RE = /^[0-9a-f]{64}$/i
const SUPPORTED_OS = new Set(['windows', 'linux', 'darwin'])
const SUPPORTED_ARCH = new Set(['x64', 'arm64'])
const AUTHORITY_KEY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

/**
 * Validate and canonicalize the public model-authority keyring received from
 * the authenticated desktop control plane.  The keyring contains public
 * Ed25519 keys only; nevertheless, malformed or mismatched values must fail
 * closed before they reach the gateway child environment.
 */
export function normalizeAuthorityKeyring(raw) {
  if (raw == null || raw === '') return ''
  if (typeof raw !== 'string' || raw.length > 32 * 1024) {
    throw new ManifestError('INVALID_AUTHORITY_KEYRING', 'authority keyring must be a short string')
  }
  const entries = []
  for (const item of raw.split(',')) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0) throw new ManifestError('INVALID_AUTHORITY_KEYRING', 'authority keyring entry malformed')
    const keyId = trimmed.slice(0, sep)
    const encoded = trimmed.slice(sep + 1)
    if (!AUTHORITY_KEY_ID_RE.test(keyId) || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new ManifestError('INVALID_AUTHORITY_KEYRING', 'authority keyring entry malformed')
    }
    const key = Buffer.from(encoded, 'base64url')
    if (key.length !== 32) throw new ManifestError('INVALID_AUTHORITY_KEYRING', 'authority keyring key length invalid')
    entries.push(`${keyId}:${encoded}`)
  }
  if (entries.length === 0) return ''
  return entries.sort().join(',')
}

export function authorityKeyringFingerprint(raw) {
  const canonical = normalizeAuthorityKeyring(raw)
  if (!canonical) return ''
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export function assertAuthorityKeyringFingerprint(raw, fingerprint) {
  const canonical = normalizeAuthorityKeyring(raw)
  const expected = typeof fingerprint === 'string' ? fingerprint.trim() : ''
  if (canonical && expected && authorityKeyringFingerprint(canonical) !== expected) {
    throw new ManifestError('AUTHORITY_KEYRING_MISMATCH', 'authority keyring fingerprint mismatch')
  }
  return canonical
}

export class ManifestError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ManifestError'
    this.code = code
  }
}

export function defaultBakeManifestPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime-manifest.json')
}

function parseArtifact(raw, index) {
  if (!raw || typeof raw !== 'object') {
    throw new ManifestError('INVALID_ARTIFACT', `artifacts[${index}] must be an object`)
  }
  if (raw.engine && raw.engine !== 'ccb') {
    throw new ManifestError('ENGINE_NOT_CCB', `artifacts[${index}] engine must be ccb`)
  }
  if (!SUPPORTED_OS.has(raw.os)) {
    throw new ManifestError('OS_ARCH_MISMATCH', `artifacts[${index}] os=${raw.os} is not supported`)
  }
  if (!SUPPORTED_ARCH.has(raw.arch)) {
    throw new ManifestError('OS_ARCH_MISMATCH', `artifacts[${index}] arch=${raw.arch} is not supported`)
  }
  if (typeof raw.url !== 'string' || !raw.url.startsWith('https://')) {
    throw new ManifestError('NON_HTTPS_URL', `artifacts[${index}] url must be https`)
  }
  if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) {
    throw new ManifestError('INVALID_SHA256', `artifacts[${index}] sha256 must be 64 hex`)
  }
  return {
    os: raw.os,
    arch: raw.arch,
    url: raw.url,
    sha256: raw.sha256.toLowerCase(),
    size: typeof raw.size === 'number' ? raw.size : undefined,
    version: typeof raw.version === 'string' ? raw.version : undefined,
    entry: typeof raw.entry === 'string' && raw.entry.trim() ? raw.entry.trim() : undefined,
  }
}

export function publicOriginFromHttpsUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new ManifestError('NON_HTTPS_URL', 'url must be https')
  }
  if (parsed.protocol !== 'https:') {
    throw new ManifestError('NON_HTTPS_URL', 'url must be https')
  }
  return parsed.origin
}

export function assertArtifactsSharePublicOrigin(artifacts, publicOrigin) {
  const expected = publicOriginFromHttpsUrl(publicOrigin)
  for (const [index, item] of artifacts.entries()) {
    const origin = publicOriginFromHttpsUrl(item.url)
    if (origin !== expected) {
      throw new ManifestError('ORIGIN_MISMATCH', `artifacts[${index}] origin ${origin} != ${expected}`)
    }
  }
  return expected
}

export function parseRuntimeManifest(raw, { expectedOs, expectedArch } = {}) {
  const doc = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ManifestError('INVALID_MANIFEST', 'manifest must be an object')
  }
  if (doc.v !== MANIFEST_VERSION) {
    throw new ManifestError('INVALID_MANIFEST', `unsupported manifest v=${doc.v}`)
  }
  if (doc.engine !== 'ccb') {
    throw new ManifestError('ENGINE_NOT_CCB', 'engine must be ccb')
  }
  if (!Array.isArray(doc.artifacts) || doc.artifacts.length === 0) {
    throw new ManifestError('INVALID_MANIFEST', 'artifacts required')
  }
  const artifacts = doc.artifacts.map((item, i) => parseArtifact(item, i))
  const os = expectedOs || process.platform
  const arch = expectedArch || process.arch
  const mappedOs = os === 'win32' ? 'windows' : os
  const selected = artifacts.find((item) => item.os === mappedOs && item.arch === arch)
  if (!selected) {
    throw new ManifestError('OS_ARCH_MISMATCH', `no ccb artifact for ${mappedOs}/${arch}`)
  }
  assertArtifactsSharePublicOrigin(artifacts, artifacts[0].url)
  const authority_keyring = assertAuthorityKeyringFingerprint(doc.authority_keyring, doc.keyring_fp)
  return {
    v: doc.v,
    engine: doc.engine,
    min_version: typeof doc.min_version === 'string' ? doc.min_version : '',
    keyring_fp: typeof doc.keyring_fp === 'string' ? doc.keyring_fp : '',
    ...(authority_keyring ? { authority_keyring } : {}),
    artifacts,
    selected,
  }
}

export function overlayArtifact(manifest, overlay = {}) {
  const selected = { ...manifest.selected }
  if (overlay.url != null) {
    if (typeof overlay.url !== 'string' || !overlay.url.startsWith('https://')) {
      throw new ManifestError('NON_HTTPS_URL', 'overlay url must be https')
    }
    selected.url = overlay.url
  }
  if (overlay.sha256 != null) {
    if (typeof overlay.sha256 !== 'string' || !SHA256_RE.test(overlay.sha256)) {
      throw new ManifestError('INVALID_SHA256', 'overlay sha256 must be 64 hex')
    }
    selected.sha256 = overlay.sha256.toLowerCase()
  }
  return { ...manifest, selected }
}

export function applyManifestEnvOverlay(manifest, env = process.env) {
  return overlayArtifact(manifest, {
    ...(env.OC_RUNTIME_ARTIFACT_URL ? { url: env.OC_RUNTIME_ARTIFACT_URL } : {}),
    ...(env.OC_RUNTIME_ARTIFACT_SHA256 ? { sha256: env.OC_RUNTIME_ARTIFACT_SHA256 } : {}),
  })
}

export function loadRuntimeManifest(filePath = defaultBakeManifestPath(), opts = {}) {
  const raw = readFileSync(filePath, 'utf8')
  const parsed = parseRuntimeManifest(raw, opts)
  return applyManifestEnvOverlay(parsed, opts.env || process.env)
}

export function isPlaceholderArtifact(artifact) {
  if (!artifact || typeof artifact.url !== 'string') return true
  try {
    const hostname = new URL(artifact.url).hostname
    if (hostname === 'example.invalid' || hostname.endsWith('.invalid')) return true
  } catch {
    return true
  }
  return artifact.sha256 === '0'.repeat(64)
}

export function isPlaceholderManifest(manifest) {
  return !manifest?.selected || isPlaceholderArtifact(manifest.selected)
}

export function extraArtifactOriginsFromEnv(env = process.env) {
  const raw = env.OPENCLAUDE_DESKTOP_ARTIFACT_ORIGINS || ''
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function artifactOriginAllowed(url, { publicOrigin, masterHttps, extraOrigins = [] } = {}) {
  const origin = publicOriginFromHttpsUrl(url)
  const allowed = new Set()
  for (const candidate of [publicOrigin, masterHttps, ...extraOrigins]) {
    if (!candidate) continue
    try {
      allowed.add(publicOriginFromHttpsUrl(candidate))
    } catch {
      /* skip malformed allowlist entries */
    }
  }
  return allowed.has(origin)
}

export async function fetchRemoteRuntimeManifest({
  url,
  accessToken,
  fetchImpl = globalThis.fetch,
  expectedOs,
  expectedArch,
  publicOrigin,
  masterHttps,
  extraOrigins,
  env = process.env,
} = {}) {
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new ManifestError('NON_HTTPS_URL', 'runtime_manifest_url must be https')
  }
  const headers = { accept: 'application/json' }
  if (typeof accessToken === 'string' && accessToken) {
    headers.authorization = `Bearer ${accessToken}`
  }
  const response = await fetchImpl(url, { method: 'GET', headers })
  if (!response.ok) {
    throw new ManifestError('REMOTE_MANIFEST_HTTP', `runtime-manifest HTTP ${response.status}`)
  }
  const text = await response.text()
  const parsed = parseRuntimeManifest(text, { expectedOs, expectedArch })
  const extras = extraOrigins || extraArtifactOriginsFromEnv(env)
  if (!artifactOriginAllowed(parsed.selected.url, { publicOrigin, masterHttps, extraOrigins: extras })) {
    throw new ManifestError('ORIGIN_NOT_ALLOWED', 'artifact origin is not on the allowlist')
  }
  return applyManifestEnvOverlay(parsed, env)
}

export function shouldDownloadRuntimeArtifact(manifest) {
  return Boolean(manifest?.available) && !isPlaceholderManifest(manifest)
}

export async function resolveRuntimeManifest(opts = {}) {
  const bakePath = opts.bakePath || defaultBakeManifestPath()
  let bake = null
  let bakeError = null
  try {
    bake = loadRuntimeManifest(bakePath, opts)
  } catch (error) {
    bakeError = error
  }

  if (opts.remoteUrl) {
    try {
      const remote = await fetchRemoteRuntimeManifest({ url: opts.remoteUrl, ...opts })
      return {
        ...remote,
        source: 'remote',
        available: !isPlaceholderManifest(remote),
      }
    } catch (error) {
      if (bake) {
        return {
          ...bake,
          source: 'bake',
          available: !isPlaceholderManifest(bake),
          reason: isPlaceholderManifest(bake) ? 'placeholder-bake' : undefined,
          remoteError: error.code || error.message,
        }
      }
      throw error
    }
  }

  if (!bake) {
    throw bakeError || new ManifestError('INVALID_MANIFEST', 'bake manifest missing')
  }
  return {
    ...bake,
    source: 'bake',
    available: !isPlaceholderManifest(bake),
    reason: isPlaceholderManifest(bake) ? 'placeholder-bake' : undefined,
  }
}
