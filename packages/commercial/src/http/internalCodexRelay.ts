/**
 * V3 commercial Codex API relay (master side).
 *
 * Platform-managed Codex traffic is forced through:
 *   Codex CLI → container gateway loopback relay → master internal relay →
 *   codex account egress proxy → upstream OpenAI-compatible endpoint.
 *
 * This keeps proxy credentials out of user containers and makes egress
 * account-bound and fail-closed. Unknown/misconfigured proxy state never falls
 * back to master direct egress or process-global HTTP_PROXY.
 */

import { legacyImage2Enabled } from '../configRegistry/experienceSettings.js'
import {
  QUOTA_RESET_THRESHOLD_MS,
  classifyHttpOutcome,
  parseResetAt,
  parseRetryAfterMs,
  type PoolOutcome,
} from '../account-pool/policy/outcome.js'
import { DEFAULT_POLICY } from '../account-pool/policy/decide.js'
import { accountPoolChannelFor } from '../account-pool/poolCandidates.js'
import type { AccountHealthTracker } from '../account-pool/health.js'
import {
  isQuotaHardExhausted,
  maybeUpdateAccountQuotaCodex,
  type AccountQuotaSnapshot,
} from '../account-pool/quota.js'
import { extractChatGptAccountId } from '../codex-auth/extractAccountId.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Dispatcher } from 'undici'
import sharp from 'sharp'
import { compositeImageEdit, compositeImageOutpaint, isOutpaintAspect, type OutpaintAspect, prepareImageEdit, prepareImageOutpaint, type ImageEditJob } from '@openclaude/gateway/image-edit'
import type { Pool } from 'pg'

import { rootLogger, type Logger } from '../logging/logger.js'
import { getRuntimeChannel } from '../runtimeChannel.js'
import {
  REQUEST_ID_HEADER,
  ensureRequestId,
  setSecurityHeaders,
} from './util.js'
import {
  ContainerIdentityError,
  makeContainerRequestVerifier,
  type ContainerIdentityRepo,
} from '../auth/containerIdentity.js'
import {
  CodexEgressError,
  resolveCodexAccountEgressDispatcher,
} from '../account-pool/codexEgress.js'
import { query } from '../db/queries.js'
import {
  markRelayCredentialFailure,
  markRelayCredentialSuccess,
  resolveCodexRouteContext,
  type ResolvedCodexRouteContext,
  isCodexAccountProvider,
} from '../account-pool/groups.js'
import { getCodexTokenSnapshot } from '../account-pool/store.js'
import { zeroBuffer } from '../crypto/keys.js'
import type { PreCheckRedis, ReservationHandle } from '../billing/preCheck.js'
import { preCheckExactCost, releasePreCheck, InsufficientCreditsError as PreCheckInsufficientCreditsError } from '../billing/preCheck.js'
import type { PricingCache } from '../billing/pricing.js'
import {
  computeCodexStepCostDetailed,
  loadActiveCodexJournalPricings,
  type ActiveCodexJournalPricing,
  type CodexInflightBudgetStore,
} from '../billing/codexInflightBudget.js'
import {
  IMAGE2_UNIT_COST,
  ImageDailyLimitError,
  beginImageUpstreamAttempt,
  bindImageInputHash,
  finishImageUpstreamAttempt,
  getCompletedImageUsage,
  isImageConcurrencyLimit,
  markImageUsage,
  reserveImageUsage,
  settleImageCharge,
} from '../billing/imageBilling.js'
import { IMAGE_MODEL_RE, parseImageModelPolicy, type ImageModelPolicy } from '../billing/imageModels.js'
import { InsufficientCreditsError as LedgerInsufficientCreditsError } from '../billing/ledger.js'

import { codexRequestTiming, codexResponseTiming, codexBodyTiming, codexNativeDispatchHint, codexThreadFields } from '../middleware/codexRelayTiming.js'
import {
  CodexModelsFallbackCache,
  MAX_CODEX_MODELS_CACHE_BYTES,
  buildCodexModelsCacheKey,
  createModelsCacheTap,
} from '../middleware/codexModelsFallbackCache.js'
import { CODEX_RELAY_PREFIX, codexTransportModelId } from '@openclaude/protocol'
import { rebindCodexApiRoute } from '../account-pool/codexApiHandoff.js'
import { canHandoffRequest, isQuotaRefusal, readHandoffPreview } from '../account-pool/policy/requestHandoff.js'
import {
  buildCodexRelayLocalBaseUrl,
  codexRelayBasePathForUpstream,
  normalizeBasePath,
  readCodexUpstreamBaseUrl,
} from '../agent-sandbox/containerRuntimeEnvHelpers.js'
import { buildUpstreamHeaders, CODEX_UPSTREAM_AUTH_HEADER, HOP_BY_HOP_HEADERS } from '../middleware/codexUpstreamHeaders.js'

export { buildUpstreamHeaders, CODEX_UPSTREAM_AUTH_HEADER }
import { promoteBailianCodexVisionToolOutputs } from './internalCodexVision.js'
export { promoteBailianCodexVisionToolOutputs }
export {
  buildCodexRelayLocalBaseUrl,
  codexRelayBasePathForUpstream,
  readCodexUpstreamBaseUrl,
}
import { egressTraceFields } from './egressTrace.js'
import { createCodexReplayBody } from '../middleware/codexReplayBody.js'
import {
  CODEX_REPLAYED_HEADER, CodexHandoffs, hasCodexTurnId,
  projectReplacement, waitForCodexReplacement,
} from '../middleware/codexRelayHandoff.js'

export { CODEX_RELAY_PREFIX }

/** official_oauth 数据面的专用上游常量(方案 A3d/B5):代码内固定,不依赖
 *  OC_CODEX_UPSTREAM_BASE_URL env(那是 api_relay 遗产键,v5 部署已删)。
 *  对应容器 loopback base path = `${CODEX_RELAY_PREFIX}/backend-api/codex`
 *  (codexRelayBasePathForUpstream 既有拼法),与 gateway 侧
 *  CODEX_OFFICIAL_RELAY_BASE_PATH 常量成对 —— parity 由单测锁定。 */
export const CODEX_OFFICIAL_UPSTREAM_BASE_URL = 'https://chatgpt.com/backend-api/codex'

export interface CodexRelayCtx {
  hostUuid: string
  boundIp: string
}

export type CodexRelayHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: CodexRelayCtx,
) => Promise<void>

export interface CodexRelayBindingRow {
  codexAccountId: bigint | null
  userId: bigint
  state: string
  provider: string | null
  accountStatus: string | null
  /** Bound account's account_groups id. Null when unbound or the join missed. */
  accountGroupId?: bigint | null
  /** Cooldown expiry timestamp when accountStatus === 'cooldown'. */
  cooldownUntil?: Date | null
  /** Cooldown reason (e.g. 'rate_limited', 'quota_exhausted', 'auth', 'credential'). */
  cooldownReason?: string | null
}

export interface CodexGroupCooldownProbe {
  hasActiveAccount: boolean
  shortestCooldownUntil: Date | null
  shortestCooldownAccountId: bigint | null
}

export interface CodexRelayDb {
  readContainerBinding(containerId: number): Promise<CodexRelayBindingRow | null>
  /** Pre-flight probe (OCV5-1485): inspect same-group Codex accounts for active sibling or short cooldown. */
  probeGroupCodexAvailability?(groupId: bigint | null): Promise<CodexGroupCooldownProbe>
  /** Pre-flight recovery (OCV5-1485): half-open expired non-auth/non-credential Codex cooldowns. */
  halfOpenExpiredCodexCooldowns?(): Promise<number>
}

export interface CodexRelayDispatcherInfo {
  accountId: bigint
  proxyId: bigint
  dispatcher: Dispatcher
  acceptLanguage?: string
}

export interface CodexRelayDeps {
  identityRepo: ContainerIdentityRepo
  db: CodexRelayDb
  /** Only the verified selfhost egress slot waits on this handler during retirement. */
  settleOnClientClose?: boolean
  upstreamBaseUrl?: string
  resolveDispatcher?: (accountId: bigint) => Promise<CodexRelayDispatcherInfo>
  resolveRouteContext?: typeof resolveCodexRouteContext
  rebindApiRoute?: typeof rebindCodexApiRoute
  markCredentialFailure?: typeof markRelayCredentialFailure
  markCredentialSuccess?: typeof markRelayCredentialSuccess
  /** 非 route 路径的 fallback 代注(方案 B5/3b):仅当容器没带上游 Authorization
   *  时,按绑定账号读当前 access token 代注。返回 Buffer 由 handler 用后清零。
   *  返回 null / 抛错 → 503 fail-closed(不静默直连、不裸转发)。 */
  readBoundAccountAccessToken?: (accountId: bigint) => Promise<Buffer | null>
  fetchImpl?: typeof fetch
  logger?: Logger
  pgPool?: Pool
  preCheckRedis?: PreCheckRedis
  /** OCV5-1561: Pricing cache used to price each completed `/responses` step. */
  pricing?: Pick<PricingCache, 'get'>
  /** OCV5-1561: Reads total spendable credits (org + user buckets) before each `/responses` step. */
  readBalance?: (uid: bigint) => Promise<bigint>
  /** OCV5-1561: Optional explicit inflight step cost store (defaults to `preCheckRedis.codexInflightBudget`). */
  codexInflightBudget?: CodexInflightBudgetStore
  healthTracker?: Pick<AccountHealthTracker, 'onSuccess' | 'applyOutcome'> & {
    halfOpen?: () => Promise<unknown>
  }
  triggerCodexDisableFanout?: (accountId: bigint) => void
  onImageCharge?: (userId: bigint, payload: { costCredits: string; balanceAfter: string | null }) => void
  image2Enabled?: boolean
  /** GPT image model allowlist (OCV5-587); parsed from env when omitted. */
  imageModelPolicy?: ImageModelPolicy
  /** OCV5-1485: bounded pre-flight wait window for short all-pool cooldowns (default 35s). */
  preflightCooldownWaitMs?: number
  /** OCV5-1485: optional jitter generator (ms) added after cooldown expiry. */
  preflightCooldownJitterMs?: () => number
  /** Test seam: clock override (ms). */
  nowMs?: () => number
  /** Test seam: abortable sleep override. */
  sleepMs?: (ms: number, signal: AbortSignal) => Promise<void>
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: { code, message, ...(details ?? {}) }, requestId }))
}

const CODEX_OFFICIAL_RELAY_BASE_PATH = codexRelayBasePathForUpstream(CODEX_OFFICIAL_UPSTREAM_BASE_URL)

export interface CodexBenignAuxStub {
  readonly status: number
  readonly body: string
  readonly contentType?: string
}

const RAW_TRAVERSAL_SEGMENT_RE = /(^|\/)(?:\.|%2e){1,2}(?:$|\/)/i

function hasRawPathTraversal(reqUrl: string): boolean {
  const rawPath = reqUrl.split(/[?#]/, 1)[0] ?? ''
  if (!rawPath.startsWith('/')) return true
  if (
    rawPath.includes('://')
    || rawPath.includes('\\')
    || rawPath.includes('\u0000')
    || rawPath.includes('//')
    || /%5c|%00/i.test(rawPath)
    || RAW_TRAVERSAL_SEGMENT_RE.test(rawPath)
  ) {
    return true
  }
  return false
}

/**
 * OCV5-825 (B6): Benign auxiliary discovery/settings endpoints added by Codex CLI 0.170.0
 * under `chatgpt_base_url` (`/backend-api/codex`).
 *
 * Security boundary:
 *  - Raw un-normalized path is checked for dot-segments/traversal BEFORE parsing.
 *  - Response is only sent AFTER container identity verification and active binding checks
 *    succeed (invalid/missing auth still returns 401/409).
 *  - Never forwarded to upstream `chatgpt.com` (zero residential proxy traffic,
 *    zero upstream credential read/exposure or failure marking).
 */
export function matchCodexBenignAuxStub(reqUrl: string, method: string): CodexBenignAuxStub | null {
  if (hasRawPathTraversal(reqUrl)) return null
  const rawPath = reqUrl.split(/[?#]/, 1)[0] ?? ''
  if (!rawPath.startsWith(`${CODEX_OFFICIAL_RELAY_BASE_PATH}/`)) {
    return null
  }
  const suffixRaw = rawPath.slice(CODEX_OFFICIAL_RELAY_BASE_PATH.length)
  if (!suffixRaw || /%2f/i.test(suffixRaw)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(suffixRaw)
  } catch {
    return null
  }
  if (
    decoded.includes('..')
    || decoded.includes('\\')
    || decoded.startsWith('//')
    || decoded.includes('\u0000')
  ) {
    return null
  }
  if (method === 'GET' && (decoded === '/ps/plugins/suggested/codex' || decoded === '/ps/plugins/installed')) {
    return { status: 200, body: '{"plugins":[]}', contentType: 'application/json; charset=utf-8' }
  }
  if (method === 'GET' && (decoded === '/wham/accounts/check' || decoded === '/wham/settings/user')) {
    return { status: 200, body: '{}', contentType: 'application/json; charset=utf-8' }
  }
  if (decoded === '/ps/mcp') {
    if (method === 'POST') {
      return {
        status: 200,
        body: '{"jsonrpc":"2.0","id":null,"error":{"code":-32601,"message":"mcp relay disabled"}}',
        contentType: 'application/json; charset=utf-8',
      }
    }
    if (method === 'GET' || method === 'DELETE') {
      return { status: 204, body: '' }
    }
  }
  return null
}

function validateRelaySuffix(method: string, suffixRaw: string): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const suffix = suffixRaw.length === 0 ? '/' : suffixRaw
  let decoded: string
  try {
    decoded = decodeURIComponent(suffix)
  } catch {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'malformed relay path encoding' }
  }
  if (
    decoded.includes('..')
    || decoded.includes('\\')
    || decoded.startsWith('//')
    || decoded.includes('\u0000')
  ) {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'unsafe relay path' }
  }

  if (method === 'POST' && decoded === '/responses') return { ok: true }
  if ((method === 'GET' || method === 'POST' || method === 'DELETE') && /^\/responses\/[A-Za-z0-9_.:-]+(?:\/[A-Za-z0-9_.:-]+)?$/.test(decoded)) {
    return { ok: true }
  }
  if (method === 'POST' && decoded === '/chat/completions') return { ok: true }
  if (method === 'GET' && /^\/models(?:\/[A-Za-z0-9_.:-]+)?$/.test(decoded)) return { ok: true }
  // GPT Image 2 requests are server-metered and fixed to one output. The
  // annotated endpoint is platform-internal and never forwarded as-is.
  if (method === 'POST' && (decoded === '/images/generations' || decoded === '/images/edits' || decoded === '/images/annotated-edits')) {
    return { ok: true }
  }

  return { ok: false, status: 404, code: 'PATH_NOT_ALLOWED', message: 'codex relay path not allowed' }
}

export function mapCodexRelayUrl(
  reqUrl: string,
  method: string,
  upstreamBaseUrl: string,
): { url: string; upstreamHost: string; upstreamPath: string; suffix: string } | { error: { status: number; code: string; message: string } } {
  const rawPath = reqUrl.split(/[?#]/, 1)[0] ?? ''
  if (rawPath.includes('://')) {
    return { error: { status: 400, code: 'BAD_URL', message: 'absolute url proxying is not allowed' } }
  }
  if (RAW_TRAVERSAL_SEGMENT_RE.test(rawPath) || rawPath.includes('\\') || rawPath.includes('\u0000')) {
    return { error: { status: 400, code: 'BAD_PATH', message: 'unsafe relay path' } }
  }
  let parsed: URL
  try {
    parsed = new URL(reqUrl, 'http://internal')
  } catch {
    return { error: { status: 400, code: 'BAD_URL', message: 'malformed request url' } }
  }
  if (parsed.pathname.includes('://')) {
    return { error: { status: 400, code: 'BAD_URL', message: 'absolute url proxying is not allowed' } }
  }
  const basePath = codexRelayBasePathForUpstream(upstreamBaseUrl)
  if (parsed.pathname !== basePath && !parsed.pathname.startsWith(`${basePath}/`)) {
    return { error: { status: 404, code: 'NOT_FOUND', message: 'unknown codex relay path' } }
  }
  const suffix = parsed.pathname.slice(basePath.length)
  const allowed = validateRelaySuffix(method, suffix)
  if (allowed.ok === false) {
    return {
      error: {
        status: allowed.status,
        code: allowed.code,
        message: allowed.message,
      },
    }
  }

  const upstream = new URL(upstreamBaseUrl)
  const upstreamBasePath = normalizeBasePath(upstreamBaseUrl)
  upstream.pathname = `${upstreamBasePath}${suffix || ''}` || '/'
  upstream.search = parsed.search
  return {
    url: upstream.toString(),
    upstreamHost: upstream.host,
    upstreamPath: upstream.pathname,
    suffix,
  }
}

/**
 * 非 route 路径可用的上游 base 集合(方案 B5):official 常量恒在;env base
 * (api_relay 遗产,v3 兼容)仅在 relay base path 与 official 不撞时保留。
 * 撞了 official 赢 —— env 不允许把 `/backend-api/codex` 前缀劫持到别的 host。
 * 返回按 base path 从长到短排序,供最长前缀优先匹配。
 */
export function resolveCodexRelayUpstreamBases(envUpstreamBaseUrl: string): string[] {
  const officialBasePath = normalizeBasePath(CODEX_OFFICIAL_UPSTREAM_BASE_URL)
  const bases = [CODEX_OFFICIAL_UPSTREAM_BASE_URL]
  if (normalizeBasePath(envUpstreamBaseUrl) !== officialBasePath) {
    bases.push(envUpstreamBaseUrl)
  }
  return bases.sort((a, b) => normalizeBasePath(b).length - normalizeBasePath(a).length)
}

/**
 * 多上游 base 的路径映射:最长 base path 优先。base path 不匹配(NOT_FOUND)
 * 才尝试下一个;base path 匹配但 suffix 不在 allowlist(PATH_NOT_ALLOWED /
 * BAD_PATH / BAD_URL)立即返回该错,不给短前缀 base "接盘" 的机会。
 */
export function mapCodexRelayUrlMulti(
  reqUrl: string,
  method: string,
  upstreamBaseUrls: string[],
): ReturnType<typeof mapCodexRelayUrl> {
  let notFound: ReturnType<typeof mapCodexRelayUrl> | null = null
  for (const base of upstreamBaseUrls) {
    const mapped = mapCodexRelayUrl(reqUrl, method, base)
    if (!('error' in mapped)) return mapped
    if (mapped.error.code !== 'NOT_FOUND') return mapped
    notFound ??= mapped
  }
  return notFound ?? { error: { status: 404, code: 'NOT_FOUND', message: 'unknown codex relay path' } }
}


function parseRouteRelayUrl(
  reqUrl: string,
  method: string,
):
  | { route: true; token: string; suffix: string; search: string }
  | { route: false }
  | { error: { status: number; code: string; message: string } } {
  let parsed: URL
  try {
    parsed = new URL(reqUrl, 'http://internal')
  } catch {
    return { error: { status: 400, code: 'BAD_URL', message: 'malformed request url' } }
  }
  const prefix = `${CODEX_RELAY_PREFIX}/route/`
  if (!parsed.pathname.startsWith(prefix)) return { route: false }
  const rest = parsed.pathname.slice(prefix.length)
  const slash = rest.indexOf('/')
  const token = slash >= 0 ? rest.slice(0, slash) : rest
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return { error: { status: 400, code: 'BAD_ROUTE_TOKEN', message: 'invalid route token' } }
  }
  const suffix = slash >= 0 ? rest.slice(slash) : ''
  const allowed = validateRelaySuffix(method, suffix)
  if (allowed.ok === false) {
    return { error: { status: allowed.status, code: allowed.code, message: allowed.message } }
  }
  return { route: true, token, suffix, search: parsed.search }
}

function mapRouteContextUrl(
  route: ResolvedCodexRouteContext,
  suffix: string,
  search: string,
): { url: string; upstreamHost: string; upstreamPath: string } {
  const upstream = new URL(route.credential.base_url)
  const upstreamBasePath = normalizeBasePath(route.credential.base_url)
  upstream.pathname = `${upstreamBasePath}${suffix || ''}` || '/'
  upstream.search = search
  return { url: upstream.toString(), upstreamHost: upstream.host, upstreamPath: upstream.pathname }
}

function copyResponseHeaders(from: Headers, res: ServerResponse, requestId: string): void {
  from.forEach((value, rawKey) => {
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(key)) return
    if (key === 'content-length' || key === CODEX_REPLAYED_HEADER) return
    res.setHeader(rawKey, value)
  })
  res.setHeader('x-openclaude-relay-request-id', requestId)
}

/** relay_fetch_failed 的安全诊断字段:错误名 + node/undici 系统 code(含 cause),不含 message。 */
export function relayErrorShape(err: unknown): { errorName?: string; errorCode?: string; causeCode?: string } {
  if (!(err instanceof Error)) return {};
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : undefined;
  const code = pick((err as { code?: unknown }).code);
  const cause = (err as { cause?: unknown }).cause;
  const causeCode = cause && typeof cause === 'object' ? pick((cause as { code?: unknown }).code) : undefined;
  return {
    errorName: pick(err.name),
    ...(code ? { errorCode: code } : {}),
    ...(causeCode ? { causeCode } : {}),
  };
}

export function isRelayCredentialFailureStatus(status: number): boolean {
  return status >= 500 || status === 401 || status === 402 || status === 403 || status === 429
}

export interface ParsedCodexQuotaHeaders {
  snap: {
    util5h?: number
    reset5h?: string
    util7d?: number
    reset7d?: string
  } | null
  anyWindowExhausted: boolean
  exhaustedWindowResetAt: Date | null
  /** Future reset from a window that did not report <100% used. */
  unlabeledResetAt: Date | null
  /** Best future reset across either window (fallback when body signals usage_limit_reached). */
  anyFutureResetAt: Date | null
}

function parseCodexPercentHeader(raw: string | null): number | null {
  if (raw === null) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.min(100, n)
}

function parseCodexResetAfterSeconds(raw: string | null, now: Date): Date | null {
  if (raw === null) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const sec = Number(trimmed)
  if (!Number.isFinite(sec) || sec < 0) return null
  return new Date(now.getTime() + sec * 1000)
}

function parseCodexWindowMinutes(raw: string | null): number | null {
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number.parseInt(trimmed, 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function pickLaterDate(a: Date | null, b: Date | null): Date | null {
  if (a === null) return b
  if (b === null) return a
  return b.getTime() > a.getTime() ? b : a
}

export function parseCodexQuotaHeaders(headers: Headers, now: Date = new Date()): ParsedCodexQuotaHeaders {
  const nowMs = now.getTime()
  // OpenAI sends window-minutes=0 / used-percent=0 / reset-at="" / reset-after-seconds=0
  // as an absent-window sentinel on 7d-only plans (e.g. pro / prolite).
  const primaryMins = parseCodexWindowMinutes(headers.get('x-codex-primary-window-minutes'))
  const primaryDisabled = primaryMins === 0
  const primaryUsed = primaryDisabled ? null : parseCodexPercentHeader(headers.get('x-codex-primary-used-percent'))
  const primaryReset = primaryDisabled
    ? null
    : (parseResetAt(headers.get('x-codex-primary-reset-at'))
      ?? parseCodexResetAfterSeconds(headers.get('x-codex-primary-reset-after-seconds'), now))

  const secondaryMins = parseCodexWindowMinutes(headers.get('x-codex-secondary-window-minutes'))
  const secondaryDisabled = secondaryMins === 0
  const secondaryUsed = secondaryDisabled ? null : parseCodexPercentHeader(headers.get('x-codex-secondary-used-percent'))
  const secondaryReset = secondaryDisabled
    ? null
    : (parseResetAt(headers.get('x-codex-secondary-reset-at'))
      ?? parseCodexResetAfterSeconds(headers.get('x-codex-secondary-reset-after-seconds'), now))

  const primaryBucket: '5h' | '7d' | null =
    primaryMins === 10080
      ? '7d'
      : primaryMins === 300
        ? '5h'
        : primaryMins === null && secondaryMins !== 300
          ? '5h'
          : null
  const secondaryBucket: '5h' | '7d' | null =
    secondaryMins === 300
      ? '5h'
      : secondaryMins === 10080
        ? '7d'
        : secondaryMins === null && !primaryDisabled && primaryBucket !== '7d'
          ? '7d'
          : null

  const snap: {
    util5h?: number
    reset5h?: string
    util7d?: number
    reset7d?: string
  } = {}
  const assignBucket = (bucket: '5h' | '7d', used: number | null, reset: Date | null): void => {
    if (used !== null) {
      if (bucket === '5h') snap.util5h = used
      else snap.util7d = used
    }
    if (reset !== null) {
      const iso = reset.toISOString()
      if (bucket === '5h') snap.reset5h = iso
      else snap.reset7d = iso
    }
  }
  if (primaryBucket !== null) assignBucket(primaryBucket, primaryUsed, primaryReset)
  if (secondaryBucket !== null) assignBucket(secondaryBucket, secondaryUsed, secondaryReset)

  const primaryFutureReset = primaryReset !== null && primaryReset.getTime() > nowMs ? primaryReset : null
  const secondaryFutureReset = secondaryReset !== null && secondaryReset.getTime() > nowMs ? secondaryReset : null

  const primaryExhausted =
    primaryUsed !== null && primaryUsed >= 100 && (primaryReset === null || primaryReset.getTime() > nowMs)
  const secondaryExhausted =
    secondaryUsed !== null && secondaryUsed >= 100 && (secondaryReset === null || secondaryReset.getTime() > nowMs)
  const anyWindowExhausted = primaryExhausted || secondaryExhausted

  let exhaustedWindowResetAt: Date | null = null
  if (primaryExhausted && primaryFutureReset !== null) {
    exhaustedWindowResetAt = primaryFutureReset
  }
  if (secondaryExhausted && secondaryFutureReset !== null) {
    exhaustedWindowResetAt = pickLaterDate(exhaustedWindowResetAt, secondaryFutureReset)
  }

  let unlabeledResetAt: Date | null = null
  if (primaryUsed === null && primaryFutureReset !== null) {
    unlabeledResetAt = pickLaterDate(unlabeledResetAt, primaryFutureReset)
  }
  if (secondaryUsed === null && secondaryFutureReset !== null) {
    unlabeledResetAt = pickLaterDate(unlabeledResetAt, secondaryFutureReset)
  }

  let anyFutureResetAt: Date | null = null
  if (primaryFutureReset !== null && secondaryFutureReset !== null) {
    if (primaryUsed !== null && secondaryUsed !== null && primaryUsed !== secondaryUsed) {
      anyFutureResetAt = primaryUsed > secondaryUsed ? primaryFutureReset : secondaryFutureReset
    } else {
      anyFutureResetAt =
        primaryFutureReset.getTime() <= secondaryFutureReset.getTime()
          ? primaryFutureReset
          : secondaryFutureReset
    }
  } else {
    anyFutureResetAt = primaryFutureReset ?? secondaryFutureReset
  }

  return {
    snap: Object.keys(snap).length > 0 ? snap : null,
    anyWindowExhausted,
    exhaustedWindowResetAt,
    unlabeledResetAt,
    anyFutureResetAt,
  }
}

export interface ClassifiedCodex429 {
  /** Stronger than cooldown heuristics: no retry based on text or a far reset alone. */
  explicitExhaustion: boolean
  outcome: PoolOutcome
  errorMsg: string
  quotaSnap: {
    util5h?: number
    reset5h?: string
    util7d?: number
    reset7d?: string
  } | null
}

function parseJsonResetAtValue(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return parseResetAt(String(value))
  }
  if (typeof value === 'string') return parseResetAt(value)
  return null
}

function parseJsonResetInSeconds(value: unknown, now: Date): Date | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return new Date(now.getTime() + value * 1000)
  }
  if (typeof value === 'string') return parseCodexResetAfterSeconds(value, now)
  return null
}

export function classifyCodex429Response(
  headers: Headers,
  bodyBytes: Buffer | null,
  now: Date = new Date(),
): ClassifiedCodex429 {
  const nowMs = now.getTime()
  const codexHeaders = parseCodexQuotaHeaders(headers, now)
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'), now)
  const rateLimitResetAt = parseResetAt(headers.get('x-ratelimit-reset'))

  const rawText = bodyBytes && bodyBytes.length > 0 ? bodyBytes.subarray(0, 65_536).toString('utf8') : ''
  let explicitLimit = false
  let bodyType: string | null = null
  let bodyMessage: string | null = null
  let bodyResetsAt: Date | null = null

  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.detail === 'string' && parsed.detail.trim().length > 0) {
          bodyMessage = parsed.detail
        }
        const candidates: Record<string, unknown>[] = []
        if (parsed.error && typeof parsed.error === 'object') {
          candidates.push(parsed.error as Record<string, unknown>)
        }
        if (parsed.detail && typeof parsed.detail === 'object') {
          candidates.push(parsed.detail as Record<string, unknown>)
        }
        candidates.push(parsed)
        for (const obj of candidates) {
          if (obj.type === 'usage_limit_reached' || obj.code === 'usage_limit_reached' ||
              obj.type === 'usage_limit_exceeded' || obj.code === 'usage_limit_exceeded') explicitLimit = true
          if (bodyType === null) {
            if (typeof obj.type === 'string' && obj.type.trim().length > 0) bodyType = obj.type.trim()
            else if (typeof obj.code === 'string' && obj.code.trim().length > 0) bodyType = obj.code.trim()
          }
          if (bodyMessage === null && typeof obj.message === 'string' && obj.message.trim().length > 0) {
            bodyMessage = obj.message
          }
          if (bodyResetsAt === null) {
            bodyResetsAt =
              parseJsonResetAtValue(obj.resets_at)
              ?? parseJsonResetAtValue(obj.reset_at)
              ?? parseJsonResetInSeconds(obj.resets_in_seconds, now)
              ?? parseJsonResetInSeconds(obj.reset_after_seconds, now)
          }
        }
      }
    } catch {
      /* non-JSON 429 body; fall through to substring check */
    }
  }

  const isUsageLimitBody = explicitLimit
    || bodyType === 'usage_limit_reached'
    || (bodyMessage !== null && /usage[\s_-]*limit/i.test(bodyMessage))
    || (rawText.length > 0 && /usage[\s_-]*limit/i.test(rawText.slice(0, 4096)))

  const futureOnly = (d: Date | null): Date | null => (d !== null && d.getTime() > nowMs ? d : null)
  const bodyResetFuture = futureOnly(bodyResetsAt)
  const exhaustedResetFuture = futureOnly(codexHeaders.exhaustedWindowResetAt)
  const rateLimitResetFuture = futureOnly(rateLimitResetAt)
  const unlabeledResetFuture = futureOnly(codexHeaders.unlabeledResetAt)
  const retryAfterResetFuture =
    retryAfterMs !== null && retryAfterMs > QUOTA_RESET_THRESHOLD_MS
      ? new Date(nowMs + retryAfterMs)
      : null

  // Do not let normal non-exhausted x-codex-*-reset-at headers (e.g. 40% used, resets in 4h)
  // falsely trigger quota_exhausted on a transient burst 429.
  const farCandidate =
    bodyResetFuture ?? unlabeledResetFuture ?? rateLimitResetFuture ?? retryAfterResetFuture
  const resetFar =
    farCandidate !== null && farCandidate.getTime() - nowMs > QUOTA_RESET_THRESHOLD_MS

  if (isUsageLimitBody || codexHeaders.anyWindowExhausted || resetFar) {
    const primaryOrBodyReset = pickLaterDate(bodyResetFuture, exhaustedResetFuture)
    const resetAt =
      primaryOrBodyReset
      ?? codexHeaders.anyFutureResetAt
      ?? rateLimitResetFuture
      ?? retryAfterResetFuture
      ?? null

    const snap: {
      util5h?: number
      reset5h?: string
      util7d?: number
      reset7d?: string
    } = codexHeaders.snap ? { ...codexHeaders.snap } : {}
    const hasFullInSnap = (snap.util5h ?? 0) >= 100 || (snap.util7d ?? 0) >= 100
    if (!hasFullInSnap && resetAt !== null) {
      if (resetAt.getTime() - nowMs > 6 * 3600 * 1000) {
        snap.util7d = 100
        snap.reset7d = resetAt.toISOString()
      } else {
        snap.util5h = 100
        snap.reset5h = resetAt.toISOString()
      }
    }
    const errorMsg = isUsageLimitBody
      ? 'http_429_usage_limit_reached'
      : codexHeaders.anyWindowExhausted
        ? 'http_429_codex_quota_100pct'
        : 'http_429_quota_reset_far'
    return {
      explicitExhaustion: explicitLimit || codexHeaders.anyWindowExhausted,
      outcome: { kind: 'quota_exhausted', resetAt },
      errorMsg,
      quotaSnap: Object.keys(snap).length > 0 ? snap : null,
    }
  }

  return {
    explicitExhaustion: false,
    outcome: { kind: 'rate_limited', retryAfterMs },
    errorMsg: 'http_429_rate_limited',
    quotaSnap: codexHeaders.snap,
  }
}

async function handleOfficialCodex429(args: {
  accountId: bigint
  hadContainerUpstreamAuth: boolean
  containerUpstreamAuth: string | null
  headers: Headers
  bodyBytes: Buffer | null
  readBoundAccountAccessToken: (accountId: bigint) => Promise<Buffer | null>
  healthTracker?: Pick<AccountHealthTracker, 'onSuccess' | 'applyOutcome'>
  triggerCodexDisableFanout?: (accountId: bigint) => void
  pgPool?: Pool
  relayLog: Logger
}): Promise<{ name: string; value: string; replay?: boolean } | null> {
  const {
    accountId,
    hadContainerUpstreamAuth,
    containerUpstreamAuth,
    headers,
    bodyBytes,
    readBoundAccountAccessToken,
    healthTracker,
    triggerCodexDisableFanout,
    pgPool,
    relayLog,
  } = args

  // Only a server-sourced credential or exact match may authorize handoff.
  let verified = !hadContainerUpstreamAuth
  // Anti-poisoning guard: compare container JWT chatgpt_account_id vs bound DB token.
  // If both are non-empty and differ, container is still using a stale token from a prior
  // account after rebind — never penalize the newly bound account.
  if (hadContainerUpstreamAuth && containerUpstreamAuth !== null) {
    const containerChatGptId = extractChatGptAccountId(
      containerUpstreamAuth.trim().replace(/^bearer\s+/i, '').trim(),
    )
    if (containerChatGptId !== null) {
      let boundToken: Buffer | null = null
      let boundChatGptId: string | null = null
      try {
        boundToken = await readBoundAccountAccessToken(accountId)
        if (boundToken !== null && boundToken.length > 0) {
          boundChatGptId = extractChatGptAccountId(boundToken.toString('utf8'))
          verified = boundToken.equals(Buffer.from(containerUpstreamAuth.trim().replace(/^bearer\s+/i, '').trim()))
        }
      } catch {
        /* best-effort identity check; never fail 429 passthrough */
      } finally {
        if (boundToken !== null) zeroBuffer(boundToken)
      }
      if (boundChatGptId !== null && containerChatGptId !== boundChatGptId) {
        relayLog.warn('codex_relay_429_stale_container_token_mismatch', {
          codexAccountId: String(accountId),
        })
        return { name: 'x-openclaude-codex-rebound', value: '1' }
      }
    }
  }

  const classified = classifyCodex429Response(headers, bodyBytes, new Date())
  if (classified.quotaSnap && pgPool) {
    void maybeUpdateAccountQuotaCodex(pgPool, accountId, classified.quotaSnap).catch(() => {})
  }
  if (!healthTracker) return null
  try {
    const updated = await healthTracker.applyOutcome(accountId, classified.outcome, {
      errorMsg: classified.errorMsg,
    })
    if (updated?.status === 'cooldown') {
      triggerCodexDisableFanout?.(accountId)
      return { name: 'x-openclaude-codex-cooldown', value: '1', replay: verified && classified.explicitExhaustion }
    }
  } catch {
    /* best-effort health update; never fail 429 passthrough */
  }
  return null
}

function closeIfHeadersAlreadySent(res: ServerResponse, err: unknown): boolean {
  if (res.writableEnded) return true
  if (!res.headersSent) return false
  res.destroy(err instanceof Error ? err : undefined)
  return true
}

class ImageUpstreamError extends Error {
  constructor(readonly status: number) {
    super(`Image 2 upstream failed (${status})`)
    this.name = 'ImageUpstreamError'
  }
}

/** 把上游图片端点的失败归类成一个稳定、不泄漏原文的机器码,交给 gateway 本地化成
 * 人话文案(见 server.ts 图片编辑错误分支)。原始 body 从不透传给用户 —— 只依据其中
 * 的粗粒度关键词判类。5xx / 429 归为瞬时可重试;4xx 归为"请求被拒"的确定性失败。 */
export type ImageUpstreamFailureCode =
  | 'IMAGE_UPSTREAM_FAILED'
  | 'IMAGE_UPSTREAM_RATE_LIMITED'
  | 'IMAGE_UPSTREAM_REJECTED_FORMAT'
  | 'IMAGE_UPSTREAM_REJECTED_IMAGE'
  | 'IMAGE_UPSTREAM_REJECTED_MODERATION'
  | 'IMAGE_UPSTREAM_REJECTED'
export function classifyImageUpstreamFailure(status: number, bytes: Buffer): ImageUpstreamFailureCode {
  if (status === 429) return 'IMAGE_UPSTREAM_RATE_LIMITED'
  if (status >= 500) return 'IMAGE_UPSTREAM_FAILED'
  let body = ''
  try { body = bytes.toString('utf8').toLowerCase() } catch { body = '' }
  if (body.includes('content type') || body.includes('content-type')) return 'IMAGE_UPSTREAM_REJECTED_FORMAT'
  if (body.includes('invalid image') || body.includes('invalid_image') || body.includes('image data') || body.includes('image_file')) return 'IMAGE_UPSTREAM_REJECTED_IMAGE'
  if (body.includes('moderation') || body.includes('safety') || body.includes('flagged') || body.includes('content_policy')) return 'IMAGE_UPSTREAM_REJECTED_MODERATION'
  return 'IMAGE_UPSTREAM_REJECTED'
}
/** 4xx 归为客户端确定性拒绝(gateway 据此不重试),5xx→503 瞬时,429 保留。 */
function imageUpstreamClientStatus(code: ImageUpstreamFailureCode, upstreamStatus: number): number {
  if (code === 'IMAGE_UPSTREAM_RATE_LIMITED') return 429
  if (code === 'IMAGE_UPSTREAM_FAILED') return upstreamStatus >= 500 ? 503 : 502
  return 400
}

/** Retry only an explicit, short 429 Retry-After. 5xx is deliberately excluded:
 * the provider may have generated/billed an image before returning it and does
 * not offer an idempotency-key contract on this endpoint. */
export function image429RetryDelayMs(headers: Headers): number | null {
  const raw = headers.get('retry-after')?.trim()
  if (!raw || !/^\d+$/.test(raw)) return null
  const ms = Number(raw) * 1000
  return Number.isFinite(ms) && ms >= 0 && ms <= 2_000 ? Math.max(100, ms) : null
}

export async function waitForImageRetry(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('image request aborted', 'AbortError'))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('image request aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function readBoundedBody(req: IncomingMessage, maxBytes = 40 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) throw new Error('image request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function spoolBailianCodexResponseBody(
  req: IncomingMessage, replay?: ReturnType<typeof createCodexReplayBody>,
): Promise<{
  tempDir: string
  path: string
  mayContainVisionToolOutput: boolean
}> {
  // The relay previously streamed Responses bodies without a size cap. Spool
  // instead of introducing a new context/history limit or buffering every
  // large text-only turn in RAM; only image-bearing candidates are parsed.
  const tempDir = await mkdtemp(join(tmpdir(), 'oc-codex-relay-'))
  const path = join(tempDir, 'request.json')
  const functionMarker = Buffer.from('function_call_output')
  const imageMarker = Buffer.from('input_image')
  const tailBytes = Math.max(functionMarker.length, imageMarker.length) - 1
  let tail = Buffer.alloc(0)
  let sawFunctionOutput = false
  let sawInputImage = false
  const scanner = new Transform({
    transform(chunk, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      replay?.capture(bytes)
      const searchable = tail.length > 0 ? Buffer.concat([tail, bytes]) : bytes
      sawFunctionOutput ||= searchable.includes(functionMarker)
      sawInputImage ||= searchable.includes(imageMarker)
      tail = searchable.subarray(Math.max(0, searchable.length - tailBytes))
      callback(null, bytes)
    },
  })
  try {
    await pipeline(req, scanner, createWriteStream(path, { mode: 0o600 }))
    replay?.finish()
    return { tempDir, path, mayContainVisionToolOutput: sawFunctionOutput && sawInputImage }
  } catch (err) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

export async function readBoundedResponseBody(response: Response, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > maxBytes) throw new Error('image response body too large')
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error('image response body too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

function jpegDimensions(data: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 8 < data.length) {
    if (data[offset] !== 0xff) return null
    const marker = data[offset + 1]!
    offset += 2
    if (marker === 0xd8 || marker === 0xd9) continue
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length) return null
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: data.readUInt16BE(offset + 3), width: data.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return null
}

export async function decodeValidatedImageBase64(encoded: string): Promise<Buffer | null> {
  if (encoded.length < 128 || encoded.length > 36_000_000 || encoded.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const data = Buffer.from(encoded, 'base64')
  let dimensions: { width: number; height: number } | null = null
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && data.length >= 24) {
    dimensions = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  } else if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    dimensions = jpegDimensions(data)
  } else if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    const kind = data.subarray(12, 16).toString('ascii')
    if (kind === 'VP8X' && data.length >= 30) {
      dimensions = {
        width: 1 + data.readUIntLE(24, 3),
        height: 1 + data.readUIntLE(27, 3),
      }
    } else if (kind === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      dimensions = { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    } else if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21)
      dimensions = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192) return null
  try {
    const metadata = await sharp(data, { failOn: 'error' }).metadata()
    if (!metadata.width || !metadata.height || !['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) return null
    if (metadata.width !== dimensions.width || metadata.height !== dimensions.height) return null
    return data
  } catch {
    return null
  }
}

/** Order-independent JSON canonicalization for the native-request content hash. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

function clampImageCount(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 1
  if (!Number.isFinite(n)) return 1
  return Math.min(4, Math.max(1, Math.trunc(n)))
}

/**
 * Normalize a native imagegen request (POST /images/generations|edits) for the
 * metered data plane. Unlike the annotated internal endpoint, the model owns
 * the request; we only enforce that the model is in the allowlist (OCV5-587,
 * default gpt-image-2) and forward it unchanged, clamp n into [1,4] so billing
 * is bounded (50×n), and derive a content digest used as the idempotency key
 * (codex has no stable x-request-id — an identical retry hashes the same and
 * replays the cached result instead of re-charging).
 */
export async function normalizeNativeImageRequest(
  body: Buffer,
  contentType: string | undefined,
  policy: ImageModelPolicy,
): Promise<{ body: BodyInit; contentType: string | null; imageCount: number; digest: Buffer; model: string }> {
  const unsupported = () => new Error(`only model=${[...policy.allowed].join('|')} is supported`)
  if ((contentType ?? '').toLowerCase().includes('application/json')) {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    if (typeof parsed.model !== 'string' || !policy.allowed.has(parsed.model)) throw unsupported()
    const model = parsed.model
    const imageCount = clampImageCount(parsed.n)
    parsed.n = imageCount
    const digest = createHash('sha256').update('native\0json\0', 'utf8').update(stableStringify(parsed), 'utf8').digest()
    return { body: JSON.stringify(parsed), contentType: 'application/json', imageCount, digest, model }
  }
  const form = await new Response(new Uint8Array(body), { headers: { 'content-type': contentType ?? '' } }).formData()
  const models = form.getAll('model')
  if (models.length !== 1 || typeof models[0] !== 'string' || !policy.allowed.has(models[0])) throw unsupported()
  const model = models[0]
  const imageCount = clampImageCount(form.get('n'))
  form.set('n', String(imageCount))
  // Digest over sorted (field, value) pairs + file bytes — boundary-independent,
  // so two logically identical multipart retries hash the same. Blobs are
  // re-readable, hashing does not consume the form we forward. Insertion order is
  // deterministic for identical requests; a stable sort by key keeps same-key
  // entries in that order.
  const entries: Array<[string, FormDataEntryValue]> = []
  form.forEach((value, key) => entries.push([key, value]))
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const hash = createHash('sha256').update('native\0form\0', 'utf8')
  for (const [key, val] of entries) {
    hash.update(`\0${key}\0`, 'utf8')
    if (typeof val === 'string') hash.update(val, 'utf8')
    else hash.update(Buffer.from(await val.arrayBuffer()))
  }
  return { body: form, contentType: null, imageCount, digest: hash.digest(), model }
}

type AnnotatedImageRequest = {
  jobId: string
  prompt: string
  width: number
  height: number
  sourceBase64: string
  // annotated 携带用户 mask;outpaint 无 mask,改带 outpaint.aspect(relay 合成)。
  maskBase64?: string
  outpaint?: { aspect: OutpaintAspect }
  /** Optional explicit model (OCV5-587); must be in the relay allowlist. */
  model?: string
}

export function parseAnnotatedImageRequest(body: Buffer): AnnotatedImageRequest {
  const value = JSON.parse(body.toString('utf8')) as Partial<AnnotatedImageRequest>
  const isOutpaint = value.outpaint !== undefined
  if (
    typeof value.jobId !== 'string' || !/^[0-9a-f]{32}$/.test(value.jobId)
    || typeof value.prompt !== 'string' || value.prompt.trim().length < 1 || value.prompt.length > 8_000
    || !Number.isInteger(value.width) || !Number.isInteger(value.height)
    || (value.width ?? 0) < 1 || (value.height ?? 0) < 1
    || (value.width ?? 0) * (value.height ?? 0) > 16_777_216
    || typeof value.sourceBase64 !== 'string'
    || (value.model !== undefined && (typeof value.model !== 'string' || !IMAGE_MODEL_RE.test(value.model)))
  ) {
    throw new Error('invalid annotated image request')
  }
  if (isOutpaint) {
    // outpaint 分支:aspect 必须是五枚举之一;有无 mask 都忽略(不需要用户 mask)。
    if (!value.outpaint || typeof value.outpaint !== 'object' || !isOutpaintAspect(value.outpaint.aspect)) {
      throw new Error('invalid outpaint aspect')
    }
  } else if (typeof value.maskBase64 !== 'string') {
    throw new Error('invalid annotated image request')
  }
  return value as AnnotatedImageRequest
}

const PREFLIGHT_COOLDOWN_POLL_DELAYS_MS = [0, 40, 100, 200, 400, 700, 900] as const

function parseOptionalDate(raw: Date | string | null | undefined): Date | null {
  if (raw == null) return null
  const d = raw instanceof Date ? raw : new Date(raw)
  return Number.isFinite(d.getTime()) ? d : null
}

function isAutoRecoverableCooldownReason(reason: string | null | undefined): boolean {
  return reason !== 'auth' && reason !== 'credential'
}

type PreflightCooldownRecoveryResult =
  | { kind: 'active'; binding: CodexRelayBindingRow; switched: boolean; waitedMs: number; halfOpened: boolean }
  | { kind: 'aborted'; waitedMs: number }
  | { kind: 'binding_changed'; status: 401 | 409 | 503; code: string; message: string }
  | { kind: 'unavailable'; binding: CodexRelayBindingRow; cooldownRemainingMs: number | null; waitedMs: number; outcome: string }

type PreflightBindingPollResult =
  | { kind: 'active'; binding: CodexRelayBindingRow }
  | { kind: 'aborted' }
  | { kind: 'binding_changed'; status: 401 | 409 | 503; code: string; message: string }
  | { kind: 'pending'; binding: CodexRelayBindingRow }

type PreflightRecoveryDeps = Pick<
  CodexRelayDeps,
  | 'db'
  | 'healthTracker'
  | 'triggerCodexDisableFanout'
  | 'preflightCooldownWaitMs'
  | 'preflightCooldownJitterMs'
  | 'nowMs'
  | 'sleepMs'
>

function validateRefreshedBinding(
  row: CodexRelayBindingRow | null,
  expectedUserId: bigint,
): { ok: true; binding: CodexRelayBindingRow } | { ok: false; status: 401 | 409 | 503; code: string; message: string } {
  if (!row) return { ok: false, status: 409, code: 'CONTAINER_BINDING_CHANGED', message: 'container row vanished' }
  if (row.userId !== expectedUserId) return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'container identity verification failed' }
  if (row.state !== 'active') return { ok: false, status: 409, code: 'CONTAINER_BINDING_CHANGED', message: 'container is not active' }
  if (row.codexAccountId === null) return { ok: false, status: 503, code: 'NO_BOUND_CODEX_ACCOUNT', message: 'container has no codex account bound' }
  return { ok: true, binding: row }
}

function isUsableActiveCodexBinding(row: CodexRelayBindingRow, originalGroupId: bigint | null): boolean {
  if (!isCodexAccountProvider(row.provider) || row.accountStatus !== 'active' || row.codexAccountId === null) return false
  if (originalGroupId !== null && row.accountGroupId != null && row.accountGroupId !== originalGroupId) return false
  return true
}

function computeRemainingMs(until: Date | null | undefined, nowMs: () => number): number | null {
  return until != null ? Math.max(0, until.getTime() - nowMs()) : null
}

async function tryHalfOpenExpiredCodex(deps: PreflightRecoveryDeps): Promise<void> {
  if (deps.healthTracker?.halfOpen) {
    await deps.healthTracker.halfOpen().catch(() => {})
  }
  if (deps.db.halfOpenExpiredCodexCooldowns) {
    await deps.db.halfOpenExpiredCodexCooldowns().catch(() => 0)
  }
}

async function pollForActiveCodexBinding(args: {
  containerId: number
  expectedUserId: bigint
  originalGroupId: bigint | null
  initialBinding: CodexRelayBindingRow
  delays: readonly number[]
  signal: AbortSignal
  deps: PreflightRecoveryDeps
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<PreflightBindingPollResult> {
  let latest = args.initialBinding
  for (const ms of args.delays) {
    if (args.signal.aborted) return { kind: 'aborted' }
    if (ms > 0) {
      try {
        await args.sleep(ms, args.signal)
      } catch {
        if (args.signal.aborted) return { kind: 'aborted' }
        throw new Error('preflight cooldown poll sleep failed')
      }
    }
    if (args.signal.aborted) return { kind: 'aborted' }
    const checked = validateRefreshedBinding(await args.deps.db.readContainerBinding(args.containerId), args.expectedUserId)
    if (!checked.ok) return { kind: 'binding_changed', status: checked.status, code: checked.code, message: checked.message }
    latest = checked.binding
    if (isUsableActiveCodexBinding(latest, args.originalGroupId)) {
      return { kind: 'active', binding: latest }
    }
  }
  return { kind: 'pending', binding: latest }
}

async function waitAndRecoverShortCooldown(args: {
  containerId: number
  expectedUserId: bigint
  originalAccountId: bigint
  originalGroupId: bigint | null
  current: CodexRelayBindingRow
  targetUntil: Date
  targetAccountId: bigint | null
  targetRemainingMs: number
  startedAt: number
  signal: AbortSignal
  deps: PreflightRecoveryDeps
  nowMs: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  jitterMs: () => number
  userLog: Logger
}): Promise<PreflightCooldownRecoveryResult> {
  const { containerId, expectedUserId, originalAccountId, originalGroupId, targetUntil, startedAt, signal, deps, nowMs, sleep } = args
  const sleepDurationMs = args.targetRemainingMs + Math.max(0, args.jitterMs())
  args.userLog.info('codex_preflight_cooldown_waiting', {
    codexAccountId: String(args.current.codexAccountId),
    targetAccountId: args.targetAccountId !== null ? String(args.targetAccountId) : null,
    cooldownRemainingMs: args.targetRemainingMs,
    waitMs: sleepDurationMs,
  })
  try {
    if (sleepDurationMs > 0) await sleep(sleepDurationMs, signal)
  } catch {
    if (signal.aborted) return { kind: 'aborted', waitedMs: Math.max(0, nowMs() - startedAt) }
    throw new Error('preflight cooldown wait sleep failed')
  }
  if (signal.aborted) return { kind: 'aborted', waitedMs: Math.max(0, nowMs() - startedAt) }

  await tryHalfOpenExpiredCodex(deps)
  const checked = validateRefreshedBinding(await deps.db.readContainerBinding(containerId), expectedUserId)
  if (!checked.ok) return { kind: 'binding_changed', status: checked.status, code: checked.code, message: checked.message }
  let current = checked.binding
  if (isUsableActiveCodexBinding(current, originalGroupId)) {
    return {
      kind: 'active',
      binding: current,
      switched: current.codexAccountId !== originalAccountId,
      waitedMs: Math.max(0, nowMs() - startedAt),
      halfOpened: true,
    }
  }
  if (deps.triggerCodexDisableFanout && current.codexAccountId !== null) {
    deps.triggerCodexDisableFanout(current.codexAccountId)
    const polled = await pollForActiveCodexBinding({
      containerId, expectedUserId, originalGroupId, initialBinding: current,
      delays: PREFLIGHT_COOLDOWN_POLL_DELAYS_MS, signal, deps, sleep,
    })
    if (polled.kind === 'aborted') return { kind: 'aborted', waitedMs: Math.max(0, nowMs() - startedAt) }
    if (polled.kind === 'binding_changed') return polled
    if (polled.kind === 'active') {
      return {
        kind: 'active',
        binding: polled.binding,
        switched: polled.binding.codexAccountId !== originalAccountId,
        waitedMs: Math.max(0, nowMs() - startedAt),
        halfOpened: true,
      }
    }
    current = polled.binding
  }
  return {
    kind: 'unavailable',
    binding: current,
    cooldownRemainingMs: computeRemainingMs(current.cooldownUntil, nowMs) ?? computeRemainingMs(targetUntil, nowMs),
    waitedMs: Math.max(0, nowMs() - startedAt),
    outcome: 'still_unavailable_after_wait',
  }
}

function selectShortCooldownTarget(
  current: CodexRelayBindingRow,
  probe: CodexGroupCooldownProbe | null,
): { until: Date | null; accountId: bigint | null } {
  if (probe?.shortestCooldownUntil) {
    return { until: probe.shortestCooldownUntil, accountId: probe.shortestCooldownAccountId }
  }
  if (current.accountStatus === 'cooldown' && current.cooldownUntil != null && isAutoRecoverableCooldownReason(current.cooldownReason)) {
    return { until: current.cooldownUntil, accountId: current.codexAccountId }
  }
  return { until: null, accountId: null }
}

/**
 * OCV5-1485: Pre-flight recovery when the bound Codex account is in `cooldown`.
 */
async function recoverPreflightCooldownBinding(args: {
  req: IncomingMessage
  res: ServerResponse
  containerId: number
  expectedUserId: bigint
  initialBinding: CodexRelayBindingRow
  deps: PreflightRecoveryDeps
  userLog: Logger
}): Promise<PreflightCooldownRecoveryResult> {
  const { req, res, containerId, expectedUserId, deps, userLog } = args
  const nowMs = deps.nowMs ?? (() => Date.now())
  const sleep = deps.sleepMs ?? waitForImageRetry
  const waitWindowMs = deps.preflightCooldownWaitMs ?? (DEFAULT_POLICY.rateLimitBaseMs + 5_000)
  const jitterMs = deps.preflightCooldownJitterMs ?? (() => 100 + Math.floor(Math.random() * 150))
  const startedAt = nowMs()
  let current = args.initialBinding
  const originalAccountId = current.codexAccountId!
  const originalGroupId = current.accountGroupId ?? null

  const preflightAbort = new AbortController()
  const onAbort = () => preflightAbort.abort()
  req.once('aborted', onAbort)
  res.once('close', onAbort)
  if (req.aborted || res.closed || res.destroyed || res.writableEnded || Boolean(req.socket?.destroyed)) {
    preflightAbort.abort()
  }

  try {
    if (preflightAbort.signal.aborted) return { kind: 'aborted', waitedMs: 0 }

    if (
      current.cooldownUntil != null &&
      isAutoRecoverableCooldownReason(current.cooldownReason) &&
      current.cooldownUntil.getTime() <= nowMs()
    ) {
      await tryHalfOpenExpiredCodex(deps)
      const checked = validateRefreshedBinding(await deps.db.readContainerBinding(containerId), expectedUserId)
      if (!checked.ok) return { kind: 'binding_changed', status: checked.status, code: checked.code, message: checked.message }
      current = checked.binding
      if (isUsableActiveCodexBinding(current, originalGroupId)) {
        return { kind: 'active', binding: current, switched: current.codexAccountId !== originalAccountId, waitedMs: Math.max(0, nowMs() - startedAt), halfOpened: true }
      }
    }

    let probe = deps.db.probeGroupCodexAvailability
      ? await deps.db.probeGroupCodexAvailability(originalGroupId).catch(() => null)
      : null
    if (deps.triggerCodexDisableFanout && current.codexAccountId !== null && (probe === null || probe.hasActiveAccount)) {
      deps.triggerCodexDisableFanout(current.codexAccountId)
      const polled = await pollForActiveCodexBinding({
        containerId, expectedUserId, originalGroupId, initialBinding: current,
        delays: PREFLIGHT_COOLDOWN_POLL_DELAYS_MS, signal: preflightAbort.signal, deps, sleep,
      })
      if (polled.kind === 'aborted') return { kind: 'aborted', waitedMs: Math.max(0, nowMs() - startedAt) }
      if (polled.kind === 'binding_changed') return polled
      if (polled.kind === 'active') {
        return { kind: 'active', binding: polled.binding, switched: polled.binding.codexAccountId !== originalAccountId, waitedMs: Math.max(0, nowMs() - startedAt), halfOpened: false }
      }
      current = polled.binding
      if (deps.db.probeGroupCodexAvailability) {
        probe = await deps.db.probeGroupCodexAvailability(originalGroupId).catch(() => probe)
      }
    }

    const target = selectShortCooldownTarget(current, probe)
    const targetRemainingMs = computeRemainingMs(target.until, nowMs)
    if (target.until !== null && targetRemainingMs !== null && targetRemainingMs <= waitWindowMs) {
      return await waitAndRecoverShortCooldown({
        containerId, expectedUserId, originalAccountId, originalGroupId, current,
        targetUntil: target.until, targetAccountId: target.accountId, targetRemainingMs,
        startedAt, signal: preflightAbort.signal, deps, nowMs, sleep, jitterMs, userLog,
      })
    }

    const cooldownRemainingMs = computeRemainingMs(current.cooldownUntil, nowMs) ?? targetRemainingMs
    const outcome = !isAutoRecoverableCooldownReason(current.cooldownReason)
      ? 'auth_cooldown_not_waitable'
      : targetRemainingMs !== null && targetRemainingMs > waitWindowMs
        ? 'cooldown_exceeds_wait_window'
        : 'no_recoverable_account'
    return { kind: 'unavailable', binding: current, cooldownRemainingMs, waitedMs: Math.max(0, nowMs() - startedAt), outcome }
  } finally {
    req.off('aborted', onAbort)
    res.off('close', onAbort)
  }
}

async function ensureActiveBoundCodexAccount(args: {
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  containerId: number
  expectedUserId: bigint
  binding: CodexRelayBindingRow
  deps: PreflightRecoveryDeps
  userLog: Logger
  cancelReservedImage: (code: string) => Promise<void>
}): Promise<{ ok: true; binding: CodexRelayBindingRow; switched: boolean } | { ok: false }> {
  const { req, res, requestId, containerId, expectedUserId, deps, userLog, cancelReservedImage } = args
  let binding = args.binding
  if (binding.codexAccountId === null) {
    await cancelReservedImage('account_unavailable')
    userLog.warn('no_bound_account')
    sendJsonError(res, 503, 'NO_BOUND_CODEX_ACCOUNT', 'container has no codex account bound', requestId)
    return { ok: false }
  }
  if (isCodexAccountProvider(binding.provider) && binding.accountStatus === 'cooldown') {
    const previousAccountId = binding.codexAccountId
    const recovery = await recoverPreflightCooldownBinding({
      req, res, containerId, expectedUserId, initialBinding: binding, deps, userLog,
    })
    if (recovery.kind === 'aborted') {
      await cancelReservedImage('client_aborted')
      userLog.info('bound_account_cooldown_wait_aborted', {
        codexAccountId: String(previousAccountId),
        waitedMs: recovery.waitedMs,
      })
      return { ok: false }
    }
    if (recovery.kind === 'binding_changed') {
      await cancelReservedImage('account_unavailable')
      sendJsonError(res, recovery.status, recovery.code, recovery.message, requestId)
      return { ok: false }
    }
    if (recovery.kind === 'active') {
      userLog.info(recovery.switched ? 'codex_preflight_cooldown_switched' : 'codex_preflight_cooldown_recovered', {
        fromAccountId: String(previousAccountId),
        codexAccountId: String(recovery.binding.codexAccountId),
        waitedMs: recovery.waitedMs,
        halfOpened: recovery.halfOpened,
      })
      return { ok: true, binding: recovery.binding, switched: recovery.switched }
    }
    binding = recovery.binding
    await cancelReservedImage('account_unavailable')
    userLog.warn('bound_account_not_active', {
      code: 'CODEX_ACCOUNT_NOT_ACTIVE',
      codexAccountId: String(binding.codexAccountId),
      provider: binding.provider,
      accountStatus: binding.accountStatus,
      cooldownReason: binding.cooldownReason ?? null,
      cooldownRemainingMs: recovery.cooldownRemainingMs,
      waitedMs: recovery.waitedMs,
      recoveryOutcome: recovery.outcome,
    })
    sendJsonError(res, 503, 'CODEX_ACCOUNT_NOT_ACTIVE', 'bound codex account is not active', requestId, {
      codexAccountId: String(binding.codexAccountId),
      accountStatus: binding.accountStatus,
      cooldownRemainingMs: recovery.cooldownRemainingMs,
    })
    return { ok: false }
  }
  if (!isCodexAccountProvider(binding.provider) || binding.accountStatus !== 'active') {
    const cooldownRemainingMs = computeRemainingMs(binding.cooldownUntil, deps.nowMs ?? (() => Date.now()))
    await cancelReservedImage('account_unavailable')
    userLog.warn('bound_account_not_active', {
      code: 'CODEX_ACCOUNT_NOT_ACTIVE',
      codexAccountId: String(binding.codexAccountId),
      provider: binding.provider,
      accountStatus: binding.accountStatus,
      cooldownReason: binding.cooldownReason ?? null,
      cooldownRemainingMs,
    })
    sendJsonError(res, 503, 'CODEX_ACCOUNT_NOT_ACTIVE', 'bound codex account is not active', requestId, {
      codexAccountId: String(binding.codexAccountId),
      accountStatus: binding.accountStatus,
      cooldownRemainingMs,
    })
    return { ok: false }
  }
  return { ok: true, binding, switched: false }
}

async function queryGroupCodexAvailability(groupId: bigint | null): Promise<CodexGroupCooldownProbe> {
  const channel = accountPoolChannelFor('codex')
  const params: unknown[] = []
  const where = [`provider = 'codex'`, `status IN ('active', 'cooldown')`]
  if (channel !== null) {
    params.push(channel)
    where.push(`runtime_channel = $${params.length}`)
  }
  if (groupId !== null) {
    params.push(String(groupId))
    where.push(`group_id = $${params.length}`)
  }
  const r = await query<
    {
      id: string
      status: string
      cooldown_until: Date | string | null
      cooldown_reason: string | null
    } & AccountQuotaSnapshot
  >(
    `SELECT id::text AS id, status, cooldown_until, cooldown_reason,
            quota_5h_pct, quota_5h_resets_at, quota_7d_pct, quota_7d_resets_at, quota_updated_at
       FROM claude_accounts
      WHERE ${where.join(' AND ')}`,
    params,
  )
  const now = new Date()
  let hasActiveAccount = false
  let shortestCooldownUntil: Date | null = null
  let shortestCooldownAccountId: bigint | null = null
  for (const row of r.rows) {
    if (row.status === 'active') {
      if (!isQuotaHardExhausted(row, now)) hasActiveAccount = true
      continue
    }
    if (row.status === 'cooldown' && isAutoRecoverableCooldownReason(row.cooldown_reason)) {
      const until = parseOptionalDate(row.cooldown_until)
      if (until !== null && (shortestCooldownUntil === null || until.getTime() < shortestCooldownUntil.getTime())) {
        shortestCooldownUntil = until
        shortestCooldownAccountId = BigInt(row.id)
      }
    }
  }
  return { hasActiveAccount, shortestCooldownUntil, shortestCooldownAccountId }
}

async function halfOpenExpiredCodexRows(): Promise<number> {
  const channel = accountPoolChannelFor('codex')
  const params: unknown[] = []
  const where = [
    "provider = 'codex'",
    "status = 'cooldown'",
    'cooldown_until IS NOT NULL',
    'cooldown_until <= NOW()',
    "(cooldown_reason IS NULL OR cooldown_reason NOT IN ('auth', 'credential'))",
  ]
  if (channel !== null) {
    params.push(channel)
    where.push(`runtime_channel = $${params.length}`)
  }
  const r = await query(
    `UPDATE claude_accounts
        SET status = 'active',
            health_score = 50,
            cooldown_until = NULL,
            cooldown_reason = NULL,
            next_probe_at = NULL,
            updated_at = NOW()
      WHERE ${where.join(' AND ')}`,
    params,
  )
  return r.rowCount ?? 0
}

export function makeDefaultCodexRelayDb(): CodexRelayDb {
  return {
    async readContainerBinding(containerId) {
      const r = await query<{
        codex_account_id: string | null
        user_id: string
        state: string
        provider: string | null
        account_status: string | null
        account_group_id: string | null
        cooldown_until: Date | string | null
        cooldown_reason: string | null
      }>(
        `SELECT ac.codex_account_id::text AS codex_account_id,
                ac.user_id::text AS user_id,
                ac.state,
                ca.provider,
                ca.status AS account_status,
                ca.group_id::text AS account_group_id,
                ca.cooldown_until,
                ca.cooldown_reason
           FROM agent_containers ac -- state selected above; handler rejects non-active
           LEFT JOIN claude_accounts ca ON ca.id = ac.codex_account_id
          WHERE ac.id = $1 AND ac.runtime_channel = $2 AND ac.runtime_kind = 'docker'`,
        [containerId, getRuntimeChannel()],
      )
      if (!r.rows[0]) return null
      const row = r.rows[0]
      return {
        codexAccountId: row.codex_account_id === null ? null : BigInt(row.codex_account_id),
        userId: BigInt(row.user_id),
        state: row.state,
        provider: row.provider,
        accountStatus: row.account_status,
        accountGroupId: row.account_group_id == null ? null : BigInt(row.account_group_id),
        cooldownUntil: parseOptionalDate(row.cooldown_until),
        cooldownReason: row.cooldown_reason ?? null,
      }
    },
    probeGroupCodexAvailability: queryGroupCodexAvailability,
    halfOpenExpiredCodexCooldowns: halfOpenExpiredCodexRows,
  }
}

export function makeCodexRelayHandler(deps: CodexRelayDeps): CodexRelayHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'internalCodexRelay' })
  const verifyRequest = makeContainerRequestVerifier(deps.identityRepo)
  const envUpstreamBaseUrl = deps.upstreamBaseUrl ?? readCodexUpstreamBaseUrl()
  // Validate once at construction; invalid env should fail loudly during boot
  // rather than at first user request.
  new URL(envUpstreamBaseUrl)
  // 非 route 路径支持的上游集合:official 常量 + env base(v3 api_relay 兼容)。
  const upstreamBaseUrls = resolveCodexRelayUpstreamBases(envUpstreamBaseUrl)
  const resolveDispatcher = deps.resolveDispatcher ?? (async (accountId: bigint) => {
    const r = await resolveCodexAccountEgressDispatcher(accountId)
    return {
      accountId: r.accountId,
      proxyId: r.proxyId,
      dispatcher: r.dispatcher,
      acceptLanguage: r.acceptLanguage,
    }
  })
  const resolveRoute = deps.resolveRouteContext ?? resolveCodexRouteContext
  const markCredentialFailure = deps.markCredentialFailure ?? markRelayCredentialFailure
  const markCredentialSuccess = deps.markCredentialSuccess ?? markRelayCredentialSuccess
  const readBoundAccountAccessToken = deps.readBoundAccountAccessToken ?? (async (accountId: bigint) => {
    const snap = await getCodexTokenSnapshot(accountId)
    if (!snap) return null
    // 代注只需要 access token;refresh 材料立即清零,不出本闭包。
    if (snap.refresh) zeroBuffer(snap.refresh)
    return snap.token
  })
  const fetchImpl = deps.fetchImpl ?? fetch
  const image2Enabled = deps.image2Enabled ?? legacyImage2Enabled()
  const imageModelPolicy = deps.imageModelPolicy ?? parseImageModelPolicy(undefined, (msg) => log.warn(msg))
  const imageAttempts = new Map<string, number[]>()
  const modelsFallbackCache = new CodexModelsFallbackCache()
  const handoffs = new CodexHandoffs()
  const modelsCacheHmacKey = randomBytes(32)
  const officialUpstreamUrl = new URL(CODEX_OFFICIAL_UPSTREAM_BASE_URL)
  const officialModelsPath = `${officialUpstreamUrl.pathname.replace(/\/+$/, '')}/models`
  let activeImageHeavyWork = 0

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const relayReceivedAt = performance.now()
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    const method = req.method ?? 'GET'
    const reqLog = log.child({
      requestId, ...egressTraceFields(req), hostUuid: ctx.hostUuid, boundIp: ctx.boundIp, method,
    })

    const routeReq = parseRouteRelayUrl(req.url ?? '/', method)
    if ('error' in routeReq) {
      sendJsonError(res, routeReq.error.status, routeReq.error.code, routeReq.error.message, requestId)
      return
    }
    let mapped: ReturnType<typeof mapCodexRelayUrl> | null = null
    const auxStub = routeReq.route === false ? matchCodexBenignAuxStub(req.url ?? '/', method) : null
    if (routeReq.route === false && !auxStub) {
      mapped = mapCodexRelayUrlMulti(req.url ?? '/', method, upstreamBaseUrls)
      if ('error' in mapped) {
        if (mapped.error.code === 'PATH_NOT_ALLOWED' || mapped.error.code === 'BAD_PATH') {
          let pathname = req.url ?? '/'
          try {
            pathname = new URL(req.url ?? '/', 'http://internal').pathname
          } catch {
            /* keep raw */
          }
          reqLog.warn('codex_relay_path_rejected', {
            path: pathname,
            method,
            code: mapped.error.code,
          })
        }
        sendJsonError(res, mapped.error.status, mapped.error.code, mapped.error.message, requestId)
        return
      }
    }

    let identity: Awaited<ReturnType<typeof verifyRequest>>
    try {
      identity = await verifyRequest(req, ctx)
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        reqLog.warn('identity_failed', { errcode: err.code })
        sendJsonError(res, 401, 'UNAUTHORIZED', 'container identity verification failed', requestId)
        return
      }
      throw err
    }

    const userLog = reqLog.child({ uid: identity.userId, containerId: identity.containerId })

    let binding: CodexRelayBindingRow | null
    try {
      binding = await deps.db.readContainerBinding(identity.containerId)
    } catch (err) {
      userLog.error('binding_read_failed', { err: err as Error })
      sendJsonError(res, 500, 'INTERNAL', 'container binding read failed', requestId)
      return
    }
    if (!binding) {
      userLog.warn('binding_missing_after_identity')
      sendJsonError(res, 409, 'CONTAINER_BINDING_CHANGED', 'container row vanished', requestId)
      return
    }
    if (binding.userId !== BigInt(identity.userId)) {
      userLog.error('identity_userid_mismatch', { rowUid: String(binding.userId) })
      sendJsonError(res, 401, 'UNAUTHORIZED', 'container identity verification failed', requestId)
      return
    }
    if (binding.state !== 'active') {
      userLog.warn('container_not_active', { state: binding.state })
      sendJsonError(res, 409, 'CONTAINER_BINDING_CHANGED', 'container is not active', requestId)
      return
    }
    if (auxStub) {
      res.statusCode = auxStub.status
      if (auxStub.contentType) res.setHeader('Content-Type', auxStub.contentType)
      res.end(auxStub.body)
      return
    }

    const mappedSuffix = routeReq.route === false && mapped && !('error' in mapped) ? mapped.suffix : routeReq.route === true ? routeReq.suffix : ''
    const isResponsesPost = method === 'POST' && mappedSuffix === '/responses'
    const stepBudgetStore = deps.codexInflightBudget ?? deps.preCheckRedis?.codexInflightBudget
    const stepReadBalance = deps.readBalance
    let activeFrozenPricings: ActiveCodexJournalPricing[] = []
    if (isResponsesPost && stepBudgetStore && stepReadBalance) {
      const uid = BigInt(identity.userId)
      const frozenPromise = deps.pgPool
        ? loadActiveCodexJournalPricings(deps.pgPool, uid)
        : Promise.resolve<ActiveCodexJournalPricing[]>([])
      let spendable: bigint
      let inflight: bigint
      try {
        ;[spendable, inflight, activeFrozenPricings] = await Promise.all([
          stepReadBalance(uid),
          stepBudgetStore.getInflightCost(uid),
          frozenPromise,
        ])
      } catch (err) {
        userLog.error('codex_step_budget_check_failed', {
          err: err instanceof Error ? err.message : String(err),
        })
        sendJsonError(res, 503, 'CODEX_BILLING_UNAVAILABLE', 'codex billing balance check unavailable', requestId)
        return
      }
      if (spendable - inflight <= 0n) {
        userLog.warn('codex_step_budget_exhausted', {
          spendable: spendable.toString(),
          inflight: inflight.toString(),
        })
        sendJsonError(
          res,
          402,
          'ERR_INSUFFICIENT_CREDITS',
          'INSUFFICIENT_CREDITS: 积分已用完，本次运行已自动停止',
          requestId,
          {
            type: 'insufficient_credits',
            spendable: spendable.toString(),
            inflight: inflight.toString(),
          },
        )
        return
      }
    }
    const preflightAnnotated = method === 'POST' && mappedSuffix === '/images/annotated-edits'
    const preflightImage = method === 'POST' && (
      mappedSuffix === '/images/generations' || mappedSuffix === '/images/edits' || preflightAnnotated
    )
    const annotatedJobHeader = req.headers['x-openclaude-image-job']
    const preflightJobId = preflightAnnotated && typeof annotatedJobHeader === 'string' && /^[0-9a-f]{32}$/.test(annotatedJobHeader)
      ? annotatedJobHeader
      : null
    const preflightNative = preflightImage && !preflightAnnotated
    const preflightOperation: 'annotated_edit' | 'native_image' | null = !preflightImage
      ? null
      : preflightAnnotated ? 'annotated_edit' : 'native_image'
    // native imagegen 请求体在预检读一次:内容哈希 → 稳定幂等 request_id(codex 无
    // x-request-id;同图同 prompt 同 n 的重试命中已完成缓存零重复扣费),并拿到 clamp 后
    // 的 n 供精确预留 50×n。req 流只能读一次,规范化后的 body 存下游 isImageRequest 复用。
    let nativeNormalized: Awaited<ReturnType<typeof normalizeNativeImageRequest>> | null = null
    let preflightImageRequestId: string | null = null
    let preflightImageCount = 1
    let imageReservation: ReservationHandle | null = null
    let didInsertImageReservation = false
    if (preflightImage) {
      if (!deps.pgPool || !deps.preCheckRedis) {
        sendJsonError(res, 503, 'IMAGE_BILLING_UNAVAILABLE', 'image billing unavailable', requestId)
        return
      }
      if (preflightNative) {
        try {
          nativeNormalized = await normalizeNativeImageRequest(
            await readBoundedBody(req),
            typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
            imageModelPolicy,
          )
        } catch (err) {
          sendJsonError(res, 400, 'INVALID_IMAGE_REQUEST', err instanceof Error ? err.message : 'invalid image request', requestId)
          return
        }
        preflightImageCount = nativeNormalized.imageCount
        preflightImageRequestId = `native:${nativeNormalized.digest.toString('hex')}`
      } else {
        preflightImageRequestId = preflightJobId ? `image-job:${preflightJobId}` : null
      }
      if (!preflightImageRequestId || !preflightOperation) {
        sendJsonError(res, 400, 'INVALID_IMAGE_REQUEST', 'missing stable image job id', requestId)
        return
      }
      const cached = await getCompletedImageUsage(deps.pgPool, {
        userId: BigInt(identity.userId), requestId: preflightImageRequestId,
      }).catch(() => null)
      if (cached) {
        await releasePreCheck(deps.preCheckRedis, {
          userId: String(identity.userId), requestId: preflightImageRequestId,
        }).catch(() => {})
        res.statusCode = 200
        res.setHeader('Content-Type', cached.contentType)
        res.end(cached.responseBody)
        return
      }
      if (!image2Enabled) {
        userLog.warn('image2_disabled')
        sendJsonError(res, 503, 'IMAGE2_DISABLED', 'Image 2 is temporarily unavailable', requestId)
        return
      }
      const now = Date.now()
      if (imageAttempts.size > 10_000) {
        for (const [uid, attempts] of imageAttempts) {
          const live = attempts.filter((at) => now - at < 10 * 60_000)
          if (live.length === 0) imageAttempts.delete(uid)
          else imageAttempts.set(uid, live)
        }
      }
      const attemptKey = String(identity.userId)
      const recentAttempts = (imageAttempts.get(attemptKey) ?? []).filter((at) => now - at < 10 * 60_000)
      if (recentAttempts.length >= 20) {
        sendJsonError(res, 429, 'IMAGE_ATTEMPT_LIMIT', 'too many Image 2 attempts; try again later', requestId)
        return
      }
      recentAttempts.push(now)
      imageAttempts.set(attemptKey, recentAttempts)
      try {
        const imageUsage = await reserveImageUsage(deps.pgPool, {
          userId: BigInt(identity.userId), containerId: identity.containerId,
          requestId: preflightImageRequestId, jobId: preflightJobId,
          operation: preflightOperation, imageCount: preflightImageCount,
          model: nativeNormalized?.model ?? imageModelPolicy.editDefault,
        })
        didInsertImageReservation = true
        if (!imageUsage.alreadyCharged) {
          imageReservation = (await preCheckExactCost(deps.preCheckRedis, {
            userId: identity.userId, requestId: preflightImageRequestId,
            maxCost: IMAGE2_UNIT_COST * BigInt(preflightImageCount),
          })).reservation
        }
      } catch (err) {
        if (didInsertImageReservation) {
          await markImageUsage(deps.pgPool, {
            userId: BigInt(identity.userId), containerId: identity.containerId,
            requestId: preflightImageRequestId, jobId: preflightJobId,
            operation: preflightOperation, status: 'failed', errorCode: 'precheck_failed',
          }).catch(() => {})
        }
        if (imageReservation) await releasePreCheck(deps.preCheckRedis, imageReservation).catch(() => {})
        if (err instanceof PreCheckInsufficientCreditsError) {
          sendJsonError(res, 402, 'ERR_INSUFFICIENT_CREDITS', err.message, requestId)
        } else if (err instanceof ImageDailyLimitError) {
          sendJsonError(res, 429, 'IMAGE_DAILY_LIMIT', err.message, requestId)
        } else if ((err as { code?: string }).code === '23505') {
          const racedCache = await getCompletedImageUsage(deps.pgPool, {
            userId: BigInt(identity.userId), requestId: preflightImageRequestId,
          }).catch(() => null)
          if (racedCache) {
            res.statusCode = 200
            res.setHeader('Content-Type', racedCache.contentType)
            res.end(racedCache.responseBody)
          } else if (isImageConcurrencyLimit(err)) {
            sendJsonError(res, 409, 'IMAGE_CONCURRENCY_LIMIT', 'Image 2 concurrency limit reached; wait for a slot', requestId)
          } else {
            sendJsonError(res, 409, 'IMAGE_REQUEST_IN_PROGRESS', 'this Image 2 request is already running', requestId)
          }
        } else {
          userLog.error('image_preflight_failed', { err: err as Error })
          sendJsonError(res, 500, 'IMAGE_BILLING_FAILED', 'image billing preflight failed', requestId)
        }
        return
      }
    }
    const cancelReservedImage = async (errorCode: string): Promise<void> => {
      if (didInsertImageReservation && preflightImageRequestId && preflightOperation && deps.pgPool) {
        await markImageUsage(deps.pgPool, {
          userId: BigInt(identity.userId), containerId: identity.containerId,
          requestId: preflightImageRequestId, jobId: preflightJobId,
          operation: preflightOperation, status: 'failed', errorCode,
        }).catch(() => {})
      }
      if (imageReservation && deps.preCheckRedis) {
        await releasePreCheck(deps.preCheckRedis, imageReservation).catch(() => {})
        imageReservation = null
      }
    }

    let egress: CodexRelayDispatcherInfo | null = null
    let routeContext: ResolvedCodexRouteContext | null = null
    let mappedUrl: { url: string; upstreamHost: string; upstreamPath: string }
    // 非 route 路径的上游 Authorization 来源(B5/3b):
    //   container         — 容器带了 x-openclaude-upstream-authorization,原样转发;
    //                        上游 401 → 记日志 + 401 透传 fail-closed,绝不改用
    //                        DB token 静默重试(防掩盖 codex auth 行为漂移)。
    //   account_fallback  — 容器没带 → 按绑定账号 DB 读 access token 代注;
    //                        读不到 / 解密失败 → 503 fail-closed。
    let hadContainerUpstreamAuth = false
    let containerUpstreamAuth: string | null = null
    let fallbackAccessToken: Buffer | null = null
    let handoffKey: string | undefined
    let staleAuth = false
    if (routeReq.route === true) {
      try {
        routeContext = await resolveRoute({
          token: routeReq.token,
          containerId: identity.containerId,
          userId: BigInt(identity.userId),
        })
      } catch (err) {
        await cancelReservedImage('route_unavailable')
        userLog.warn('route_context_read_failed', { err: err instanceof Error ? err.message : String(err) })
        sendJsonError(res, 503, 'CODEX_ROUTE_UNAVAILABLE', 'codex route unavailable', requestId)
        return
      }
      if (!routeContext) {
        await cancelReservedImage('route_unavailable')
        userLog.warn('route_context_unavailable')
        sendJsonError(res, 503, 'CODEX_ROUTE_UNAVAILABLE', 'codex route unavailable', requestId)
        return
      }
      mappedUrl = mapRouteContextUrl(routeContext, routeReq.suffix, routeReq.search)
    } else {
      const ensured = await ensureActiveBoundCodexAccount({
        req,
        res,
        requestId,
        containerId: identity.containerId,
        expectedUserId: BigInt(identity.userId),
        binding,
        deps,
        userLog,
        cancelReservedImage,
      })
      if (!ensured.ok) return
      binding = ensured.binding
      const preflightSwitched = ensured.switched

      try {
        egress = await resolveDispatcher(binding.codexAccountId!)
      } catch (err) {
        await cancelReservedImage('egress_unavailable')
        const fields = err instanceof CodexEgressError
          ? { code: err.code, proxyId: err.details.proxyId ?? null }
          : { code: 'unknown', proxyId: null }
        userLog.warn('egress_unavailable', {
          codexAccountId: String(binding.codexAccountId),
          ...fields,
        })
        sendJsonError(res, 503, 'CODEX_EGRESS_UNAVAILABLE', 'codex account egress unavailable', requestId)
        return
      }
      mappedUrl = mapped as Exclude<typeof mapped, null | { error: unknown }>

      if (method === 'POST' && mappedSuffix === '/responses' && binding.accountGroupId != null &&
          mappedUrl.upstreamHost === officialUpstreamUrl.host &&
          mappedUrl.upstreamPath === officialUpstreamUrl.pathname + '/responses' && hasCodexTurnId(req)) {
        handoffKey = handoffs.key(req, identity, binding.accountGroupId)
        staleAuth = handoffs.matches(handoffKey, binding.codexAccountId!)
      }
      if (preflightSwitched) {
        if (handoffKey) handoffs.remember(handoffKey, binding.codexAccountId!)
        const rawAuth = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
        if (typeof rawAuth === 'string' && rawAuth.trim().length > 0) {
          staleAuth = true
        }
      }
      const upstreamAuthRaw = staleAuth ? undefined : req.headers[CODEX_UPSTREAM_AUTH_HEADER]
      hadContainerUpstreamAuth =
        typeof upstreamAuthRaw === 'string' && upstreamAuthRaw.trim().length > 0
      containerUpstreamAuth = hadContainerUpstreamAuth ? (upstreamAuthRaw as string) : null
      if (!hadContainerUpstreamAuth) {
        try {
          fallbackAccessToken = await readBoundAccountAccessToken(binding.codexAccountId!)
        } catch (err) {
          await cancelReservedImage('token_unavailable')
          userLog.warn('auth_fallback_token_read_failed', {
            codexAccountId: String(binding.codexAccountId),
            err: err instanceof Error ? err.message : String(err),
          })
          sendJsonError(res, 503, 'CODEX_ACCOUNT_TOKEN_UNAVAILABLE', 'codex account token unavailable', requestId)
          return
        }
        if (fallbackAccessToken === null || fallbackAccessToken.length === 0) {
          await cancelReservedImage('token_unavailable')
          userLog.warn('auth_fallback_token_missing', {
            codexAccountId: String(binding.codexAccountId),
          })
          sendJsonError(res, 503, 'CODEX_ACCOUNT_TOKEN_UNAVAILABLE', 'codex account token unavailable', requestId)
          return
        }
        userLog.info('auth_fallback_injected', {
          codexAccountId: String(binding.codexAccountId),
        })
      }
    }

    const controller = new AbortController()
    const abort = () => controller.abort()
    let detachBodyAbort: (() => void) | undefined
    req.once('aborted', abort)
    res.once('close', abort)

    const logForAccount = (egress: CodexRelayDispatcherInfo | null) => userLog.child({
      ...codexThreadFields(req.headers),
      codexAccountId: egress ? String(egress.accountId) : null,
      relayCredentialId: routeContext ? String(routeContext.credential.id) : null,
      proxyId: egress ? String(egress.proxyId) : null,
      upstreamHost: mappedUrl.upstreamHost,
      upstreamPath: mappedUrl.upstreamPath,
    })

    let relayLog = logForAccount(egress)
    const isAnnotatedImageRequest = method === 'POST' && mappedSuffix === '/images/annotated-edits'
    const isImageRequest = method === 'POST' && (
      mappedSuffix === '/images/generations'
      || mappedSuffix === '/images/edits'
      || isAnnotatedImageRequest
    )
    let imageRequestBody: BodyInit | null = null
    let responsesRequestBody: BodyInit | null = null
    let responsesRequestTempDir: string | null = null
    let imageRequestContentType: string | null = null
    let imageRequestId: string | null = null
    let imageOperation: 'annotated_edit' | 'native_image' | null = null
    // Native requests carry their own (allowlisted) model; annotated edits may name
    // one explicitly, otherwise the configured edit default (OCV5-587).
    let imageModel: string = nativeNormalized?.model ?? imageModelPolicy.editDefault
    let annotatedJob: ImageEditJob | null = null
    let annotatedPrepared: Awaited<ReturnType<typeof prepareImageEdit>> | null = null
    let outpaintPrepared: Awaited<ReturnType<typeof prepareImageOutpaint>> | null = null
    let annotatedTempDir: string | null = null
    let imageHeavySlot = false
    // 上游图片失败归类(task 3):非 2xx 分支据 body 前缀判类,catch 里据此选 client
    // 状态码 + code,gateway 再本地化成人话文案。
    let imageUpstreamFailureCode: ImageUpstreamFailureCode | null = null
    let imageFailureCode: string | null = null
    let activeImageAttemptId: bigint | null = null
    let activeImageAttemptNo = 0
    let imageUpstreamSucceeded = false

    const apiReplay = method === 'POST' && mappedSuffix === '/responses' && routeReq.route &&
      routeContext?.credential.wire_api === 'responses' && routeContext.credential.preferred_auth_method === 'apikey'
    const replayBody = apiReplay || (handoffKey && deps.healthTracker && deps.triggerCodexDisableFanout)
      ? createCodexReplayBody(req) : undefined
    const needsBailianVisionCompat = method === 'POST'
      && mappedSuffix === '/responses'
      && routeContext?.modelId === 'qwen3.8-max'
      && routeContext.credential.model_provider === 'bailian'
      && routeContext.credential.wire_api === 'responses'
    if (needsBailianVisionCompat && routeContext) {
      try {
        const spooled = await spoolBailianCodexResponseBody(req, replayBody)
        responsesRequestTempDir = spooled.tempDir
        if (spooled.mayContainVisionToolOutput) {
          const promoted = promoteBailianCodexVisionToolOutputs(await readFile(spooled.path))
          if (promoted.promotedImageCount > 0) {
            responsesRequestBody = promoted.body.toString('utf8')
            relayLog.info('bailian_codex_vision_tool_outputs_promoted', {
              promotedImageCount: promoted.promotedImageCount,
            })
          }
        }
        responsesRequestBody ??= createReadStream(spooled.path) as unknown as BodyInit
      } catch (err) {
        replayBody?.dispose()
        zeroBuffer(routeContext.apiKey)
        if (fallbackAccessToken) zeroBuffer(fallbackAccessToken)
        if (responsesRequestTempDir) {
          await rm(responsesRequestTempDir, { recursive: true, force: true }).catch(() => {})
          responsesRequestTempDir = null
        }
        if (!controller.signal.aborted) {
          sendJsonError(res, 400, 'INVALID_CODEX_RELAY_REQUEST', 'codex relay request body could not be read', requestId)
        }
        return
      }
    }

    if (isImageRequest) {
      if (activeImageHeavyWork >= 4) {
        await cancelReservedImage('server_busy')
        if (fallbackAccessToken) zeroBuffer(fallbackAccessToken)
        sendJsonError(res, 429, 'IMAGE_SERVER_BUSY', 'Image 2 is busy; try again shortly', requestId)
        return
      }
      activeImageHeavyWork++
      imageHeavySlot = true
      imageRequestId = preflightImageRequestId
      imageOperation = preflightOperation
      try {
        if (isAnnotatedImageRequest) {
          const input = parseAnnotatedImageRequest(await readBoundedBody(req, 80 * 1024 * 1024))
          if (input.jobId !== preflightJobId) throw new Error('annotated image job id mismatch')
          if (input.model !== undefined && !imageModelPolicy.allowed.has(input.model)) {
            throw new Error(`only model=${[...imageModelPolicy.allowed].join('|')} is supported`)
          }
          imageModel = input.model ?? imageModelPolicy.editDefault
          const source = await decodeValidatedImageBase64(input.sourceBase64)
          if (!source) throw new Error('source is not a valid image')
          const normalizedSource = await sharp(source).rotate().png().toBuffer({ resolveWithObject: true })
          if (normalizedSource.info.width !== input.width || normalizedSource.info.height !== input.height) {
            throw new Error('source dimensions differ')
          }
          annotatedTempDir = await mkdtemp(join(tmpdir(), 'oc-image2-'))
          const sourcePath = join(annotatedTempDir, 'source.png')
          const outputPath = join(annotatedTempDir, 'output.png')
          await writeFile(sourcePath, normalizedSource.data, { mode: 0o600 })
          // Both shapes bill as annotated_edit(50 credits;reserve/settle 不变);
          // only the prepare geometry differs — outpaint synthesises its own mask
          // from the source footprint, annotated uses the user's drawn mask.
          let preparedImage: Buffer
          let preparedMask: Buffer
          let preparedApi: string
          if (input.outpaint) {
            const inputHash = createHash('sha256')
              .update(`${imageModel}\0outpaint\0`, 'utf8')
              .update(`${input.outpaint.aspect}\0`, 'utf8')
              .update(`${input.width}x${input.height}\0`, 'utf8')
              .update(input.prompt.trim(), 'utf8')
              .update('\0', 'utf8')
              .update(normalizedSource.data)
              .digest()
            await bindImageInputHash(deps.pgPool!, {
              userId: BigInt(identity.userId),
              requestId: imageRequestId!,
              inputHash,
            })
            annotatedJob = {
              version: 1, jobId: input.jobId, sourcePath, maskPath: '', guidePath: '', outputPath,
              width: input.width, height: input.height, createdAt: new Date().toISOString(),
            }
            outpaintPrepared = await prepareImageOutpaint(annotatedJob, input.outpaint.aspect)
            preparedImage = outpaintPrepared.image
            preparedMask = outpaintPrepared.mask
            preparedApi = outpaintPrepared.target.api
          } else {
            const mask = await decodeValidatedImageBase64(input.maskBase64!)
            if (!mask) throw new Error('source or mask is not a valid image')
            const maskMeta = await sharp(mask).metadata()
            if (
              maskMeta.width !== input.width || maskMeta.height !== input.height
              || maskMeta.format !== 'png'
            ) throw new Error('source and mask dimensions differ')
            const inputHash = createHash('sha256')
              .update(`${imageModel}\0annotated_edit\0`, 'utf8')
              .update(`${input.width}x${input.height}\0`, 'utf8')
              .update(input.prompt.trim(), 'utf8')
              .update('\0', 'utf8')
              .update(normalizedSource.data)
              .update(mask)
              .digest()
            await bindImageInputHash(deps.pgPool!, {
              userId: BigInt(identity.userId),
              requestId: imageRequestId!,
              inputHash,
            })
            const maskPath = join(annotatedTempDir, 'mask.png')
            await writeFile(maskPath, mask, { mode: 0o600 })
            annotatedJob = {
              version: 1, jobId: input.jobId, sourcePath, maskPath, guidePath: '', outputPath,
              width: input.width, height: input.height, createdAt: new Date().toISOString(),
            }
            annotatedPrepared = await prepareImageEdit(annotatedJob)
            preparedImage = annotatedPrepared.image
            preparedMask = annotatedPrepared.mask
            preparedApi = annotatedPrepared.target.api
          }
          // 上游 chatgpt.com/backend-api/codex/images/edits 是 codex 后端(非公开
          // OpenAI multipart 端点):只收 application/json —— multipart 会被 400
          // {"detail":"Unsupported content type"} 拒(实测 + 生产 egress 日志证实)。
          // 且该端点不接受独立 `mask` 字段(会被静默忽略),遮罩必须写进图像自身的
          // alpha 通道(透明=可编辑),与 OpenAI images / codex 原生 image_gen 的
          // transparency-as-mask 语义一致。preparedMask 的 alpha 已按遮罩合成
          // (annotated=选区透明,outpaint=外扩带透明,其余不透明),叠到 preparedImage
          // 的 RGB 上得到带 alpha 遮罩的单张图,以 data URL 送出。
          const maskAlpha = await sharp(preparedMask).extractChannel(3).raw().toBuffer()
          const rgb = await sharp(preparedImage).removeAlpha().raw().toBuffer({ resolveWithObject: true })
          const maskedImage = await sharp(rgb.data, {
            raw: { width: rgb.info.width, height: rgb.info.height, channels: 3 },
          })
            .joinChannel(maskAlpha, { raw: { width: rgb.info.width, height: rgb.info.height, channels: 1 } })
            .png()
            .toBuffer()
          imageRequestBody = JSON.stringify({
            model: imageModel,
            prompt: input.prompt.trim(),
            n: 1,
            size: preparedApi,
            images: [{ image_url: `data:image/png;base64,${maskedImage.toString('base64')}` }],
          })
          imageRequestContentType = 'application/json'
          const upstreamUrl = new URL(mappedUrl.url)
          upstreamUrl.pathname = upstreamUrl.pathname.replace(/\/images\/annotated-edits$/, '/images/edits')
          mappedUrl = { ...mappedUrl, url: upstreamUrl.toString(), upstreamPath: upstreamUrl.pathname }
        } else {
          // native imagegen:请求体已在预检读并规范化(内容哈希幂等 + n clamp),此处复用,
          // 绝不重读 req(流已消费)。
          if (!nativeNormalized) throw new Error('native image request not normalized')
          imageRequestBody = nativeNormalized.body
          imageRequestContentType = nativeNormalized.contentType
        }
      } catch (err) {
        if (didInsertImageReservation && imageRequestId && imageOperation) {
          await markImageUsage(deps.pgPool!, {
            userId: BigInt(identity.userId), containerId: identity.containerId,
            requestId: imageRequestId, jobId: annotatedJob?.jobId ?? preflightJobId,
            operation: imageOperation, status: 'failed', errorCode: 'invalid_request',
          }).catch(() => {})
        }
        if (imageReservation) await releasePreCheck(deps.preCheckRedis!, imageReservation).catch(() => {})
        if (annotatedTempDir) await rm(annotatedTempDir, { recursive: true, force: true }).catch(() => {})
        if (imageHeavySlot) {
          activeImageHeavyWork--
          imageHeavySlot = false
        }
        if (fallbackAccessToken) zeroBuffer(fallbackAccessToken)
        sendJsonError(res, 400, 'INVALID_IMAGE_REQUEST', err instanceof Error ? err.message : 'invalid image request', requestId)
        return
      }
    }

    let upstreamStartedAt = 0
    const observeResponses = method === 'POST' && mappedSuffix === '/responses' && !needsBailianVisionCompat
    const trackStepBudget = isResponsesPost && Boolean(stepBudgetStore && deps.pricing)
    const tapResponsesSse = observeResponses || trackStepBudget
    const observeModels = method === 'GET' && mappedSuffix === '/models'
    const observeRequest = observeResponses || observeModels
    // Personal route only, with bound account, trace and server-issued request id.
    const nativeHint = observeResponses && deps.settleOnClientClose === true && egress &&
      egressTraceFields(req).traceId && req.headers[REQUEST_ID_HEADER] === undefined
      ? codexNativeDispatchHint(req.headers) : undefined
    let observedRequestModel: string | null = routeContext?.modelId ?? null
    let observedRequestServiceTier: string | null = null
    // Server-owned per-invocation step id (never derived from caller x-request-id,
    // preventing duplicate header collisions from overwriting prior steps in Redis).
    const stepBudgetId = randomBytes(16).toString('hex')
    const pendingStepBudgetRecords: Array<Promise<unknown>> = []
    let sawSseObservationSkipped = false
    let sawStepUsage = false
    const observeTiming = (fields: Record<string, number | string | null>): void => {
      if (fields.stage === 'request_context') {
        if (!observedRequestModel && typeof fields.requestModel === 'string' && fields.requestModel) {
          observedRequestModel = fields.requestModel
        }
        if (typeof fields.requestedServiceTier === 'string' && fields.requestedServiceTier) {
          observedRequestServiceTier = fields.requestedServiceTier
        }
      } else if (fields.stage === 'sse_observation_skipped') {
        sawSseObservationSkipped = true
      } else if (fields.stage === 'usage_unobserved' && trackStepBudget) {
        relayLog.error('codex_step_usage_unobserved_on_terminal_chunk', {})
        pendingStepBudgetRecords.push(
          Promise.reject(new Error('CODEX_STEP_USAGE_UNOBSERVED')),
        )
      } else if (
        trackStepBudget
        && stepBudgetStore
        && deps.pricing
        && (fields.stage === 'usage' || fields.stage === 'native_terminal')
      ) {
        sawStepUsage = true
        const computed = computeCodexStepCostDetailed({
          pricing: deps.pricing,
          frozenPricings: activeFrozenPricings,
          modelId: observedRequestModel,
          responseModel: typeof fields.responseModel === 'string' ? fields.responseModel : null,
          serviceTier:
            (typeof fields.responseServiceTier === 'string' ? fields.responseServiceTier : null)
            ?? observedRequestServiceTier,
          inputTokens: typeof fields.inputTokens === 'number' ? fields.inputTokens : null,
          outputTokens: typeof fields.outputTokens === 'number' ? fields.outputTokens : null,
          cachedInputTokens: typeof fields.cachedInputTokens === 'number' ? fields.cachedInputTokens : null,
          cacheWriteTokens: typeof fields.cacheWriteTokens === 'number' ? fields.cacheWriteTokens : null,
          reasoningTokens: typeof fields.reasoningTokens === 'number' ? fields.reasoningTokens : null,
        })
        if (computed.hasTokens && !computed.pricingResolved) {
          relayLog.error('codex_step_pricing_unavailable', {
            modelId: observedRequestModel,
            responseModel: typeof fields.responseModel === 'string' ? fields.responseModel : null,
          })
          pendingStepBudgetRecords.push(
            Promise.reject(new Error('CODEX_STEP_PRICING_UNAVAILABLE')),
          )
        } else if (computed.costCredits > 0n) {
          pendingStepBudgetRecords.push(
            stepBudgetStore.recordStepCost({
              userId: BigInt(identity.userId),
              stepId: stepBudgetId,
              costCredits: computed.costCredits,
            }),
          )
        }
      }
      try {
        relayLog.info('codex_relay_timing', {
          operation: observeModels ? 'models' : 'responses',
          ...(fields.stage === 'upstream_dispatch' ? nativeHint : {}),
          timeOrigin: fields.stage === 'upstream_dispatch' || String(fields.stage).startsWith('request_')
            ? 'relay_received' : 'fetch_invoked',
          ...fields,
        })
      } catch { /* observation must never change transport or billing */ }
    }
    try {
      const headers = buildUpstreamHeaders(
        req,
        egress?.acceptLanguage ? { acceptLanguageOverride: egress.acceptLanguage } : undefined,
      )
      if (imageRequestContentType) headers.set('content-type', imageRequestContentType)
      // 仅 FormData(native imagegen 的 multipart 透传)需删掉容器带来的 content-type,
      // 让 undici 依据重新序列化的 FormData 生成带 boundary 的 multipart 头。annotated
      // 与 native-json 都已在上面显式 set application/json,绝不能删 —— 否则上游收不到
      // content-type 会 400 "Unsupported content type"。
      if (imageRequestBody instanceof FormData) headers.delete('content-type')
      const init: RequestInit & { dispatcher?: unknown; duplex?: 'half' } = {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD'
          ? undefined
          : imageRequestBody ?? responsesRequestBody ?? (observeResponses
            ? req.pipe(codexRequestTiming(observeTiming, () => performance.now(), relayReceivedAt, undefined, replayBody)) as unknown as BodyInit
            : req as unknown as BodyInit),
        dispatcher: egress?.dispatcher,
        duplex: 'half',
        signal: controller.signal,
      }
      if (routeContext) {
        const apiKey = routeContext.apiKey
        try {
          init.headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers as HeadersInit)
          ;(init.headers as Headers).set('authorization', `Bearer ${apiKey.toString('utf8')}`)
        } finally {
          zeroBuffer(apiKey)
        }
      }
      if (fallbackAccessToken !== null) {
        try {
          if (staleAuth) {
            if (!projectReplacement(headers, fallbackAccessToken)) {
              sendJsonError(res, 503, 'CODEX_ACCOUNT_TOKEN_UNAVAILABLE', 'codex account token unavailable', requestId)
              return
            }
            res.setHeader(CODEX_REPLAYED_HEADER, '1')
          } else {
            headers.set('authorization', `Bearer ${fallbackAccessToken.toString('utf8')}`)
          }
        } finally {
          zeroBuffer(fallbackAccessToken)
          fallbackAccessToken = null
        }
      }
      let outgoingHeaders = init.headers instanceof Headers
        ? init.headers
        : new Headers(init.headers as HeadersInit)
      init.headers = outgoingHeaders
      const fetchUpstream = async (): Promise<Response> => {
        if (isImageRequest) {
          if (!imageRequestId || !deps.pgPool) throw new Error('image attempt reservation missing')
          // Failure classification is per fetch attempt. A prior 429 must not
          // leak into a second attempt that fails before receiving a Response.
          imageUpstreamFailureCode = null
          imageFailureCode = null
          const attempt = await beginImageUpstreamAttempt(deps.pgPool, {
            userId: BigInt(identity.userId),
            requestId: imageRequestId,
          })
          activeImageAttemptId = attempt.attemptId
          activeImageAttemptNo = attempt.attemptNo
          relayLog.info('image_upstream_attempt_started', { attempt: attempt.attemptNo })
        }
        upstreamStartedAt = performance.now()
        const fetchInvokedAtMs = Date.now()
        const pending = fetchImpl(mappedUrl.url, init)
        if (observeRequest) observeTiming({ stage: 'upstream_dispatch', atEpochMs: fetchInvokedAtMs, elapsedMs: upstreamStartedAt - relayReceivedAt })
        return pending
      }
      const mappedSearch = (() => {
        try { return new URL(mappedUrl.url).search } catch { return '' }
      })()
      const isOfficialCodexModels =
        observeModels &&
        !routeContext &&
        egress !== null &&
        mappedUrl.upstreamHost === officialUpstreamUrl.host &&
        mappedUrl.upstreamPath === officialModelsPath
      const modelsCacheKey = isOfficialCodexModels
        ? buildCodexModelsCacheKey({
            hmacKey: modelsCacheHmacKey,
            authHeader: outgoingHeaders.get('authorization'),
            workspaceId: outgoingHeaders.get('chatgpt-account-id'),
            accountId: egress!.accountId,
            usedFallbackToken: !hadContainerUpstreamAuth,
            search: mappedSearch,
          })
        : null
      const isTransientModelsStatus = (status: number): boolean => status >= 500 || status === 429

      let upstream: Response
      if (isOfficialCodexModels) {
        let firstRes: Response | null = null
        let modelsErr: unknown = null
        try {
          firstRes = await fetchUpstream()
        } catch (err) {
          modelsErr = err
        }
        if (
          (modelsErr !== null && !controller.signal.aborted) ||
          (firstRes !== null && isTransientModelsStatus(firstRes.status))
        ) {
          if (firstRes) {
            await firstRes.body?.cancel().catch(() => {})
            firstRes = null
          }
          if (controller.signal.aborted) {
            throw modelsErr ?? new DOMException('request aborted', 'AbortError')
          }
          await waitForImageRetry(200, controller.signal)
          modelsErr = null
          try {
            firstRes = await fetchUpstream()
          } catch (err) {
            modelsErr = err
          }
        }
        if (modelsErr !== null || (firstRes !== null && isTransientModelsStatus(firstRes.status))) {
          const cachedModels = !controller.signal.aborted
            ? modelsFallbackCache.get(modelsCacheKey)
            : null
          if (cachedModels) {
            if (firstRes) await firstRes.body?.cancel().catch(() => {})
            observeTiming({
              stage: 'fallback_cache_hit',
              elapsedMs: performance.now() - upstreamStartedAt,
              bodyBytes: cachedModels.byteLength,
            })
            relayLog.warn('relay_models_fallback_cache_hit', {
              status: firstRes ? firstRes.status : null,
              bodyBytes: cachedModels.byteLength,
            })
            res.statusCode = 200
            res.setHeader('x-openclaude-relay-request-id', requestId)
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(cachedModels)
            return
          }
          if (modelsErr !== null) throw modelsErr
        }
        upstream = firstRes as Response
      } else {
        upstream = await fetchUpstream()
      }
      if (isImageRequest && upstream.status === 429) {
        imageUpstreamFailureCode = 'IMAGE_UPSTREAM_RATE_LIMITED'
        if (activeImageAttemptId && imageRequestId && deps.pgPool) {
          await finishImageUpstreamAttempt(deps.pgPool, {
            userId: BigInt(identity.userId), requestId: imageRequestId,
            attemptId: activeImageAttemptId, outcome: 'failed',
            errorCode: imageUpstreamFailureCode,
          })
        }
        const retryDelayMs = image429RetryDelayMs(upstream.headers)
        if (retryDelayMs !== null && imageRequestId && deps.pgPool) {
          await upstream.body?.cancel().catch(() => {})
          relayLog.info('image_upstream_retry', {
            failureCode: 'IMAGE_UPSTREAM_RATE_LIMITED',
            nextAttempt: activeImageAttemptNo + 1,
            retryDelayMs,
          })
          await waitForImageRetry(retryDelayMs, controller.signal)
          upstream = await fetchUpstream()
        }
      }
      let buffered429Body: Buffer | null = null
      let extraCodexHeader: Awaited<ReturnType<typeof handleOfficialCodex429>> = null
      if (egress && !routeContext && mappedSuffix === '/responses') {
        // Only the refused HTTP call is repeated. No stream or tool can be replayed here.
        for (let attempt = 0; upstream.status === 429; attempt++) {
          const contentLen429 = Number(upstream.headers.get('content-length') ?? '0')
          if (!Number.isFinite(contentLen429) || contentLen429 <= 1024 * 1024) {
            try {
              buffered429Body = await readBoundedResponseBody(upstream, 1024 * 1024)
            } catch {
              /* bounded 429 body read failed; continue with empty buffer */
              buffered429Body = Buffer.alloc(0)
            }
          }
          extraCodexHeader = await handleOfficialCodex429({
            accountId: egress.accountId,
            hadContainerUpstreamAuth,
            containerUpstreamAuth,
            headers: upstream.headers,
            bodyBytes: buffered429Body,
            readBoundAccountAccessToken,
            healthTracker: deps.healthTracker,
            triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
            pgPool: deps.pgPool,
            relayLog,
          })
          if (!extraCodexHeader?.replay || !handoffKey || binding.accountGroupId == null || !buffered429Body ||
              !canHandoffRequest({ status: upstream.status, headers: upstream.headers, body: buffered429Body,
                attempt, signal: controller.signal, committed: res.headersSent || res.destroyed,
                explicitQuota: extraCodexHeader.replay })) break
          const bytes = replayBody?.take()
          if (!bytes) break
          const next = await waitForCodexReplacement({
            req, ctx, identity, group: binding.accountGroupId, from: egress.accountId,
            db: deps.db, verifyRequest,
            resolveDispatcher, readBoundAccountAccessToken, signal: controller.signal,
          })
          if (!next || res.headersSent || res.destroyed || controller.signal.aborted) break

          relayLog.info('codex_quota_handoff', { nextAccountId: String(next.egress.accountId) })
          handoffs.remember(handoffKey, next.egress.accountId)
          egress = next.egress
          relayLog = logForAccount(egress)
          outgoingHeaders = next.headers
          init.headers = outgoingHeaders
          init.dispatcher = egress.dispatcher
          init.body = bytes as unknown as BodyInit
          hadContainerUpstreamAuth = false
          containerUpstreamAuth = null
          buffered429Body = null
          extraCodexHeader = null
          res.setHeader(CODEX_REPLAYED_HEADER, '1')
          upstream = await fetchUpstream()
          init.body = undefined
        }
      }
      let routeQuota = false
      if (apiReplay && routeContext && routeReq.route && replayBody) {
        const rejectedRoute = routeContext
        // The API key belongs to the active route, not to the OAuth container.
        // CAS the existing token instead of minting a new lease or retrying a turn.
        for (let attempt = 0; attempt <= 1 && (upstream.status === 429 || upstream.status === 402); attempt++) {
          const refusal = {
            status: upstream.status, headers: upstream.headers, body: await readHandoffPreview(upstream),
          }
          routeQuota = isQuotaRefusal(refusal)
          if (!canHandoffRequest({ ...refusal, attempt, signal: controller.signal,
            committed: res.headersSent || res.destroyed })) break
          const bytes = replayBody.take(codexTransportModelId(rejectedRoute.modelId))
          if (!bytes) break
          const owner = await verifyRequest(req, ctx).catch(() => null)
          if (owner?.containerId !== identity.containerId || owner.userId !== identity.userId) break
          const next: ResolvedCodexRouteContext | null = await (deps.rebindApiRoute ?? rebindCodexApiRoute)({
            token: routeReq.token, userId: BigInt(identity.userId), containerId: identity.containerId,
            route: rejectedRoute, previousAuth: outgoingHeaders.get('authorization') ?? '', signal: controller.signal,
          }).catch(() => null)
          if (!next) break
          try {
            if (controller.signal.aborted || res.destroyed || res.headersSent) break
            outgoingHeaders = new Headers(outgoingHeaders)
            for (const name of ['chatgpt-account-id', 'openai-project', 'openai-organization', 'x-codex-turn-state', 'x-codex-routing-hint']) {
              outgoingHeaders.delete(name)
            }
            outgoingHeaders.set('authorization', `Bearer ${next.apiKey.toString('utf8')}`)
          } finally { zeroBuffer(next.apiKey) }
          void markCredentialFailure(rejectedRoute.credential.id, `http_${upstream.status}`,
            classifyHttpOutcome(upstream.status, upstream.headers, new Date(), { quotaHint: true })).catch(() => {})
          void upstream.body?.cancel().catch(() => {})
          relayLog.info('codex_api_quota_handoff', { nextCredentialId: String(next.credential.id) })
          routeContext = next
          routeQuota = false
          relayLog = logForAccount(null)
          init.headers = outgoingHeaders
          // A promoted Bailian payload already contains the generated companion
          // message. Never promote it twice or replay the untransformed source.
          init.body = typeof responsesRequestBody === 'string' ? responsesRequestBody : bytes as unknown as BodyInit
          if (hasCodexTurnId(req)) res.setHeader(CODEX_REPLAYED_HEADER, '1')
          upstream = await fetchUpstream()
          init.body = undefined
        }
      }
      replayBody?.dispose()
      if (observeRequest) observeTiming({ stage: 'headers', elapsedMs: performance.now() - upstreamStartedAt,
        status: upstream.status,
        contentType: !upstream.headers.has('content-type') ? 'missing'
          : upstream.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ? 'sse'
          : upstream.headers.get('content-type')?.toLowerCase().includes('application/json') ? 'json' : 'other',
      })
      relayLog.info('relay_upstream_response', {
        status: upstream.status,
        forwardedCodexTurnState: outgoingHeaders.has('x-codex-turn-state'),
        forwardedResponsesLite: outgoingHeaders.has('x-openai-internal-codex-responses-lite'),
      })
      if (routeContext) {
        if (isRelayCredentialFailureStatus(upstream.status)) {
          void markCredentialFailure(
            routeContext.credential.id,
            `http_${upstream.status}`,
            classifyHttpOutcome(upstream.status, upstream.headers, new Date(), { quotaHint: routeQuota }),
          ).catch(() => {})
        } else {
          void markCredentialSuccess(routeContext.credential.id).catch(() => {})
        }
      }
      const officialAccountId = egress !== null && routeContext === null ? egress.accountId : null
      const isCodexResponsesEndpoint = mappedSuffix === '/responses'
      if (isImageRequest) {
        const bytes = await readBoundedResponseBody(upstream)
        if (officialAccountId !== null) {
          if (upstream.status >= 200 && upstream.status < 300) {
            if (deps.healthTracker) {
              void deps.healthTracker.onSuccess(officialAccountId).catch(() => {})
            }
            if (deps.pgPool) {
              const qh = parseCodexQuotaHeaders(upstream.headers, new Date())
              if (qh.snap) {
                void maybeUpdateAccountQuotaCodex(deps.pgPool, officialAccountId, qh.snap).catch(() => {})
              }
            }
          } else if (upstream.status === 429) {
            const extraHeader = await handleOfficialCodex429({
              accountId: officialAccountId,
              hadContainerUpstreamAuth,
              containerUpstreamAuth,
              headers: upstream.headers,
              bodyBytes: bytes,
              readBoundAccountAccessToken,
              healthTracker: deps.healthTracker,
              triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
              pgPool: deps.pgPool,
              relayLog,
            })
            if (extraHeader) {
              res.setHeader(extraHeader.name, extraHeader.value)
            }
          }
        }
        // annotated:decode 单张待合成图;native:校验上游恰好返回 n 张且每张合法(据此扣 50×n)。
        let generated: Buffer | null = null
        let nativeValid = false
        if (upstream.ok) {
          try {
            const parsed = JSON.parse(bytes.toString('utf8')) as { data?: Array<{ b64_json?: string }> }
            if (isAnnotatedImageRequest) {
              const encoded = parsed.data?.[0]?.b64_json
              if (parsed.data?.length === 1 && typeof encoded === 'string') {
                generated = await decodeValidatedImageBase64(encoded)
              }
            } else {
              const data = parsed.data
              if (Array.isArray(data) && data.length === preflightImageCount) {
                let allValid = true
                for (const item of data) {
                  if (typeof item?.b64_json !== 'string' || !(await decodeValidatedImageBase64(item.b64_json))) {
                    allValid = false
                    break
                  }
                }
                nativeValid = allValid
              }
            }
          } catch {}
        } else {
          // 只记录稳定分类和安全几何，不把供应商响应正文写入日志。
          imageUpstreamFailureCode = classifyImageUpstreamFailure(upstream.status, bytes)
          imageFailureCode = imageUpstreamFailureCode
          if (activeImageAttemptId && imageRequestId && deps.pgPool) {
            await finishImageUpstreamAttempt(deps.pgPool, {
              userId: BigInt(identity.userId), requestId: imageRequestId,
              attemptId: activeImageAttemptId, outcome: 'failed',
              errorCode: imageUpstreamFailureCode,
            })
          }
          relayLog.warn('image_upstream_non_2xx', {
            status: upstream.status,
            operation: imageOperation,
            annotated: isAnnotatedImageRequest,
            imageCount: preflightImageCount,
            requestedSize: annotatedPrepared?.target.api ?? outpaintPrepared?.target.api ?? null,
            imageJobId: annotatedJob?.jobId ?? null,
            failureCode: imageUpstreamFailureCode,
          })
        }
        const producedValid = isAnnotatedImageRequest ? generated !== null : nativeValid
        if (!producedValid) {
          if (!upstream.ok) throw new ImageUpstreamError(upstream.status)
          imageFailureCode = 'IMAGE_INVALID_RESPONSE'
          if (activeImageAttemptId && imageRequestId && deps.pgPool) {
            await finishImageUpstreamAttempt(deps.pgPool, {
              userId: BigInt(identity.userId), requestId: imageRequestId,
              attemptId: activeImageAttemptId, outcome: 'failed',
              errorCode: imageFailureCode,
            })
          }
          throw new Error('Image 2 returned an invalid image')
        }

        if (activeImageAttemptId && imageRequestId && deps.pgPool) {
          await finishImageUpstreamAttempt(deps.pgPool, {
            userId: BigInt(identity.userId), requestId: imageRequestId,
            attemptId: activeImageAttemptId, outcome: 'succeeded',
          })
        }
        imageUpstreamSucceeded = true

        let responseBody = bytes
        if (isAnnotatedImageRequest) {
          if (!annotatedJob || (!annotatedPrepared && !outpaintPrepared)) throw new Error('annotated edit preparation missing')
          if (controller.signal.aborted) throw new DOMException('image request aborted', 'AbortError')
          if (outpaintPrepared) {
            await compositeImageOutpaint(annotatedJob, generated!, outpaintPrepared)
          } else {
            await compositeImageEdit(annotatedJob, generated!, annotatedPrepared!)
          }
          const finalImage = await readFile(annotatedJob.outputPath)
          responseBody = Buffer.from(JSON.stringify({
            created: Math.floor(Date.now() / 1000),
            data: [{ b64_json: finalImage.toString('base64') }],
          }))
        }
        if (controller.signal.aborted) throw new DOMException('image request aborted', 'AbortError')
        const settled = await settleImageCharge(deps.pgPool!, {
          userId: BigInt(identity.userId),
          containerId: identity.containerId,
          requestId: imageRequestId!,
          jobId: annotatedJob?.jobId ?? null,
          operation: imageOperation!,
          imageCount: preflightImageCount,
          model: imageModel,
          responseBody,
        })
        if (imageReservation) {
          await releasePreCheck(deps.preCheckRedis!, imageReservation).catch(() => {})
          imageReservation = null
        }
        if (!settled.duplicate && deps.onImageCharge) {
          try {
            deps.onImageCharge(BigInt(identity.userId), {
              costCredits: (IMAGE2_UNIT_COST * BigInt(preflightImageCount)).toString(),
              balanceAfter: settled.balanceAfter?.toString() ?? null,
            })
          } catch (err) {
            relayLog.warn('image_charge_callback_failed', {
              errorClass: err instanceof Error ? 'Error' : typeof err,
            })
          }
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(responseBody)
        return
      }
      if (officialAccountId !== null && isCodexResponsesEndpoint) {
        if (upstream.status >= 200 && upstream.status < 300) {
          if (deps.healthTracker) {
            void deps.healthTracker.onSuccess(officialAccountId).catch(() => {})
          }
          if (deps.pgPool) {
            const qh = parseCodexQuotaHeaders(upstream.headers, new Date())
            if (qh.snap) {
              void maybeUpdateAccountQuotaCodex(deps.pgPool, officialAccountId, qh.snap).catch(() => {})
            }
          }
        } else if (upstream.status >= 500 && deps.healthTracker) {
          try {
            const updated = await deps.healthTracker.applyOutcome(officialAccountId, {
              kind: 'upstream_error',
              detail: `http_${upstream.status}`,
            })
            if (updated?.status === 'cooldown') {
              deps.triggerCodexDisableFanout?.(officialAccountId)
            }
          } catch {
            /* best-effort health update; never fail 5xx passthrough */
          }
        }
      }
      res.statusCode = upstream.status
      copyResponseHeaders(upstream.headers, res, requestId)
      if (extraCodexHeader) {
        res.setHeader(extraCodexHeader.name, extraCodexHeader.value)
      }
      if (egress !== null && upstream.status === 401 && hadContainerUpstreamAuth) {
        // fail-closed:容器自带的上游 Authorization 被上游拒 → 只记日志、401 原样
        // 透传。不允许在这里换 DB token 重试 —— 那会静默掩盖 codex CLI auth 行为
        // 漂移 / 容器 auth.json 与账号池的失同步。
        relayLog.warn('upstream_401_container_auth_fail_closed', {
          codexAccountId: String(egress.accountId),
        })
      }
      if (buffered429Body !== null) {
        if (observeRequest) {
          observeTiming({
            stage: 'body_complete',
            elapsedMs: performance.now() - upstreamStartedAt,
            bodyBytes: buffered429Body.byteLength,
          })
        }
        res.end(buffered429Body)
        return
      }
      if (!upstream.body) {
        if (observeRequest) observeTiming({ stage: 'body_complete', elapsedMs: performance.now() - upstreamStartedAt, bodyBytes: 0 })
        res.end()
        return
      }
      await new Promise<void>((resolve, reject) => {
        const body = Readable.fromWeb(upstream.body as any)
        body.on('error', reject)
        res.on('error', reject)
        res.on('finish', resolve)
        if (deps.settleOnClientClose) {
          // A client may disappear before fetch returns, or after response
          // headers without an upstream error. Neither path guarantees finish.
          // Only the original downstream abort can cancel this response; a
          // listener shutdown is not a client abort.
          const signal = controller.signal
          const stop = () => {
            if (res.writableFinished) return
            body.destroy()
            reject(new DOMException('relay client closed', 'AbortError'))
          }
          if (res.destroyed || req.aborted) abort()
          if (signal.aborted) return stop()
          signal.addEventListener('abort', stop, { once: true })
          detachBodyAbort = () => signal.removeEventListener('abort', stop)
        }
        if (tapResponsesSse) {
          // Some personal upstreams omit Content-Type on valid Responses
          // streams. Require independent SSE framing in that case. Explicit
          // non-SSE media types remain ineligible. Never rewrite the headers.
          const contentType = upstream.headers.get('content-type')
          const nativeEvidence = observeResponses && !!(nativeHint?.nativeMemberHint || nativeHint?.nativeRootHint) &&
            upstream.status === 200 && (contentType === null ? 'framed' :
              /^text\/event-stream(?:\s*;|$)/i.test(contentType))
          // Hold the terminal SSE chunk until Redis commits step cost so Codex CLI
          // cannot receive `response.completed` and dispatch step N+1 before Redis
          // reflects step N. Fail closed (abort stream) on Redis write/pricing error
          // or when an oversized skipped 200 SSE stream yields no parseable usage.
          const beforeChunkForward = trackStepBudget
            ? (flushing: boolean) => {
                const batch = pendingStepBudgetRecords.splice(0, pendingStepBudgetRecords.length)
                const unobservedSkippedUsage =
                  flushing && upstream.status === 200 && sawSseObservationSkipped && !sawStepUsage
                if (batch.length === 0 && !unobservedSkippedUsage) return undefined
                return Promise.all(batch).then(() => {
                  if (unobservedSkippedUsage) {
                    relayLog.error('codex_step_usage_unobserved_after_skip', {})
                    throw new Error('CODEX_STEP_USAGE_UNOBSERVED')
                  }
                })
              }
            : undefined
          const tap = codexResponseTiming(
            observeTiming,
            () => performance.now(),
            upstreamStartedAt,
            undefined,
            nativeEvidence,
            beforeChunkForward,
          )
          tap.on('error', (err) => {
            body.destroy()
            reject(err)
          })
          body.pipe(tap).pipe(res)
        } else if (observeModels) {
          const tap = codexBodyTiming(observeTiming, () => performance.now(), upstreamStartedAt)
          tap.on('error', reject)
          if (upstream.status === 200 && modelsCacheKey) {
            const cacheTap = createModelsCacheTap(MAX_CODEX_MODELS_CACHE_BYTES, (buf) => {
              if (!controller.signal.aborted) {
                modelsFallbackCache.putIfValid(modelsCacheKey, buf)
              }
            })
            cacheTap.on('error', reject)
            body.pipe(tap).pipe(cacheTap).pipe(res)
          } else {
            body.pipe(tap).pipe(res)
          }
        } else body.pipe(res)
      })
    } catch (err) {
      if (deps.preCheckRedis && imageReservation) await releasePreCheck(deps.preCheckRedis, imageReservation).catch(() => {})
      const aborted = controller.signal.aborted
      if (observeRequest && upstreamStartedAt) observeTiming({
        stage: aborted ? 'aborted' : 'failed', elapsedMs: performance.now() - upstreamStartedAt,
      })
      const stableFailureCode = aborted
        ? 'IMAGE_CLIENT_ABORT'
        : imageFailureCode
          ?? (err instanceof LedgerInsufficientCreditsError
            ? 'IMAGE_BILLING_INSUFFICIENT'
            : imageUpstreamSucceeded
              ? 'IMAGE_PROCESSING_FAILED'
              : imageUpstreamFailureCode
                ?? (err instanceof ImageUpstreamError
                  ? (err.status === 429 ? 'IMAGE_UPSTREAM_RATE_LIMITED' : err.status >= 500 ? 'IMAGE_UPSTREAM_FAILED' : 'IMAGE_UPSTREAM_REJECTED')
                  : 'IMAGE_RELAY_FAILED'))
      if (deps.pgPool && imageRequestId && activeImageAttemptId) {
        await finishImageUpstreamAttempt(deps.pgPool, {
          userId: BigInt(identity.userId), requestId: imageRequestId,
          attemptId: activeImageAttemptId,
          outcome: aborted ? 'cancelled' : 'failed',
          errorCode: stableFailureCode,
        }).catch(() => {})
      }
      if (deps.pgPool && imageRequestId && imageOperation) {
        await markImageUsage(deps.pgPool, {
          userId: BigInt(identity.userId), containerId: identity.containerId,
          requestId: imageRequestId, jobId: annotatedJob?.jobId ?? null, operation: imageOperation,
          status: 'failed', errorCode: stableFailureCode,
        }).catch(() => {})
      }
      if (aborted) return
      const failureClass = err instanceof ImageUpstreamError
        ? 'ImageUpstreamError'
        : err instanceof LedgerInsufficientCreditsError
          ? 'LedgerInsufficientCreditsError'
          : err instanceof Error
            ? 'Error'
            : typeof err
      relayLog.warn('relay_fetch_failed', {
        errorClass: failureClass,
        failureCode: isImageRequest ? stableFailureCode : 'RELAY_FAILED',
        // OCV5-365:只带错误名和系统 code(超时/重置/TLS 等),不带 message、body 或 header。
        ...relayErrorShape(err),
      })
      if (routeContext) {
        void markCredentialFailure(routeContext.credential.id, `relay_${failureClass}`).catch(() => {})
      }
      if (closeIfHeadersAlreadySent(res, err)) return
      if (err instanceof LedgerInsufficientCreditsError) {
        sendJsonError(res, 402, 'ERR_INSUFFICIENT_CREDITS', err.message, requestId)
      } else if (err instanceof ImageUpstreamError) {
        // 失败原因透传(task 3):把上游失败的粗粒度归类 code 带回,gateway 本地化文案。
        // 原始 upstream body 只在内存中归类，不透传也不记日志；这里只给稳定 code + 安全兜底文案。
        const code = imageUpstreamFailureCode
          ?? (err.status === 429 ? 'IMAGE_UPSTREAM_RATE_LIMITED' : err.status >= 500 ? 'IMAGE_UPSTREAM_FAILED' : 'IMAGE_UPSTREAM_REJECTED')
        const status = imageUpstreamClientStatus(code, err.status)
        sendJsonError(res, status, code, 'Image 2 upstream request was not accepted', requestId)
      } else {
        sendJsonError(res, 502, 'CODEX_RELAY_UPSTREAM_FAILED', 'codex upstream request failed', requestId)
      }
    } finally {
      replayBody?.dispose()
      detachBodyAbort?.()
      if (imageHeavySlot) activeImageHeavyWork--
      if (responsesRequestTempDir) await rm(responsesRequestTempDir, { recursive: true, force: true }).catch(() => {})
      if (annotatedTempDir) await rm(annotatedTempDir, { recursive: true, force: true }).catch(() => {})
      req.off('aborted', abort)
      res.off('close', abort)
    }
  }
}
