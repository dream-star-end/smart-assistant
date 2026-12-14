/**
 * Unified anonymous `GET /api/client/bootstrap` endpoint (OCV5-1169 / V5 single-trunk Phase 5C).
 *
 * Consolidates protocol/version negotiation, `deployEnv` (`prod|dogfood|staging`, sourced from
 * `assertFlavorIdentity` / `resolveDeployEnv` instead of legacy `isSelfhost`), `serverFeatures`,
 * instance `capabilities`, and optional `desktop` local-tunnel bootstrap material.
 *
 * Legacy `GET /api/desktop/bootstrap` and `GET /api/features` remain 100% unchanged.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ClientBootstrapResponseSchema } from '@openclaude/protocol'
import {
  CLIENT_BOOTSTRAP_HEADERS,
  CLIENT_BOOTSTRAP_MIN_SUPPORTED_PROTOCOL,
  CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
  type ClientBootstrapResponse,
  type ClientDesktopBootstrapBlock,
  type ClientDeployEnv,
  type ClientKind,
  type ClientMinVersionSpec,
  type ClientOAuthProvider,
  type ClientUpgradePolicy,
  isClientKind,
} from '@openclaude/protocol/bootstrapTypes'
import type { ServerFeatures } from '@openclaude/protocol/serverFeatures'
import { readGithubConfig } from '../auth/github.js'
import { readLinuxdoConfig } from '../auth/linuxdo.js'
import { configRegistry } from '../configRegistry/index.js'
import { loadDesktopOriginMaterialIfPresent, originSpkiPinBase64 } from '../desktop/deviceCa.js'
import { getDesktopFlagSnapshot } from '../desktop/flags.js'
import {
  formatDesktopHostForUrl,
  readDesktopMinAppVersion,
  readDesktopPublicEgressPort,
  readDesktopPublicHost,
  readDesktopPublicTlsPort,
} from '../desktop/publicHost.js'
import {
  type FlavorIdentity,
  assertFlavorIdentity,
  resolveDeployEnv,
} from '../flavor/assertFlavor.js'
import type { RateLimitConfig } from '../middleware/rateLimit.js'
import { isAnyMainPaymentConfigured } from '../payment/gateway.js'
import { contractPayload } from './contractValidator.js'
import { liveKeyringFp } from './desktopBootstrap.js'
import { type CommercialHttpDeps, type RequestContext, enforceRateLimit } from './handlers.js'
import { sendJson } from './util.js'

export const CLIENT_BOOTSTRAP_RATE_LIMIT: RateLimitConfig = {
  scope: 'client_bootstrap',
  windowSeconds: 60,
  max: 120,
}

export interface ClientBootstrapHeadersParsed {
  /** Normalized client kind (defaults to `'web'` when header is absent/unknown). */
  clientKind: ClientKind
  /** Explicit header kind if recognized, or `null` when absent/unknown. */
  explicitClientKind: ClientKind | null
  clientVersion: string | null
  protocolVersion: number | null
}

export interface ClientBootstrapOverrides {
  flavorIdentity?: FlavorIdentity
  deployEnv?: ClientDeployEnv
  instanceName?: string
  protocolVersion?: number
  minSupportedProtocol?: number
  minClientVersion?: ClientMinVersionSpec
  recommendedClientVersion?: Partial<Record<'desktop' | 'mobile', string>>
  features?: ServerFeatures
  billingEnabled?: boolean
  oauthProviders?: ClientOAuthProvider[]
  nativePkceEnabled?: boolean
  mobilePushEnabled?: boolean
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  }
}

/** Compare two semantic versions (`-1` if a < b, `0` if equal, `1` if a > b, `null` if invalid). */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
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

function firstHeaderValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function parseClientBootstrapHeaders(req: IncomingMessage): ClientBootstrapHeadersParsed {
  const rawKind = firstHeaderValue(req, CLIENT_BOOTSTRAP_HEADERS.clientKind)?.toLowerCase() ?? null
  const explicitClientKind = isClientKind(rawKind) ? rawKind : null
  const clientKind: ClientKind = explicitClientKind ?? 'web'
  const clientVersion = firstHeaderValue(req, CLIENT_BOOTSTRAP_HEADERS.clientVersion)
  const rawProto = firstHeaderValue(req, CLIENT_BOOTSTRAP_HEADERS.protocolVersion)
  let protocolVersion: number | null = null
  if (rawProto && /^\d+$/.test(rawProto)) {
    const parsed = Number(rawProto)
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      protocolVersion = parsed
    }
  }
  return {
    clientKind,
    explicitClientKind,
    clientVersion,
    protocolVersion,
  }
}

export function computeClientUpgradePolicy(input: {
  clientKind: ClientKind
  clientVersion: string | null
  clientProtocolVersion: number | null
  protocolVersion: number
  minSupportedProtocol: number
  minClientVersion: ClientMinVersionSpec
  recommendedClientVersion?: Partial<Record<'desktop' | 'mobile', string>>
}): ClientUpgradePolicy {
  // 1. Protocol floor check (hard gate)
  if (
    input.clientProtocolVersion !== null &&
    input.clientProtocolVersion < input.minSupportedProtocol
  ) {
    return 'required'
  }

  // 2. Native client minimum / recommended semver gates
  if (input.clientKind === 'desktop' && input.clientVersion) {
    if (input.minClientVersion.desktop) {
      const cmp = compareSemver(input.clientVersion, input.minClientVersion.desktop)
      if (cmp !== null && cmp < 0) return 'required'
    }
    if (input.recommendedClientVersion?.desktop) {
      const cmp = compareSemver(input.clientVersion, input.recommendedClientVersion.desktop)
      if (cmp !== null && cmp < 0) return 'recommended'
    }
  } else if (input.clientKind === 'mobile' && input.clientVersion) {
    if (input.minClientVersion.mobile) {
      const cmp = compareSemver(input.clientVersion, input.minClientVersion.mobile)
      if (cmp !== null && cmp < 0) return 'required'
    }
    if (input.recommendedClientVersion?.mobile) {
      const cmp = compareSemver(input.clientVersion, input.recommendedClientVersion.mobile)
      if (cmp !== null && cmp < 0) return 'recommended'
    }
  } else if (
    input.clientKind === 'web' &&
    input.clientVersion &&
    input.minClientVersion.webBuildId &&
    input.clientVersion !== input.minClientVersion.webBuildId
  ) {
    return 'recommended'
  }

  // 3. Soft protocol upgrade recommendation when client is within [minSupportedProtocol, protocolVersion)
  if (input.clientProtocolVersion !== null && input.clientProtocolVersion < input.protocolVersion) {
    return 'recommended'
  }

  return 'none'
}

export function resolveClientDeployEnv(opts?: {
  flavorIdentity?: FlavorIdentity
  deployEnv?: ClientDeployEnv
}): ClientDeployEnv {
  if (opts?.deployEnv) return opts.deployEnv
  try {
    const identity = opts?.flavorIdentity ?? assertFlavorIdentity()
    const resolved = resolveDeployEnv(identity)
    if (resolved === 'dogfood' || resolved === 'prod') {
      return resolved
    }
  } catch {
    // Non-fatal in local/test/staging environments where flavor manifest is absent or mismatched.
  }
  const instanceId = String(configRegistry.get<string | undefined>('OC_INSTANCE_ID') ?? '')
    .trim()
    .toLowerCase()
  if (instanceId.includes('staging')) return 'staging'
  if (instanceId.includes('dogfood')) return 'dogfood'
  return 'prod'
}

function defaultInstanceNameFor(deployEnv: ClientDeployEnv): string {
  if (deployEnv === 'dogfood') return 'Clarvy Dogfood'
  if (deployEnv === 'staging') return 'Clarvy Staging'
  return 'Clarvy'
}

function readBootstrapServerFeatures(): ServerFeatures {
  return {
    chips: configRegistry.get<boolean>('feature_chips') === true,
    recipeSchedule: configRegistry.get<boolean>('feature_recipe_schedule') === true,
    unfiledSuggest: configRegistry.get<boolean>('feature_unfiled_suggest') === true,
    timelineShadow: configRegistry.get<boolean>('feature_timeline_shadow') === true,
    taskboard: configRegistry.get<boolean>('feature_taskboard') === true,
    filecardSniff: configRegistry.get<boolean>('feature_filecard_sniff') === true,
  }
}

function detectConfiguredOAuthProviders(): ClientOAuthProvider[] {
  const providers: ClientOAuthProvider[] = []
  try {
    readLinuxdoConfig()
    providers.push('linuxdo')
  } catch {
    /* linuxdo OAuth not configured */
  }
  try {
    readGithubConfig()
    providers.push('github')
  } catch {
    /* github OAuth not configured */
  }
  return providers
}

async function resolveDesktopBootstrapBlockIfReady(): Promise<ClientDesktopBootstrapBlock | undefined> {
  const host = readDesktopPublicHost()
  if (!host) return undefined
  const material = await loadDesktopOriginMaterialIfPresent()
  if (!material) return undefined
  const hostUrl = formatDesktopHostForUrl(host)
  const masterPort = readDesktopPublicTlsPort()
  const egressPort = readDesktopPublicEgressPort()
  const spkiPin = await originSpkiPinBase64(material.certPem)
  return {
    registerOrigin: `https://${hostUrl}:${masterPort}`,
    egressOrigin: `https://${hostUrl}:${egressPort}`,
    spkiPin,
    deviceCaPem: `${material.caCertPem.trim()}\n`,
    keyringFp: liveKeyringFp(),
    deepLinkScheme: 'openclaude',
  }
}

export async function handleClientBootstrap(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: ClientBootstrapOverrides = {},
): Promise<void> {
  await enforceRateLimit(deps, CLIENT_BOOTSTRAP_RATE_LIMIT, ctx.clientIp)

  const headers = parseClientBootstrapHeaders(req)
  const protocolVersion = overrides.protocolVersion ?? CLIENT_BOOTSTRAP_PROTOCOL_VERSION
  const minSupportedProtocol =
    overrides.minSupportedProtocol ?? CLIENT_BOOTSTRAP_MIN_SUPPORTED_PROTOCOL
  const minClientVersion: ClientMinVersionSpec = overrides.minClientVersion ?? {
    desktop: readDesktopMinAppVersion(),
  }
  const upgradePolicy = computeClientUpgradePolicy({
    clientKind: headers.clientKind,
    clientVersion: headers.clientVersion,
    clientProtocolVersion: headers.protocolVersion,
    protocolVersion,
    minSupportedProtocol,
    minClientVersion,
    recommendedClientVersion: overrides.recommendedClientVersion,
  })

  const deployEnv = resolveClientDeployEnv({
    flavorIdentity: overrides.flavorIdentity,
    deployEnv: overrides.deployEnv,
  })
  const instanceName = overrides.instanceName?.trim() || defaultInstanceNameFor(deployEnv)
  const features = overrides.features ?? readBootstrapServerFeatures()

  const desktopFlags = await getDesktopFlagSnapshot()
  const desktopLocalModeEnabled = desktopFlags.assembled && !desktopFlags.killSwitch

  // Emit desktop tunnel bootstrap material only when desktop local mode is assembled & configured,
  // and the caller is desktop (or an unannotated probe, never explicit web/mobile).
  let desktopBlock: ClientDesktopBootstrapBlock | undefined
  const shouldIncludeDesktopBlock =
    desktopLocalModeEnabled &&
    headers.explicitClientKind !== 'web' &&
    headers.explicitClientKind !== 'mobile'
  if (shouldIncludeDesktopBlock) {
    desktopBlock = await resolveDesktopBootstrapBlockIfReady()
  }

  const oauthProviders = overrides.oauthProviders ?? detectConfiguredOAuthProviders()
  const billingEnabled =
    overrides.billingEnabled ?? Boolean(isAnyMainPaymentConfigured(deps) || deps.pricing)
  const nativePkceEnabled = overrides.nativePkceEnabled ?? true
  const mobilePushEnabled = overrides.mobilePushEnabled ?? false

  const payload: ClientBootstrapResponse = {
    protocolVersion,
    minSupportedProtocol,
    minClientVersion,
    upgradePolicy,
    deployEnv,
    instanceName,
    features,
    capabilities: {
      billingEnabled,
      oauthProviders,
      nativePkceEnabled,
      desktopLocalModeEnabled,
      mobilePushEnabled,
    },
    auth: {
      browserAuthorizePath: '/api/auth/native/authorize',
      browserAuthorizePagePath: '/auth/native/authorize',
      supportsLoopbackCallback: true,
    },
    ...(desktopBlock ? { desktop: desktopBlock } : {}),
  }

  const validated = contractPayload(
    ClientBootstrapResponseSchema,
    payload,
    ctx.log,
    'GET /api/client/bootstrap',
  )

  sendJson(res, 200, validated, {
    'Cache-Control': 'public, max-age=60',
    Vary: 'X-OpenClaude-Client-Kind, X-OpenClaude-Client-Version, X-OpenClaude-Protocol-Version',
  })
}
