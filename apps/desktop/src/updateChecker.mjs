import { validateProfileOrigin } from './security-policy.mjs'

export const UPDATE_CHECK_TIMEOUT_MS = 10_000

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: URL validation rejects control characters.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER_PATTERN.exec(value.trim())
  if (!match) return null
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ?? null,
  }
}

/**
 * Compare two semantic versions (`-1` if a < b, `0` if equal, `1` if a > b, `null` if invalid).
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease === pb.prerelease) return 0
  if (pa.prerelease === null) return 1
  if (pb.prerelease === null) return -1
  return pa.prerelease < pb.prerelease ? -1 : 1
}

export function platformKeyFor({ platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'win32') return 'win32-x64'
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  return `${platform}-${arch}`
}

export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false
  if (CONTROL_CHARACTERS.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
  } catch {
    return false
  }
}

export function selectPlatformRelease(platforms, { platform = process.platform, arch = process.arch } = {}) {
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) return null
  const key = platformKeyFor({ platform, arch })
  const entry = platforms[key]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const url = isSafeHttpsUrl(entry.url) ? entry.url : null
  const sha256 =
    typeof entry.sha256 === 'string' && SHA256_HEX_PATTERN.test(entry.sha256.trim())
      ? entry.sha256.trim().toLowerCase()
      : null
  const size =
    typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size > 0
      ? entry.size
      : null
  const fileName =
    typeof entry.fileName === 'string' && entry.fileName.trim().length > 0
      ? entry.fileName.trim()
      : null
  return {
    platformKey: key,
    url,
    fileName,
    sha256,
    size,
    signed: entry.signed === true,
  }
}

function buildPolicyFallbackResult({
  origin,
  currentVersion,
  bootstrapUpgradePolicy,
  hostUpdateRequired,
  error,
  checkedAt,
}) {
  const required = hostUpdateRequired === true || bootstrapUpgradePolicy === 'required'
  const recommended = bootstrapUpgradePolicy === 'recommended'
  if (required || recommended) {
    return {
      ok: true,
      status: required ? 'required' : 'recommended',
      origin,
      currentVersion,
      latestVersion: null,
      updateAvailable: true,
      required,
      downloadUrl: null,
      installerUrl: null,
      canDownloadInApp: false,
      releasePageUrl: null,
      fileName: null,
      sha256: null,
      size: null,
      signed: false,
      notes: '',
      publishedAt: null,
      configured: false,
      reason: hostUpdateRequired ? 'host_update_required' : `bootstrap_${bootstrapUpgradePolicy}`,
      releaseError: error || null,
      checkedAt,
    }
  }
  return {
    ok: false,
    status: 'error',
    origin,
    currentVersion,
    latestVersion: null,
    updateAvailable: false,
    required: false,
    downloadUrl: null,
    releasePageUrl: null,
    fileName: null,
    sha256: null,
    size: null,
    signed: false,
    notes: '',
    publishedAt: null,
    configured: false,
    reason: error || 'release-check-failed',
    checkedAt,
  }
}

/**
 * Check GET ${origin}/api/desktop/releases/latest, compare semver against currentVersion,
 * and combine with /api/client/bootstrap upgradePolicy and host UPDATE_REQUIRED signals.
 */
export async function checkForDesktopUpdate({
  origin,
  currentVersion = '0.5.0',
  platform = process.platform,
  arch = process.arch,
  bootstrapUpgradePolicy = 'none',
  hostUpdateRequired = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const checkedAt = new Date(now()).toISOString()
  const canonical = validateProfileOrigin(origin)
  if (!canonical) {
    return buildPolicyFallbackResult({
      origin: null,
      currentVersion,
      bootstrapUpgradePolicy,
      hostUpdateRequired,
      error: 'invalid-origin',
      checkedAt,
    })
  }
  if (typeof fetchImpl !== 'function') {
    return buildPolicyFallbackResult({
      origin: canonical,
      currentVersion,
      bootstrapUpgradePolicy,
      hostUpdateRequired,
      error: 'fetch-unavailable',
      checkedAt,
    })
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null

  let payload
  try {
    const response = await fetchImpl(`${canonical}/api/desktop/releases/latest`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'X-OpenClaude-Client-Kind': 'desktop',
        'X-OpenClaude-Client-Version': String(currentVersion || '0.5.0'),
      },
      signal: controller?.signal,
    })
    if (!response.ok) {
      return buildPolicyFallbackResult({
        origin: canonical,
        currentVersion,
        bootstrapUpgradePolicy,
        hostUpdateRequired,
        error: `http-${response.status}`,
        checkedAt,
      })
    }
    payload = await response.json()
  } catch (error) {
    const aborted = error && typeof error === 'object' && error.name === 'AbortError'
    return buildPolicyFallbackResult({
      origin: canonical,
      currentVersion,
      bootstrapUpgradePolicy,
      hostUpdateRequired,
      error: aborted ? 'timeout' : error instanceof Error ? error.message : String(error),
      checkedAt,
    })
  } finally {
    if (timer) clearTimeout(timer)
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return buildPolicyFallbackResult({
      origin: canonical,
      currentVersion,
      bootstrapUpgradePolicy,
      hostUpdateRequired,
      error: 'invalid-payload',
      checkedAt,
    })
  }

  const latestVersion =
    typeof payload.version === 'string' && parseSemver(payload.version) ? payload.version.trim() : null
  const cmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null
  const newerRelease = cmp === -1
  const required = hostUpdateRequired === true || bootstrapUpgradePolicy === 'required'
  const recommended = newerRelease || bootstrapUpgradePolicy === 'recommended'
  const status = required ? 'required' : recommended ? 'recommended' : 'up-to-date'

  const platformRelease = selectPlatformRelease(payload.platforms, { platform, arch })
  const releasePageUrl = isSafeHttpsUrl(payload.releasePageUrl) ? payload.releasePageUrl : null
  const installerUrl = platformRelease?.url ?? null
  const downloadUrl = installerUrl || releasePageUrl

  const reason = hostUpdateRequired
    ? 'host_update_required'
    : bootstrapUpgradePolicy === 'required'
      ? 'bootstrap_required'
      : newerRelease
        ? 'newer_version'
        : bootstrapUpgradePolicy === 'recommended'
          ? 'bootstrap_recommended'
          : 'up_to_date'

  return {
    ok: true,
    status,
    origin: canonical,
    currentVersion,
    latestVersion,
    updateAvailable: required || recommended,
    required,
    downloadUrl,
    installerUrl,
    canDownloadInApp: installerUrl !== null,
    releasePageUrl,
    fileName: platformRelease?.fileName ?? null,
    sha256: platformRelease?.sha256 ?? null,
    size: platformRelease?.size ?? null,
    signed: platformRelease?.signed === true,
    notes: typeof payload.notes === 'string' ? payload.notes.slice(0, 1000) : '',
    publishedAt: typeof payload.publishedAt === 'string' ? payload.publishedAt : null,
    configured: payload.configured === true,
    reason,
    checkedAt,
  }
}
