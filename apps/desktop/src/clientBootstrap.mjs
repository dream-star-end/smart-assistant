import { validateProfileOrigin } from './security-policy.mjs'

export const CLIENT_BOOTSTRAP_TIMEOUT_MS = 10_000
export const CLIENT_BOOTSTRAP_PROTOCOL_VERSION = 1

const VALID_UPGRADE_POLICIES = new Set(['none', 'recommended', 'required'])

function normalizeUpgradePolicy(value) {
  if (typeof value === 'string' && VALID_UPGRADE_POLICIES.has(value)) return value
  return 'none'
}

function normalizeCapabilities(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const oauthProviders = Array.isArray(src.oauthProviders)
    ? src.oauthProviders
        .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim().toLowerCase())
    : []
  return {
    billingEnabled: src.billingEnabled === true,
    oauthProviders,
    nativePkceEnabled: src.nativePkceEnabled !== false,
    desktopLocalModeEnabled: src.desktopLocalModeEnabled === true,
    mobilePushEnabled: src.mobilePushEnabled === true,
  }
}

function normalizeDesktopBlock(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (
    typeof raw.registerOrigin !== 'string' ||
    typeof raw.egressOrigin !== 'string' ||
    typeof raw.spkiPin !== 'string' ||
    typeof raw.deviceCaPem !== 'string'
  ) {
    return null
  }
  return {
    registerOrigin: raw.registerOrigin,
    egressOrigin: raw.egressOrigin,
    spkiPin: raw.spkiPin,
    deviceCaPem: raw.deviceCaPem,
    keyringFp: typeof raw.keyringFp === 'string' ? raw.keyringFp : '',
  }
}

export function normalizeClientBootstrap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const deployEnv =
    typeof raw.deployEnv === 'string' && raw.deployEnv.trim().length > 0
      ? raw.deployEnv.trim().toLowerCase()
      : 'prod'
  const instanceName =
    typeof raw.instanceName === 'string' && raw.instanceName.trim().length > 0
      ? raw.instanceName.trim()
      : ''
  const minClientVersion =
    raw.minClientVersion && typeof raw.minClientVersion === 'object' && !Array.isArray(raw.minClientVersion)
      ? {
          ...(typeof raw.minClientVersion.desktop === 'string'
            ? { desktop: raw.minClientVersion.desktop }
            : {}),
          ...(typeof raw.minClientVersion.mobile === 'string'
            ? { mobile: raw.minClientVersion.mobile }
            : {}),
          ...(typeof raw.minClientVersion.webBuildId === 'string'
            ? { webBuildId: raw.minClientVersion.webBuildId }
            : {}),
        }
      : {}
  const features =
    raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features)
      ? { ...raw.features }
      : {}
  const desktop = normalizeDesktopBlock(raw.desktop)

  return {
    protocolVersion:
      typeof raw.protocolVersion === 'number' && Number.isFinite(raw.protocolVersion)
        ? raw.protocolVersion
        : CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
    minSupportedProtocol:
      typeof raw.minSupportedProtocol === 'number' && Number.isFinite(raw.minSupportedProtocol)
        ? raw.minSupportedProtocol
        : CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
    minClientVersion,
    upgradePolicy: normalizeUpgradePolicy(raw.upgradePolicy),
    deployEnv,
    instanceName,
    features,
    capabilities: normalizeCapabilities(raw.capabilities),
    ...(desktop ? { desktop } : {}),
  }
}

/**
 * Fetch GET /api/client/bootstrap for a validated profile origin with desktop client headers.
 */
export async function fetchClientBootstrap({
  origin,
  clientVersion = '0.5.0',
  protocolVersion = CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
  fetchImpl = globalThis.fetch,
  timeoutMs = CLIENT_BOOTSTRAP_TIMEOUT_MS,
} = {}) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) {
    return { ok: false, error: 'invalid-origin' }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch-unavailable' }
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null

  try {
    const response = await fetchImpl(`${canonical}/api/client/bootstrap`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'X-OpenClaude-Client-Kind': 'desktop',
        'X-OpenClaude-Client-Version': String(clientVersion || '0.5.0'),
        'X-OpenClaude-Protocol-Version': String(protocolVersion),
      },
      signal: controller?.signal,
    })

    if (!response.ok) {
      return { ok: false, origin: canonical, status: response.status, error: `http-${response.status}` }
    }

    let raw
    try {
      raw = await response.json()
    } catch {
      return { ok: false, origin: canonical, status: response.status, error: 'invalid-json' }
    }

    const data = normalizeClientBootstrap(raw)
    if (!data) {
      return { ok: false, origin: canonical, status: response.status, error: 'invalid-payload' }
    }

    return { ok: true, origin: canonical, data }
  } catch (error) {
    const aborted = error && typeof error === 'object' && error.name === 'AbortError'
    return {
      ok: false,
      origin: canonical,
      error: aborted ? 'timeout' : error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Lightweight lazy constructor binding a validated bootstrap profile origin to the
 * `@openclaude/client-core`-backed Desktop Pending Decisions bridge.
 */
export async function createBootstrapPendingDecisionsBridge({
  profileId = 'prod',
  origin,
  clientVersion = '0.5.0',
  ...rest
} = {}) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) {
    throw new TypeError('invalid profile origin')
  }
  const { createDesktopPendingDecisionsBridge } = await import('./pendingDecisionsBridge.mjs')
  return createDesktopPendingDecisionsBridge({
    profileId,
    origin: canonical,
    clientVersion,
    ...rest,
  })
}

