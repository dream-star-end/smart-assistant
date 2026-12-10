/**
 * OCV5-1172 — Site Payment Providers (`wechat_v3`, `hupijiao`, `dev_mock`).
 *
 * Security & financial invariants (#01/#02/#11/#14/#20/#21/#23):
 * - Domestic payment gateways always use `directEgressDispatcher()`.
 * - WeChat Pay V3 verifies BOTH callback signatures AND 2xx API response signatures (#23),
 *   enforces `wechatpay-serial === publicKeyId` whenever `publicKeyId` is configured,
 *   sends RFC3339 `time_expire` (#02), and distinguishes deterministic pre-acceptance rejects
 *   from unknown/retryable outcomes (5xx/429/timeout/ABNORMAL stay `refund_pending` / `pending`).
 * - WeChat Pay V3 refund `SUCCESS` strictly cross-validates `out_refund_no`, `out_trade_no`,
 *   `amount.refund`, and non-empty `refund_id` (#01 P0).
 * - Verified `paid` callbacks strictly require a non-empty `providerOrder` (#14).
 * - Hupijiao formats amounts with pure BigInt quotient/remainder (#21), stores pre-pay ID in
 *   `prepayRef` separate from final `providerOrder` (#14), and keeps refunds in `refund_pending` (#01).
 * - `dev_mock` is strictly gated to explicit `NODE_ENV=development|test` allowlist (#20).
 */

import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Dispatcher } from 'undici'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import {
  loadPemMaterial,
  normalizePemText,
  validatePaymentCallbackAndEndpointUrls,
} from '../config.js'
import type { HupijiaoClient } from '../payment/hupijiao/client.js'
import { signHupijiao, verifyHupijiao } from '../payment/hupijiao/sign.js'
import {
  buildWeChatPayV3Authorization,
  decryptWeChatPayV3Resource,
  formatWeChatRfc3339,
  parseStrictWeChatQueryOrderResponse,
  verifyWeChatPayV3Signature,
  verifyWeChatPayV3SignedHeaders,
  WECHAT_ORDER_NOT_EXIST_CODES,
  type WeChatPayV3Config,
} from '../payment/wechat/client.js'
import {
  formatCentsToYuanDecimal,
  SITE_PAY_MAX_SINGLE_ORDER_CENTS,
  SitePayError,
  type SitePayProviderName,
} from './types.js'

const RETRYABLE_WECHAT_ERROR_CODES: ReadonlySet<string> = new Set([
  'SYSTEM_ERROR',
  'SYSTEMERROR',
  'FREQUENCY_LIMITED',
  'BIZERR_NEED_RETRY',
  'RATELIMIT_EXCEEDED',
])

export interface CreateCheckoutInput {
  orderNo: string
  amountCents: bigint
  title: string
  attach?: string
  clientIp?: string | null
  scene: 'native' | 'h5'
  expiresAt?: Date
}

export interface CreateCheckoutResult {
  qrcodeUrl?: string | null
  h5Url?: string | null
  /** Pre-payment reference returned at checkout creation (distinct from final settlement `providerOrder`). */
  prepayRef?: string | null
  providerOrder?: string | null
  raw: Record<string, unknown>
}

export interface VerifyCallbackResult {
  verified: boolean
  orderNo: string
  providerOrder: string | null
  amountCents: bigint
  status: 'paid' | 'failed' | 'pending'
  paidAt?: Date | null
  raw: Record<string, unknown>
  errorCode?: string
  errorMessage?: string
}

export interface CreateRefundInput {
  orderNo: string
  providerOrder: string | null
  refundNo: string
  amountCents: bigint
  totalOrderCents: bigint
  reason: string
}

export interface CreateRefundResult {
  status: 'refunded' | 'refund_pending' | 'failed'
  /**
   * True ONLY when the provider deterministically rejected the refund BEFORE moving funds
   * (e.g. HTTP 400/403/404 non-retryable error or WeChat CLOSED).
   * False for 5xx/429/timeout/ABNORMAL/PROCESSING/mismatch -> caller MUST keep `refund_pending`!
   */
  deterministicFailure?: boolean
  providerRefundId?: string | null
  failureReason?: string | null
  raw: Record<string, unknown>
}

export interface QueryRefundResult {
  status: 'refunded' | 'refund_pending' | 'failed' | 'not_found'
  deterministicFailure?: boolean
  providerRefundId?: string | null
  failureReason?: string | null
  raw: Record<string, unknown>
}

export interface QueryOrderResult {
  status: 'pending' | 'paid' | 'closed' | 'not_found' | 'unknown'
  providerOrder?: string | null
  amountCents?: bigint | null
  paidAt?: Date | null
  signatureVerified?: boolean
  mismatchReason?: string | null
  raw: Record<string, unknown>
}

export interface CloseOrderResult {
  closed: boolean
  raw: Record<string, unknown>
}

export interface SitePaymentProvider {
  readonly name: SitePayProviderName
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>
  verifyCallback(req: IncomingMessage, rawBody: Buffer): Promise<VerifyCallbackResult>
  createRefund?(input: CreateRefundInput): Promise<CreateRefundResult>
  queryRefund?(
    refundNo: string,
    expected?: { orderNo: string; amountCents: bigint },
  ): Promise<QueryRefundResult>
  queryOrder?(orderNo: string): Promise<QueryOrderResult>
  closeOrder?(orderNo: string): Promise<CloseOrderResult>
}

// ─── Strict decimal yuan -> bigint cents parser (no float drift) ─────────────

const YUAN_DECIMAL_RE = /^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/

export function parseYuanDecimalToCents(raw: string | undefined | null): bigint | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const m = YUAN_DECIMAL_RE.exec(trimmed)
  if (!m) return null
  const yuanPart = BigInt(m[1]!)
  const fracRaw = m[2] ?? ''
  const centsPart = BigInt(fracRaw.padEnd(2, '0'))
  const total = yuanPart * 100n + centsPart
  return total > 0n ? total : null
}

// ─── WeChat Pay V3 helpers & provider ────────────────────────────────────────

export {
  buildWeChatPayV3Authorization,
  decryptWeChatPayV3Resource,
  verifyWeChatPayV3Signature,
  type WeChatPayV3Config,
}

function readHeaderString(req: IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

function parseOptionalIsoDate(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? null : d
}

function isDeterministicWeChatHttpReject(status: number, code: string): boolean {
  if (status !== 400 && status !== 403 && status !== 404) return false
  return !RETRYABLE_WECHAT_ERROR_CODES.has(code.toUpperCase())
}

function verifyWeChatRefundReceipt(
  json: Record<string, unknown>,
  expected: { refundNo: string; orderNo?: string; amountCents?: bigint },
): { ok: true; refundId: string } | { ok: false; reason: string } {
  const refundId = typeof json.refund_id === 'string' ? json.refund_id.trim() : ''
  if (!refundId) {
    return { ok: false, reason: 'missing_provider_refund_id' }
  }
  const outRefundNo = typeof json.out_refund_no === 'string' ? json.out_refund_no.trim() : ''
  if (outRefundNo !== expected.refundNo) {
    return { ok: false, reason: `out_refund_no_mismatch:${outRefundNo}` }
  }
  if (expected.orderNo !== undefined) {
    const outTradeNo = typeof json.out_trade_no === 'string' ? json.out_trade_no.trim() : ''
    if (outTradeNo !== expected.orderNo) {
      return { ok: false, reason: `out_trade_no_mismatch:${outTradeNo}` }
    }
  }
  if (expected.amountCents !== undefined) {
    const amountObj = json.amount as Record<string, unknown> | undefined
    const refundAmt = amountObj?.refund
    if (
      typeof refundAmt !== 'number' ||
      !Number.isSafeInteger(refundAmt) ||
      BigInt(refundAmt) !== expected.amountCents
    ) {
      return { ok: false, reason: `refund_amount_mismatch:${String(refundAmt)}` }
    }
  }
  return { ok: true, refundId }
}

const WECHAT_H5_ALLOWED_DOMAINS: readonly string[] = ['tenpay.com', 'weixin.qq.com']
const HUPIJIAO_CHECKOUT_ALLOWED_DOMAINS: readonly string[] = [
  'xunhupay.com',
  'dpweixin.com',
  'tenpay.com',
  'weixin.qq.com',
]

function normalizeHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.$/, '')
}

function isDotBoundaryDomainMatch(hostname: string, domain: string): boolean {
  const host = normalizeHostname(hostname)
  const target = normalizeHostname(domain)
  return host === target || host.endsWith(`.${target}`)
}

export function isSafeWeChatH5Url(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  return WECHAT_H5_ALLOWED_DOMAINS.some((d) => isDotBoundaryDomainMatch(parsed.hostname, d))
}

export function isSafeHupijiaoCheckoutUrl(
  raw: string,
  opts: {
    isProduction: boolean
    endpoint?: string
    allowWeixinScheme?: boolean
  },
): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (opts.allowWeixinScheme && trimmed.startsWith('weixin://')) {
    return true
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  const host = normalizeHostname(parsed.hostname)
  if (!host) return false

  let endpointHost: string | null = null
  let endpointProtocol: string | null = null
  if (opts.endpoint) {
    try {
      const ep = new URL(opts.endpoint)
      endpointHost = normalizeHostname(ep.hostname)
      endpointProtocol = ep.protocol
    } catch {
      endpointHost = null
      endpointProtocol = null
    }
  }

  const matchesStaticDomain = HUPIJIAO_CHECKOUT_ALLOWED_DOMAINS.some((d) =>
    isDotBoundaryDomainMatch(host, d),
  )
  const matchesEndpointHost = Boolean(endpointHost && host === endpointHost)
  if (!matchesStaticDomain && !matchesEndpointHost) {
    return false
  }

  if (parsed.protocol === 'https:') {
    return true
  }
  if (
    !opts.isProduction &&
    parsed.protocol === 'http:' &&
    matchesEndpointHost &&
    endpointProtocol === 'http:'
  ) {
    return true
  }
  return false
}

export class WeChatPayV3Provider implements SitePaymentProvider {
  readonly name = 'wechat_v3' as const
  readonly publicConfig: Readonly<{
    mchId: string
    appId: string
    notifyUrl: string
    publicKeyId: string | null
    endpoint: string
  }>
  private readonly cfg: WeChatPayV3Config
  private readonly privateKeyPem: string
  private readonly publicKeyPem: string
  private readonly publicKeyId: string | null
  private readonly endpoint: string
  private readonly fetchImpl: typeof fetch
  private readonly nowSec: () => number
  private readonly maxClockSkewSec: number

  constructor(cfg: WeChatPayV3Config) {
    const mchId = cfg.mchId.trim()
    const appId = cfg.appId.trim()
    const serialNo = cfg.serialNo.trim()
    const notifyUrl = cfg.notifyUrl.trim()
    const apiV3Key = cfg.apiV3Key.trim()
    const publicKeyId = cfg.publicKeyId?.trim() || null
    const isProd =
      (cfg.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'

    if (!mchId || !appId || !serialNo || !notifyUrl) {
      throw new Error('Site-Pay WeChat Pay V3 config missing required mchId/appId/serialNo/notifyUrl')
    }
    if (isProd && !publicKeyId) {
      throw new Error(
        'Site-Pay WeChat Pay V3 publicKeyId (SITE_PAY_WECHAT_PUBLIC_KEY_ID / WECHAT_PAY_PUBLIC_KEY_ID) is required in production',
      )
    }
    if (Buffer.byteLength(apiV3Key, 'utf8') !== 32) {
      throw new Error('Site-Pay WeChat Pay V3 apiV3Key must be exactly 32 UTF-8 bytes')
    }
    const privateKeyPem = normalizePemText(
      cfg.privateKeyPem,
      'SITE_PAY_WECHAT_PRIVATE_KEY',
      'private',
    )
    const publicKeyPem = normalizePemText(cfg.publicKeyPem, 'SITE_PAY_WECHAT_PUBLIC_KEY', 'public')
    const endpoint = (cfg.endpoint ?? 'https://api.mch.weixin.qq.com').replace(/\/+$/, '')
    if (isProd) {
      if (!notifyUrl.startsWith('https://')) {
        throw new Error('Site-Pay WeChat Pay V3 notifyUrl must use https:// in production')
      }
      if (!endpoint.startsWith('https://')) {
        throw new Error('Site-Pay WeChat Pay V3 endpoint must use https:// in production')
      }
    }

    this.cfg = {
      ...cfg,
      mchId,
      appId,
      serialNo,
      notifyUrl,
      apiV3Key,
      privateKeyPem,
      publicKeyPem,
      publicKeyId,
      endpoint,
    }
    this.privateKeyPem = privateKeyPem
    this.publicKeyPem = publicKeyPem
    this.publicKeyId = publicKeyId
    this.endpoint = endpoint
    this.fetchImpl = cfg.fetchImpl ?? fetch
    this.nowSec = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000))
    this.maxClockSkewSec = cfg.maxClockSkewSec ?? 300
    this.publicConfig = Object.freeze({
      mchId,
      appId,
      notifyUrl,
      publicKeyId,
      endpoint: this.endpoint,
    })
  }

  private verifySignedHeaders(params: {
    timestamp: string
    nonce: string
    signature: string
    serial: string
    body: Buffer | string
  }): { ok: true } | { ok: false; code: string; message: string } {
    return verifyWeChatPayV3SignedHeaders({
      ...params,
      publicKeyPem: this.publicKeyPem,
      publicKeyId: this.publicKeyId,
      nowSec: this.nowSec(),
      maxClockSkewSec: this.maxClockSkewSec,
    })
  }

  private async signedRequest(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    bodyObj?: Record<string, unknown>,
  ): Promise<{
    status: number
    bodyText: string
    json: Record<string, unknown>
    signatureVerified: boolean
  }> {
    const bodyText = bodyObj ? JSON.stringify(bodyObj) : ''
    const timestamp = String(this.nowSec())
    const nonceStr = randomBytes(16).toString('hex')
    const authorization = buildWeChatPayV3Authorization({
      method,
      pathWithQuery,
      timestamp,
      nonceStr,
      body: bodyText,
      mchId: this.cfg.mchId,
      serialNo: this.cfg.serialNo,
      privateKeyPem: this.privateKeyPem,
    })

    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: 'application/json',
      'User-Agent': 'OpenClaude-SitePay/1.0',
    }
    if (bodyObj) {
      headers['Content-Type'] = 'application/json'
    }

    const resp = await this.fetchImpl(`${this.endpoint}${pathWithQuery}`, {
      method,
      headers,
      ...(bodyObj ? { body: bodyText } : {}),
      dispatcher: directEgressDispatcher(),
    } as RequestInit & { dispatcher: Dispatcher })

    const respBuf = Buffer.from(await resp.arrayBuffer())
    const hasSigHeader = Boolean((resp.headers.get('wechatpay-signature') ?? '').trim())
    let signatureVerified = false

    if (resp.ok) {
      const shouldVerify = resp.status !== 204 || hasSigHeader
      if (shouldVerify) {
        const check = this.verifySignedHeaders({
          timestamp: (resp.headers.get('wechatpay-timestamp') ?? '').trim(),
          nonce: (resp.headers.get('wechatpay-nonce') ?? '').trim(),
          signature: (resp.headers.get('wechatpay-signature') ?? '').trim(),
          serial: (resp.headers.get('wechatpay-serial') ?? '').trim(),
          body: respBuf,
        })
        if (!check.ok) {
          throw new SitePayError(
            502,
            `WECHAT_PAY_RESPONSE_${check.code}`,
            `微信支付响应验签失败：${check.message}`,
            false,
          )
        }
        signatureVerified = true
      }
    } else if (hasSigHeader) {
      const check = this.verifySignedHeaders({
        timestamp: (resp.headers.get('wechatpay-timestamp') ?? '').trim(),
        nonce: (resp.headers.get('wechatpay-nonce') ?? '').trim(),
        signature: (resp.headers.get('wechatpay-signature') ?? '').trim(),
        serial: (resp.headers.get('wechatpay-serial') ?? '').trim(),
        body: respBuf,
      })
      signatureVerified = check.ok
    }

    const respText = respBuf.toString('utf8')
    let json: Record<string, unknown> = {}
    if (respText.trim()) {
      try {
        json = JSON.parse(respText) as Record<string, unknown>
      } catch {
        /* non-JSON body handled by caller */
      }
    }

    return { status: resp.status, bodyText: respText, json, signatureVerified }
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    if (input.amountCents <= 0n || input.amountCents > SITE_PAY_MAX_SINGLE_ORDER_CENTS) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '支付金额超出通道安全范围', true)
    }
    const isH5 = input.scene === 'h5'
    const pathWithQuery = isH5
      ? '/v3/pay/transactions/h5'
      : '/v3/pay/transactions/native'

    const payload: Record<string, unknown> = {
      appid: this.cfg.appId,
      mchid: this.cfg.mchId,
      description: input.title.slice(0, 127),
      out_trade_no: input.orderNo,
      notify_url: this.cfg.notifyUrl,
      amount: {
        total: Number(input.amountCents),
        currency: 'CNY',
      },
    }
    if (input.expiresAt) {
      payload.time_expire = formatWeChatRfc3339(input.expiresAt)
    }
    if (input.attach) {
      payload.attach = input.attach.slice(0, 128)
    }
    if (isH5) {
      payload.scene_info = {
        payer_client_ip: input.clientIp?.trim() || '127.0.0.1',
        h5_info: { type: 'Wap' },
      }
    }

    const { status, json } = await this.signedRequest('POST', pathWithQuery, payload)
    if (status < 200 || status >= 300) {
      const upstreamCode = typeof json.code === 'string' ? json.code : `HTTP_${status}`
      const upstreamMsg =
        typeof json.message === 'string' ? json.message : `WeChat Pay HTTP ${status}`
      const deterministic = isDeterministicWeChatHttpReject(status, upstreamCode)
      throw new SitePayError(
        502,
        `WECHAT_PAY_${upstreamCode}`,
        `微信支付下单失败：${upstreamMsg}`,
        deterministic,
      )
    }

    const codeUrl = typeof json.code_url === 'string' && json.code_url ? json.code_url.trim() : null
    const h5Url = typeof json.h5_url === 'string' && json.h5_url ? json.h5_url.trim() : null
    if (!isH5) {
      if (!codeUrl || !codeUrl.startsWith('weixin://')) {
        throw new SitePayError(502, 'WECHAT_PAY_INVALID_CODE_URL', '微信支付返回的二维码链接格式不合法', false)
      }
    } else {
      if (!h5Url || !isSafeWeChatH5Url(h5Url)) {
        throw new SitePayError(
          502,
          'WECHAT_PAY_INVALID_H5_URL',
          '微信支付返回的 H5 链接域名或协议不合法（仅允许无凭据的 HTTPS tenpay.com / weixin.qq.com）',
          false,
        )
      }
    }
    return {
      qrcodeUrl: codeUrl,
      h5Url,
      prepayRef: null,
      providerOrder: null,
      raw: json,
    }
  }

  /**
   * #01 P0: Only deterministic pre-acceptance rejects (HTTP 400/403/404 non-retryable, or CLOSED)
   * return `deterministicFailure: true`. Any 5xx, 429, network error, signature failure, PROCESSING,
   * ABNORMAL, or mismatched receipt stays `refund_pending` (`deterministicFailure: false`)!
   */
  async createRefund(input: CreateRefundInput): Promise<CreateRefundResult> {
    if (input.amountCents <= 0n || input.amountCents > input.totalOrderCents) {
      return {
        status: 'failed',
        deterministicFailure: true,
        failureReason: 'invalid_refund_amount',
        raw: {},
      }
    }
    const payload: Record<string, unknown> = {
      out_trade_no: input.orderNo,
      out_refund_no: input.refundNo,
      reason: input.reason.slice(0, 80),
      amount: {
        refund: Number(input.amountCents),
        total: Number(input.totalOrderCents),
        currency: 'CNY',
      },
    }
    let status: number
    let json: Record<string, unknown>
    try {
      const res = await this.signedRequest('POST', '/v3/refund/domestic/refunds', payload)
      status = res.status
      json = res.json
    } catch (err) {
      return {
        status: 'refund_pending',
        deterministicFailure: false,
        failureReason: err instanceof Error ? err.message : 'wechat_refund_transport_or_sig_error',
        raw: {},
      }
    }

    if (status < 200 || status >= 300) {
      const code = typeof json.code === 'string' ? json.code : `HTTP_${status}`
      const msg = typeof json.message === 'string' ? json.message : `WeChat refund HTTP ${status}`
      if (isDeterministicWeChatHttpReject(status, code)) {
        return {
          status: 'failed',
          deterministicFailure: true,
          providerRefundId: null,
          failureReason: `${code}: ${msg}`,
          raw: json,
        }
      }
      return {
        status: 'refund_pending',
        deterministicFailure: false,
        providerRefundId: null,
        failureReason: `retryable_${code}: ${msg}`,
        raw: json,
      }
    }

    const wxStatus = typeof json.status === 'string' ? json.status : 'PROCESSING'
    const refundId = typeof json.refund_id === 'string' && json.refund_id.trim() ? json.refund_id.trim() : null

    if (wxStatus === 'SUCCESS') {
      const verified = verifyWeChatRefundReceipt(json, {
        refundNo: input.refundNo,
        orderNo: input.orderNo,
        amountCents: input.amountCents,
      })
      if (!verified.ok) {
        return {
          status: 'refund_pending',
          deterministicFailure: false,
          providerRefundId: refundId,
          failureReason: `wechat_receipt_unverified:${verified.reason}`,
          raw: json,
        }
      }
      return { status: 'refunded', providerRefundId: verified.refundId, raw: json }
    }
    if (wxStatus === 'CLOSED') {
      return {
        status: 'failed',
        deterministicFailure: true,
        providerRefundId: refundId,
        failureReason: 'wechat_refund_closed',
        raw: json,
      }
    }
    if (wxStatus === 'ABNORMAL') {
      return {
        status: 'refund_pending',
        deterministicFailure: false,
        providerRefundId: refundId,
        failureReason: 'wechat_refund_abnormal_requires_reconciliation',
        raw: json,
      }
    }
    return { status: 'refund_pending', deterministicFailure: false, providerRefundId: refundId, raw: json }
  }

  async queryRefund(
    refundNo: string,
    expected?: { orderNo: string; amountCents: bigint },
  ): Promise<QueryRefundResult> {
    let status: number
    let json: Record<string, unknown>
    try {
      const res = await this.signedRequest(
        'GET',
        `/v3/refund/domestic/refunds/${encodeURIComponent(refundNo)}`,
      )
      status = res.status
      json = res.json
    } catch (err) {
      return {
        status: 'refund_pending',
        deterministicFailure: false,
        failureReason: err instanceof Error ? err.message : 'query_refund_error',
        raw: {},
      }
    }

    const code = typeof json.code === 'string' ? json.code : ''
    if (status === 404 || code === 'RESOURCE_NOT_EXISTS') {
      return { status: 'not_found', raw: json }
    }
    if (status < 200 || status >= 300) {
      return { status: 'refund_pending', deterministicFailure: false, raw: json }
    }

    const wxStatus = typeof json.status === 'string' ? json.status : 'PROCESSING'
    const refundId = typeof json.refund_id === 'string' && json.refund_id.trim() ? json.refund_id.trim() : null

    if (wxStatus === 'SUCCESS') {
      const verified = verifyWeChatRefundReceipt(json, {
        refundNo,
        orderNo: expected?.orderNo,
        amountCents: expected?.amountCents,
      })
      if (!verified.ok) {
        return {
          status: 'refund_pending',
          deterministicFailure: false,
          providerRefundId: refundId,
          failureReason: `wechat_receipt_unverified:${verified.reason}`,
          raw: json,
        }
      }
      return { status: 'refunded', providerRefundId: verified.refundId, raw: json }
    }
    if (wxStatus === 'CLOSED') {
      return {
        status: 'failed',
        deterministicFailure: true,
        providerRefundId: refundId,
        failureReason: 'wechat_refund_closed',
        raw: json,
      }
    }
    if (wxStatus === 'ABNORMAL') {
      return {
        status: 'refund_pending',
        deterministicFailure: false,
        providerRefundId: refundId,
        failureReason: 'wechat_refund_abnormal_requires_reconciliation',
        raw: json,
      }
    }
    return { status: 'refund_pending', deterministicFailure: false, providerRefundId: refundId, raw: json }
  }

  async queryOrder(orderNo: string): Promise<QueryOrderResult> {
    const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}?mchid=${encodeURIComponent(this.cfg.mchId)}`
    let status: number
    let json: Record<string, unknown>
    let signatureVerified: boolean
    try {
      const res = await this.signedRequest('GET', pathWithQuery)
      status = res.status
      json = res.json
      signatureVerified = res.signatureVerified
    } catch {
      /* transport or signature error -> unknown, do not prematurely expire or release quota */
      return {
        status: 'unknown',
        signatureVerified: false,
        mismatchReason: 'transport_or_signature_error',
        raw: {},
      }
    }
    const parsed = parseStrictWeChatQueryOrderResponse({
      status,
      json,
      signatureVerified,
      expectedOrderNo: orderNo,
      expectedMchId: this.cfg.mchId,
      expectedAppId: this.cfg.appId,
    })
    return {
      status: parsed.status,
      providerOrder: parsed.providerOrder,
      amountCents: parsed.amountCents,
      paidAt: parsed.paidAt,
      signatureVerified: parsed.signatureVerified,
      mismatchReason: parsed.mismatchReason ?? null,
      raw: parsed.raw,
    }
  }

  async closeOrder(orderNo: string): Promise<CloseOrderResult> {
    const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}/close`
    try {
      const { status, json, signatureVerified } = await this.signedRequest('POST', pathWithQuery, {
        mchid: this.cfg.mchId,
      })
      // Only a cryptographically verified 2xx/204 response confirms close directly.
      if (status >= 200 && status < 300 && signatureVerified) {
        return { closed: true, raw: json }
      }
      // Unsigned 204, HTTP 404, or ORDER_CLOSED/ORDERNOTEXIST: MUST re-query with signature verification
      // and order/mchid/appid binding before confirming closed or releasing daily quota!
      const code = typeof json.code === 'string' ? json.code.trim() : ''
      const shouldRequery =
        status === 204 ||
        status === 404 ||
        code === 'ORDER_CLOSED' ||
        WECHAT_ORDER_NOT_EXIST_CODES.has(code)
      if (shouldRequery) {
        const verify = await this.queryOrder(orderNo)
        if (
          verify.signatureVerified === true &&
          (verify.status === 'closed' || verify.status === 'not_found')
        ) {
          return { closed: true, raw: { closeResponse: json, verifyQuery: verify.raw } }
        }
        return { closed: false, raw: { closeResponse: json, verifyQuery: verify.raw } }
      }
      return { closed: false, raw: json }
    } catch {
      /* unknown close outcome -> keep exposure */
      return { closed: false, raw: {} }
    }
  }

  async verifyCallback(req: IncomingMessage, rawBody: Buffer): Promise<VerifyCallbackResult> {
    const emptyFail = (errorCode: string, errorMessage: string): VerifyCallbackResult => ({
      verified: false,
      orderNo: '',
      providerOrder: null,
      amountCents: 0n,
      status: 'pending',
      raw: {},
      errorCode,
      errorMessage,
    })

    // Verify RSA-SHA256 signature over raw bytes FIRST before UTF-8 decoding / JSON.parse.
    const sigCheck = this.verifySignedHeaders({
      timestamp: readHeaderString(req, 'wechatpay-timestamp'),
      nonce: readHeaderString(req, 'wechatpay-nonce'),
      signature: readHeaderString(req, 'wechatpay-signature'),
      serial: readHeaderString(req, 'wechatpay-serial'),
      body: rawBody,
    })
    if (!sigCheck.ok) {
      return emptyFail(sigCheck.code, sigCheck.message)
    }

    const bodyText = rawBody.toString('utf8')
    let envelope: Record<string, unknown>
    try {
      envelope = JSON.parse(bodyText) as Record<string, unknown>
    } catch {
      return emptyFail('INVALID_JSON', '微信支付回调内容不是合法 JSON')
    }

    const resource = envelope.resource as Record<string, unknown> | undefined
    if (
      !resource ||
      resource.algorithm !== 'AEAD_AES_256_GCM' ||
      typeof resource.ciphertext !== 'string' ||
      typeof resource.nonce !== 'string'
    ) {
      return emptyFail('INVALID_RESOURCE', '微信支付回调加密资源字段不合法')
    }

    let plainText: string
    try {
      plainText = decryptWeChatPayV3Resource({
        apiV3Key: this.cfg.apiV3Key,
        associatedData:
          typeof resource.associated_data === 'string' ? resource.associated_data : '',
        nonce: resource.nonce,
        ciphertext: resource.ciphertext,
      })
    } catch {
      /* AEAD tag failure or wrong APIv3 key */
      return emptyFail('DECRYPT_FAILED', '微信支付回调密文解密失败')
    }

    let decrypted: Record<string, unknown>
    try {
      decrypted = JSON.parse(plainText) as Record<string, unknown>
    } catch {
      return emptyFail('DECRYPTED_INVALID_JSON', '微信支付回调明文不是合法 JSON')
    }

    if (decrypted.mchid !== this.cfg.mchId || decrypted.appid !== this.cfg.appId) {
      return emptyFail('MERCHANT_MISMATCH', '回调商户号或应用 ID 不匹配')
    }

    const orderNo = typeof decrypted.out_trade_no === 'string' ? decrypted.out_trade_no.trim() : ''
    if (!orderNo) {
      return emptyFail('MISSING_ORDER_NO', '回调缺少商户订单号')
    }
    const providerOrder =
      typeof decrypted.transaction_id === 'string' && decrypted.transaction_id.trim()
        ? decrypted.transaction_id.trim()
        : null
    const amountObj = decrypted.amount as Record<string, unknown> | undefined
    const totalRaw = amountObj?.total
    const currencyRaw = amountObj?.currency
    if (currencyRaw !== 'CNY') {
      return emptyFail('INVALID_CURRENCY', '回调币种缺失或非 CNY')
    }
    if (typeof totalRaw !== 'number' || !Number.isSafeInteger(totalRaw) || totalRaw <= 0) {
      return emptyFail('INVALID_AMOUNT', '回调金额字段不合法')
    }

    const tradeState = typeof decrypted.trade_state === 'string' ? decrypted.trade_state : ''
    let status: 'paid' | 'failed' | 'pending' = 'pending'
    if (tradeState === 'SUCCESS') {
      // #14: Paid callback MUST carry a non-empty settlement transaction_id
      if (!providerOrder) {
        return emptyFail('MISSING_PROVIDER_ORDER', '微信支付成功回调缺少渠道交易流水号 transaction_id')
      }
      status = 'paid'
    } else if (
      tradeState === 'CLOSED' ||
      tradeState === 'REVOKED' ||
      tradeState === 'PAYERROR'
    ) {
      status = 'failed'
    }

    return {
      verified: true,
      orderNo,
      providerOrder,
      amountCents: BigInt(totalRaw),
      status,
      paidAt: parseOptionalIsoDate(decrypted.success_time),
      raw: decrypted,
    }
  }
}

// ─── Hupijiao Site Payment Provider ──────────────────────────────────────────

export interface HupijiaoSiteProviderConfig {
  appId: string
  appSecret: string
  notifyUrl: string
  returnUrl?: string
  endpoint?: string
  nodeEnv?: string
  client?: HupijiaoClient
  fetchImpl?: typeof fetch
}

export class HupijiaoSiteProvider implements SitePaymentProvider {
  readonly name = 'hupijiao' as const
  private readonly cfg: HupijiaoSiteProviderConfig
  private readonly endpoint: string
  private readonly isProduction: boolean
  private readonly fetchImpl: typeof fetch

  constructor(cfg: HupijiaoSiteProviderConfig) {
    this.cfg = cfg
    this.endpoint = (cfg.endpoint ?? 'https://api.xunhupay.com').replace(/\/+$/, '')
    this.isProduction =
      (cfg.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
    this.fetchImpl = cfg.fetchImpl ?? fetch
  }

  private assertSafeCheckoutUrls(qrcodeUrl: string | null, h5Url: string | null): void {
    if (
      qrcodeUrl &&
      !isSafeHupijiaoCheckoutUrl(qrcodeUrl, {
        isProduction: this.isProduction,
        endpoint: this.endpoint,
        allowWeixinScheme: true,
      })
    ) {
      throw new SitePayError(
        502,
        'HUPIJIAO_INVALID_QRCODE_URL',
        '虎皮椒返回的二维码支付链接域名或协议不合法',
        false,
      )
    }
    if (
      h5Url &&
      !isSafeHupijiaoCheckoutUrl(h5Url, {
        isProduction: this.isProduction,
        endpoint: this.endpoint,
        allowWeixinScheme: false,
      })
    ) {
      throw new SitePayError(
        502,
        'HUPIJIAO_INVALID_H5_URL',
        '虎皮椒返回的 H5 支付链接域名或协议不合法',
        false,
      )
    }
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    if (input.amountCents <= 0n || input.amountCents > SITE_PAY_MAX_SINGLE_ORDER_CENTS) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '订单金额超出虎皮椒单笔上限', true)
    }
    if (this.cfg.client) {
      let res: Awaited<ReturnType<HupijiaoClient['createQr']>>
      try {
        res = await this.cfg.client.createQr({
          orderNo: input.orderNo,
          amountCents: input.amountCents,
          title: input.title,
          attach: input.attach,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new SitePayError(502, 'HUPIJIAO_CREATE_FAILED', `收银台创建支付单失败：${message}`, false)
      }
      const qrcodeUrl = res.qrcodeUrl?.trim() || null
      const h5Url = res.mobileUrl?.trim() || null
      this.assertSafeCheckoutUrls(qrcodeUrl, h5Url)
      return {
        qrcodeUrl,
        h5Url,
        prepayRef: res.providerOrder ?? null,
        providerOrder: null,
        raw: res.raw,
      }
    }

    const yuanStr = formatCentsToYuanDecimal(input.amountCents)
    const nonce = randomBytes(8).toString('hex')
    const payload: Record<string, string> = {
      version: '1.1',
      appid: this.cfg.appId,
      trade_order_id: input.orderNo,
      total_fee: yuanStr,
      title: input.title,
      time: Math.floor(Date.now() / 1000).toString(),
      notify_url: this.cfg.notifyUrl,
      nonce_str: nonce,
      type: 'wechat',
    }
    if (this.cfg.returnUrl) payload.return_url = this.cfg.returnUrl
    if (input.attach) payload.attach = input.attach
    payload.hash = signHupijiao(payload, this.cfg.appSecret)

    const form = new URLSearchParams()
    for (const [k, v] of Object.entries(payload)) form.set(k, v)

    const resp = await this.fetchImpl(`${this.endpoint}/payment/do.html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      dispatcher: directEgressDispatcher(),
    } as RequestInit & { dispatcher: Dispatcher })

    if (!resp.ok) {
      throw new SitePayError(502, 'HUPIJIAO_HTTP_ERROR', `虎皮椒下单失败：HTTP ${resp.status}`, false)
    }
    let json: Record<string, unknown>
    try {
      json = (await resp.json()) as Record<string, unknown>
    } catch {
      throw new SitePayError(502, 'HUPIJIAO_BAD_JSON', '虎皮椒响应不是合法 JSON', false)
    }
    if (json.errcode !== 0 && json.errcode !== '0') {
      const msg = typeof json.errmsg === 'string' ? json.errmsg : 'unknown'
      const codeStr = String(json.errcode)
      // Only explicit parameter/signature errors before order creation are deterministic rejects
      const deterministic = codeStr === '400' || codeStr === '40029' || codeStr === '40001'
      throw new SitePayError(502, `HUPIJIAO_${codeStr}`, `虎皮椒下单失败：${msg}`, deterministic)
    }
    const qrcodeUrl =
      typeof json.url_qrcode === 'string' && json.url_qrcode.trim()
        ? json.url_qrcode.trim()
        : typeof json.url === 'string' && json.url.trim()
          ? json.url.trim()
          : null
    if (!qrcodeUrl) {
      throw new SitePayError(502, 'HUPIJIAO_NO_QRCODE', '虎皮椒响应缺少支付链接', false)
    }
    const h5Url = typeof json.url === 'string' && json.url.trim() ? json.url.trim() : null
    this.assertSafeCheckoutUrls(qrcodeUrl, h5Url)
    // #14: Store checkout-time open_order_id in prepayRef; bind immutable providerOrder on verified settlement
    const prepayRef = typeof json.open_order_id === 'string' && json.open_order_id.trim()
      ? json.open_order_id.trim()
      : null
    return { qrcodeUrl, h5Url, prepayRef, providerOrder: null, raw: json }
  }

  async createRefund(input: CreateRefundInput): Promise<CreateRefundResult> {
    return {
      status: 'refund_pending',
      deterministicFailure: false,
      providerRefundId: null,
      raw: {
        manualRefundRequired: true,
        orderNo: input.orderNo,
        refundNo: input.refundNo,
      },
    }
  }

  async verifyCallback(_req: IncomingMessage, rawBody: Buffer): Promise<VerifyCallbackResult> {
    const params = new URLSearchParams(rawBody.toString('utf8'))
    const form: Record<string, string> = {}
    for (const [k, v] of params.entries()) {
      form[k] = v
    }

    if (!verifyHupijiao(form, this.cfg.appSecret)) {
      return {
        verified: false,
        orderNo: form.trade_order_id ?? '',
        providerOrder: form.open_order_id ?? null,
        amountCents: 0n,
        status: 'pending',
        raw: form,
        errorCode: 'SIGNATURE_INVALID',
        errorMessage: '虎皮椒回调签名校验失败',
      }
    }

    if (!form.appid || form.appid !== this.cfg.appId) {
      return {
        verified: false,
        orderNo: form.trade_order_id ?? '',
        providerOrder: form.open_order_id ?? null,
        amountCents: 0n,
        status: 'pending',
        raw: form,
        errorCode: 'APPID_MISMATCH',
        errorMessage: '虎皮椒回调 appid 缺失或不匹配',
      }
    }

    const orderNo = (form.trade_order_id ?? '').trim()
    const amountCents = parseYuanDecimalToCents(form.total_fee)
    if (!orderNo || amountCents === null) {
      return {
        verified: false,
        orderNo,
        providerOrder: form.open_order_id ?? null,
        amountCents: 0n,
        status: 'pending',
        raw: form,
        errorCode: 'INVALID_CALLBACK_FIELDS',
        errorMessage: '虎皮椒回调订单号或金额字段非法',
      }
    }

    const providerOrder = form.transaction_id?.trim() || form.open_order_id?.trim() || null
    let status: 'paid' | 'failed' | 'pending' = 'pending'
    if (form.status === 'OD') {
      // #14: Paid callback MUST carry a non-empty provider settlement trade reference
      if (!providerOrder) {
        return {
          verified: false,
          orderNo,
          providerOrder: null,
          amountCents: 0n,
          status: 'pending',
          raw: form,
          errorCode: 'MISSING_PROVIDER_ORDER',
          errorMessage: '虎皮椒成功回调缺少渠道流水号',
        }
      }
      status = 'paid'
    } else if (form.status === 'NF') {
      status = 'failed'
    }

    let paidAt: Date | null = null
    if (form.time && /^\d{10}$/.test(form.time)) {
      paidAt = new Date(Number(form.time) * 1000)
    }

    return {
      verified: true,
      orderNo,
      providerOrder,
      amountCents,
      status,
      paidAt,
      raw: form,
    }
  }
}

// ─── Dev Mock Site Provider (explicitly opted in for development/test only) ──

export class DevMockSiteProvider implements SitePaymentProvider {
  readonly name = 'dev_mock' as const

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    return {
      qrcodeUrl: null,
      h5Url: null,
      prepayRef: `mock_pre_${input.orderNo}`,
      providerOrder: null,
      raw: {
        mock: true,
        orderNo: input.orderNo,
        amountCents: input.amountCents.toString(),
        scene: input.scene,
      },
    }
  }

  async createRefund(input: CreateRefundInput): Promise<CreateRefundResult> {
    return {
      status: 'refunded',
      providerRefundId: `mock_refund_${input.refundNo}`,
      raw: {
        mock: true,
        refundNo: input.refundNo,
        amountCents: input.amountCents.toString(),
      },
    }
  }

  async queryOrder(_orderNo: string): Promise<QueryOrderResult> {
    return { status: 'pending', raw: { mock: true } }
  }

  async closeOrder(_orderNo: string): Promise<CloseOrderResult> {
    return { closed: true, raw: { mock: true } }
  }

  async verifyCallback(_req: IncomingMessage, _rawBody: Buffer): Promise<VerifyCallbackResult> {
    return {
      verified: false,
      orderNo: '',
      providerOrder: null,
      amountCents: 0n,
      status: 'pending',
      raw: {},
      errorCode: 'DEV_MOCK_NO_CALLBACK',
      errorMessage: 'dev_mock 不接受外部支付回调',
    }
  }
}

// ─── Config-driven provider resolution helper for bootstrap (#20) ────────────

export interface SitePayProviderConfigInput {
  NODE_ENV?: string
  PUBLIC_BASE_URL?: string
  SITE_PAY_PROVIDER?: string
  SITE_PAY_DEV_MOCK_ENABLED?: boolean
  SITE_PAY_WECHAT_MCH_ID?: string
  SITE_PAY_WECHAT_APP_ID?: string
  SITE_PAY_WECHAT_SERIAL_NO?: string
  SITE_PAY_WECHAT_NOTIFY_URL?: string
  SITE_PAY_WECHAT_API_V3_KEY?: string
  SITE_PAY_WECHAT_PRIVATE_KEY_PEM?: string
  SITE_PAY_WECHAT_PRIVATE_KEY_PATH?: string
  SITE_PAY_WECHAT_PUBLIC_KEY_ID?: string
  SITE_PAY_WECHAT_PUBLIC_KEY_PEM?: string
  SITE_PAY_WECHAT_PUBLIC_KEY_PATH?: string
  /** Global WeChat Pay V3 merchant credential fallback (NOTIFY_URL is NEVER inherited). */
  WECHAT_PAY_MCH_ID?: string
  WECHAT_PAY_APP_ID?: string
  WECHAT_PAY_SERIAL_NO?: string
  WECHAT_PAY_API_V3_KEY?: string
  WECHAT_PAY_PRIVATE_KEY_PEM?: string
  WECHAT_PAY_PRIVATE_KEY_PATH?: string
  WECHAT_PAY_PUBLIC_KEY_ID?: string
  WECHAT_PAY_PUBLIC_KEY_PEM?: string
  WECHAT_PAY_PUBLIC_KEY_PATH?: string
  WECHAT_PAY_ENDPOINT?: string
  /** Explicitly ignored for Site-Pay isolation; present on type only to guard against accidental fallback. */
  WECHAT_PAY_NOTIFY_URL?: string
  SITE_PAY_HUPIJIAO_CALLBACK_URL?: string
  HUPIJIAO_APP_ID?: string
  HUPIJIAO_APP_SECRET?: string
  HUPIJIAO_ENDPOINT?: string
}

const ALLOWED_MOCK_NODE_ENVS = new Set(['development', 'test'])

export function resolveSitePaymentProvidersFromConfig(cfg: SitePayProviderConfigInput): {
  active: SitePaymentProvider | null
  providers: Partial<Record<SitePayProviderName, SitePaymentProvider>>
  devMockEnabled: boolean
} {
  const providers: Partial<Record<SitePayProviderName, SitePaymentProvider>> = {}
  const baseUrl = (cfg.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '')
  const nodeEnv = (cfg.NODE_ENV ?? '').trim().toLowerCase()
  const requestedRaw = cfg.SITE_PAY_PROVIDER?.trim()
  const requested = requestedRaw ? (requestedRaw as SitePayProviderName) : undefined

  if (
    requested !== undefined &&
    requested !== 'wechat_v3' &&
    requested !== 'hupijiao' &&
    requested !== 'dev_mock'
  ) {
    throw new Error(`Unsupported SITE_PAY_PROVIDER="${requestedRaw}"`)
  }

  const wantsMock = Boolean(cfg.SITE_PAY_DEV_MOCK_ENABLED) || requested === 'dev_mock'
  if (wantsMock && !ALLOWED_MOCK_NODE_ENVS.has(nodeEnv)) {
    throw new Error(
      `SITE_PAY_DEV_MOCK_ENABLED / SITE_PAY_PROVIDER=dev_mock is strictly forbidden when NODE_ENV="${cfg.NODE_ENV ?? ''}" (only "development" or "test" allowed)`,
    )
  }

  const isProduction = nodeEnv === 'production'
  const siteUrlIssues = validatePaymentCallbackAndEndpointUrls({
    isProduction,
    SITE_PAY_WECHAT_NOTIFY_URL: cfg.SITE_PAY_WECHAT_NOTIFY_URL,
    WECHAT_PAY_ENDPOINT: cfg.WECHAT_PAY_ENDPOINT,
    SITE_PAY_HUPIJIAO_CALLBACK_URL: cfg.SITE_PAY_HUPIJIAO_CALLBACK_URL,
    ...(cfg.SITE_PAY_WECHAT_NOTIFY_URL?.trim() && cfg.WECHAT_PAY_NOTIFY_URL?.trim()
      ? { WECHAT_PAY_NOTIFY_URL: cfg.WECHAT_PAY_NOTIFY_URL }
      : {}),
  })
  if (siteUrlIssues.length > 0) {
    throw new Error(
      `Invalid site-pay URL configuration: ${siteUrlIssues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
    )
  }

  const wechatMchId = cfg.SITE_PAY_WECHAT_MCH_ID ?? cfg.WECHAT_PAY_MCH_ID
  const wechatAppId = cfg.SITE_PAY_WECHAT_APP_ID ?? cfg.WECHAT_PAY_APP_ID
  const wechatSerialNo = cfg.SITE_PAY_WECHAT_SERIAL_NO ?? cfg.WECHAT_PAY_SERIAL_NO
  const wechatApiV3Key = cfg.SITE_PAY_WECHAT_API_V3_KEY ?? cfg.WECHAT_PAY_API_V3_KEY
  const sitePrivateKeyPem = loadPemMaterial({
    pem: cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PEM,
    path: cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PATH,
    label: 'SITE_PAY_WECHAT_PRIVATE_KEY',
    kind: 'private',
  })
  const wechatPrivateKeyPem =
    sitePrivateKeyPem ??
    loadPemMaterial({
      pem: cfg.WECHAT_PAY_PRIVATE_KEY_PEM,
      path: cfg.WECHAT_PAY_PRIVATE_KEY_PATH,
      label: 'WECHAT_PAY_PRIVATE_KEY',
      kind: 'private',
    })
  const hasSitePublicKey = Boolean(
    cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PEM?.trim() || cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PATH?.trim(),
  )
  const sitePublicKeyPem = loadPemMaterial({
    pem: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PEM,
    path: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PATH,
    label: 'SITE_PAY_WECHAT_PUBLIC_KEY',
    kind: 'public',
  })
  const wechatPublicKeyPem =
    sitePublicKeyPem ??
    loadPemMaterial({
      pem: cfg.WECHAT_PAY_PUBLIC_KEY_PEM,
      path: cfg.WECHAT_PAY_PUBLIC_KEY_PATH,
      label: 'WECHAT_PAY_PUBLIC_KEY',
      kind: 'public',
    })
  const wechatPublicKeyId = hasSitePublicKey
    ? (cfg.SITE_PAY_WECHAT_PUBLIC_KEY_ID ?? null)
    : (cfg.SITE_PAY_WECHAT_PUBLIC_KEY_ID ?? cfg.WECHAT_PAY_PUBLIC_KEY_ID ?? null)
  // HARD ISOLATION: SITE_PAY_WECHAT_NOTIFY_URL MUST NEVER fall back to WECHAT_PAY_NOTIFY_URL!
  const wechatNotifyUrl =
    cfg.SITE_PAY_WECHAT_NOTIFY_URL?.trim() ||
    (baseUrl ? `${baseUrl}/api/site-pay/callbacks/wechat` : '')

  if (
    wechatMchId &&
    wechatAppId &&
    wechatSerialNo &&
    wechatApiV3Key &&
    wechatPrivateKeyPem &&
    wechatPublicKeyPem &&
    wechatNotifyUrl
  ) {
    providers.wechat_v3 = new WeChatPayV3Provider({
      mchId: wechatMchId,
      appId: wechatAppId,
      serialNo: wechatSerialNo,
      notifyUrl: wechatNotifyUrl,
      apiV3Key: wechatApiV3Key,
      privateKeyPem: wechatPrivateKeyPem,
      publicKeyId: wechatPublicKeyId,
      publicKeyPem: wechatPublicKeyPem,
      endpoint: cfg.WECHAT_PAY_ENDPOINT,
      nodeEnv: cfg.NODE_ENV,
    })
  }

  if (cfg.HUPIJIAO_APP_ID && cfg.HUPIJIAO_APP_SECRET) {
    const notifyUrl =
      cfg.SITE_PAY_HUPIJIAO_CALLBACK_URL ||
      (baseUrl ? `${baseUrl}/api/site-pay/callbacks/hupijiao` : '')
    if (notifyUrl) {
      providers.hupijiao = new HupijiaoSiteProvider({
        appId: cfg.HUPIJIAO_APP_ID,
        appSecret: cfg.HUPIJIAO_APP_SECRET,
        notifyUrl,
        endpoint: cfg.HUPIJIAO_ENDPOINT,
        nodeEnv: cfg.NODE_ENV,
      })
    }
  }

  const devMockEnabled = Boolean(
    (cfg.SITE_PAY_DEV_MOCK_ENABLED || requested === 'dev_mock') &&
      ALLOWED_MOCK_NODE_ENVS.has(nodeEnv),
  )
  if (devMockEnabled) {
    providers.dev_mock = new DevMockSiteProvider()
  }

  let active: SitePaymentProvider | null = null
  if (requested === 'wechat_v3' || requested === 'hupijiao') {
    if (!providers[requested]) {
      throw new Error(
        `SITE_PAY_PROVIDER=${requested} is explicitly configured, but required credentials/notify URL for ${requested} are incomplete`,
      )
    }
    active = providers[requested]!
  } else if (requested === 'dev_mock') {
    if (!providers.dev_mock) {
      throw new Error('SITE_PAY_PROVIDER=dev_mock is not available in the current environment')
    }
    active = providers.dev_mock
  } else {
    active =
      providers.wechat_v3 ??
      providers.hupijiao ??
      (devMockEnabled ? (providers.dev_mock ?? null) : null)
  }

  return { active, providers, devMockEnabled }
}
