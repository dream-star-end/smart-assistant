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

import {
  createDecipheriv,
  createSign,
  createVerify,
  randomBytes,
} from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Dispatcher } from 'undici'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import type { HupijiaoClient } from '../payment/hupijiao/client.js'
import { signHupijiao, verifyHupijiao } from '../payment/hupijiao/sign.js'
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
  status: 'pending' | 'paid' | 'closed' | 'unknown'
  providerOrder?: string | null
  amountCents?: bigint | null
  paidAt?: Date | null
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

export interface WeChatPayV3Config {
  mchId: string
  appId: string
  serialNo: string
  notifyUrl: string
  apiV3Key: string
  privateKeyPem: string
  publicKeyId?: string | null
  publicKeyPem: string
  endpoint?: string
  nowSec?: () => number
  maxClockSkewSec?: number
  fetchImpl?: typeof fetch
}

export function buildWeChatPayV3Authorization(params: {
  method: string
  pathWithQuery: string
  timestamp: string
  nonceStr: string
  body: string
  mchId: string
  serialNo: string
  privateKeyPem: string
}): string {
  const message = `${params.method.toUpperCase()}\n${params.pathWithQuery}\n${params.timestamp}\n${params.nonceStr}\n${params.body}\n`
  const signature = createSign('RSA-SHA256')
    .update(message, 'utf8')
    .sign(params.privateKeyPem, 'base64')
  return (
    `WECHATPAY2-SHA256-RSA2048 ` +
    `mchid="${params.mchId}",` +
    `nonce_str="${params.nonceStr}",` +
    `signature="${signature}",` +
    `timestamp="${params.timestamp}",` +
    `serial_no="${params.serialNo}"`
  )
}

export function verifyWeChatPayV3Signature(params: {
  timestamp: string
  nonce: string
  body: string
  signatureBase64: string
  publicKeyPem: string
}): boolean {
  if (
    !params.timestamp ||
    !params.nonce ||
    !params.signatureBase64 ||
    !params.publicKeyPem
  ) {
    return false
  }
  try {
    const message = `${params.timestamp}\n${params.nonce}\n${params.body}\n`
    return createVerify('RSA-SHA256')
      .update(message, 'utf8')
      .verify(params.publicKeyPem, params.signatureBase64, 'base64')
  } catch {
    /* invalid key or signature encoding -> fail closed */
    return false
  }
}

export function decryptWeChatPayV3Resource(params: {
  apiV3Key: string
  associatedData: string
  nonce: string
  ciphertext: string
}): string {
  const key = Buffer.from(params.apiV3Key, 'utf8')
  if (key.length !== 32) {
    throw new Error('WeChat APIv3 key must be 32 bytes')
  }
  const cipherBuf = Buffer.from(params.ciphertext, 'base64')
  if (cipherBuf.length <= 16) {
    throw new Error('WeChat AEAD ciphertext too short')
  }
  const authTag = cipherBuf.subarray(cipherBuf.length - 16)
  const encrypted = cipherBuf.subarray(0, cipherBuf.length - 16)
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(params.nonce, 'utf8'),
  )
  decipher.setAuthTag(authTag)
  if (params.associatedData) {
    decipher.setAAD(Buffer.from(params.associatedData, 'utf8'))
  }
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()])
  return plain.toString('utf8')
}

function readHeaderString(req: IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

function formatWeChatRfc3339(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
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

export class WeChatPayV3Provider implements SitePaymentProvider {
  readonly name = 'wechat_v3' as const
  private readonly cfg: WeChatPayV3Config
  private readonly endpoint: string
  private readonly fetchImpl: typeof fetch
  private readonly nowSec: () => number
  private readonly maxClockSkewSec: number

  constructor(cfg: WeChatPayV3Config) {
    this.cfg = cfg
    this.endpoint = (cfg.endpoint ?? 'https://api.mch.weixin.qq.com').replace(/\/+$/, '')
    this.fetchImpl = cfg.fetchImpl ?? fetch
    this.nowSec = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000))
    this.maxClockSkewSec = cfg.maxClockSkewSec ?? 300
  }

  private verifySignedHeaders(params: {
    timestamp: string
    nonce: string
    signature: string
    serial: string
    bodyText: string
  }): { ok: true } | { ok: false; code: string; message: string } {
    if (!params.timestamp || !params.nonce || !params.signature) {
      return { ok: false, code: 'MISSING_SIGNATURE_HEADERS', message: '缺少微信支付签名头' }
    }
    if (this.cfg.publicKeyId) {
      if (!params.serial || params.serial !== this.cfg.publicKeyId) {
        return {
          ok: false,
          code: 'SERIAL_MISMATCH',
          message: '微信支付平台证书/公钥序列号缺失或不匹配',
        }
      }
    }
    const tsNum = Number(params.timestamp)
    if (!Number.isInteger(tsNum) || Math.abs(this.nowSec() - tsNum) > this.maxClockSkewSec) {
      return { ok: false, code: 'TIMESTAMP_EXPIRED', message: '微信支付签名时间戳超出允许窗口' }
    }
    const sigOk = verifyWeChatPayV3Signature({
      timestamp: params.timestamp,
      nonce: params.nonce,
      body: params.bodyText,
      signatureBase64: params.signature,
      publicKeyPem: this.cfg.publicKeyPem,
    })
    if (!sigOk) {
      return { ok: false, code: 'SIGNATURE_INVALID', message: '微信支付 RSA-SHA256 签名校验失败' }
    }
    return { ok: true }
  }

  private async signedRequest(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    bodyObj?: Record<string, unknown>,
  ): Promise<{ status: number; bodyText: string; json: Record<string, unknown> }> {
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
      privateKeyPem: this.cfg.privateKeyPem,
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

    const respText = await resp.text()
    let json: Record<string, unknown> = {}
    if (respText.trim()) {
      try {
        json = JSON.parse(respText) as Record<string, unknown>
      } catch {
        /* non-JSON body handled by caller */
      }
    }

    if (resp.ok) {
      const shouldVerify = resp.status !== 204 || Boolean(resp.headers.get('wechatpay-signature'))
      if (shouldVerify) {
        const check = this.verifySignedHeaders({
          timestamp: (resp.headers.get('wechatpay-timestamp') ?? '').trim(),
          nonce: (resp.headers.get('wechatpay-nonce') ?? '').trim(),
          signature: (resp.headers.get('wechatpay-signature') ?? '').trim(),
          serial: (resp.headers.get('wechatpay-serial') ?? '').trim(),
          bodyText: respText,
        })
        if (!check.ok) {
          throw new SitePayError(
            502,
            `WECHAT_PAY_RESPONSE_${check.code}`,
            `微信支付响应验签失败：${check.message}`,
            false,
          )
        }
      }
    }

    return { status: resp.status, bodyText: respText, json }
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

    const codeUrl = typeof json.code_url === 'string' && json.code_url ? json.code_url : null
    const h5Url = typeof json.h5_url === 'string' && json.h5_url ? json.h5_url : null
    if (!isH5) {
      if (!codeUrl || !codeUrl.startsWith('weixin://')) {
        throw new SitePayError(502, 'WECHAT_PAY_INVALID_CODE_URL', '微信支付返回的二维码链接格式不合法', false)
      }
    } else {
      if (!h5Url || !h5Url.startsWith('https://')) {
        throw new SitePayError(502, 'WECHAT_PAY_INVALID_H5_URL', '微信支付返回的 H5 链接格式不合法', false)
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
    try {
      const res = await this.signedRequest('GET', pathWithQuery)
      status = res.status
      json = res.json
    } catch {
      /* transport or signature error -> unknown, do not prematurely expire or release quota */
      return { status: 'unknown', raw: {} }
    }
    const code = typeof json.code === 'string' ? json.code : ''
    if (status === 404 || code === 'ORDER_NOT_EXIST') {
      return { status: 'closed', raw: json }
    }
    if (status < 200 || status >= 300) {
      return { status: 'unknown', raw: json }
    }
    const tradeState = typeof json.trade_state === 'string' ? json.trade_state : ''
    const providerOrder =
      typeof json.transaction_id === 'string' && json.transaction_id.trim()
        ? json.transaction_id.trim()
        : null
    const amountObj = json.amount as Record<string, unknown> | undefined
    const totalRaw = amountObj?.total
    const amountCents =
      typeof totalRaw === 'number' && Number.isSafeInteger(totalRaw) && totalRaw > 0
        ? BigInt(totalRaw)
        : null
    const paidAt = parseOptionalIsoDate(json.success_time)
    if (tradeState === 'SUCCESS') {
      return { status: 'paid', providerOrder, amountCents, paidAt, raw: json }
    }
    if (tradeState === 'CLOSED' || tradeState === 'REVOKED') {
      return { status: 'closed', providerOrder, amountCents, raw: json }
    }
    if (tradeState === 'NOTPAY' || tradeState === 'USERPAYING') {
      return { status: 'pending', providerOrder, amountCents, raw: json }
    }
    return { status: 'unknown', providerOrder, amountCents, raw: json }
  }

  async closeOrder(orderNo: string): Promise<CloseOrderResult> {
    const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}/close`
    try {
      const { status, json } = await this.signedRequest('POST', pathWithQuery, {
        mchid: this.cfg.mchId,
      })
      const code = typeof json.code === 'string' ? json.code : ''
      return {
        closed:
          status === 204 ||
          (status >= 200 && status < 300) ||
          status === 404 ||
          code === 'ORDER_CLOSED' ||
          code === 'ORDER_NOT_EXIST',
        raw: json,
      }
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

    const bodyText = rawBody.toString('utf8')
    const sigCheck = this.verifySignedHeaders({
      timestamp: readHeaderString(req, 'wechatpay-timestamp'),
      nonce: readHeaderString(req, 'wechatpay-nonce'),
      signature: readHeaderString(req, 'wechatpay-signature'),
      serial: readHeaderString(req, 'wechatpay-serial'),
      bodyText,
    })
    if (!sigCheck.ok) {
      return emptyFail(sigCheck.code, sigCheck.message)
    }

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
    if (currencyRaw !== undefined && currencyRaw !== 'CNY') {
      return emptyFail('INVALID_CURRENCY', '回调币种非 CNY')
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
  client?: HupijiaoClient
  fetchImpl?: typeof fetch
}

export class HupijiaoSiteProvider implements SitePaymentProvider {
  readonly name = 'hupijiao' as const
  private readonly cfg: HupijiaoSiteProviderConfig
  private readonly endpoint: string
  private readonly fetchImpl: typeof fetch

  constructor(cfg: HupijiaoSiteProviderConfig) {
    this.cfg = cfg
    this.endpoint = (cfg.endpoint ?? 'https://api.xunhupay.com').replace(/\/+$/, '')
    this.fetchImpl = cfg.fetchImpl ?? fetch
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    if (input.amountCents <= 0n || input.amountCents > SITE_PAY_MAX_SINGLE_ORDER_CENTS) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '订单金额超出虎皮椒单笔上限', true)
    }
    if (this.cfg.client) {
      try {
        const res = await this.cfg.client.createQr({
          orderNo: input.orderNo,
          amountCents: input.amountCents,
          title: input.title,
          attach: input.attach,
        })
        return {
          qrcodeUrl: res.qrcodeUrl || null,
          h5Url: res.mobileUrl ?? null,
          prepayRef: res.providerOrder ?? null,
          providerOrder: null,
          raw: res.raw,
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new SitePayError(502, 'HUPIJIAO_CREATE_FAILED', `收银台创建支付单失败：${message}`, false)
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
      typeof json.url_qrcode === 'string' && json.url_qrcode
        ? json.url_qrcode
        : typeof json.url === 'string'
          ? json.url
          : null
    if (!qrcodeUrl) {
      throw new SitePayError(502, 'HUPIJIAO_NO_QRCODE', '虎皮椒响应缺少支付链接', false)
    }
    const h5Url = typeof json.url === 'string' && json.url ? json.url : null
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
  SITE_PAY_WECHAT_PUBLIC_KEY_ID?: string
  SITE_PAY_WECHAT_PUBLIC_KEY_PEM?: string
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
  const requested = cfg.SITE_PAY_PROVIDER?.trim() as SitePayProviderName | undefined

  const wantsMock = Boolean(cfg.SITE_PAY_DEV_MOCK_ENABLED) || requested === 'dev_mock'
  if (wantsMock && !ALLOWED_MOCK_NODE_ENVS.has(nodeEnv)) {
    throw new Error(
      `SITE_PAY_DEV_MOCK_ENABLED / SITE_PAY_PROVIDER=dev_mock is strictly forbidden when NODE_ENV="${cfg.NODE_ENV ?? ''}" (only "development" or "test" allowed)`,
    )
  }

  if (
    cfg.SITE_PAY_WECHAT_MCH_ID &&
    cfg.SITE_PAY_WECHAT_APP_ID &&
    cfg.SITE_PAY_WECHAT_SERIAL_NO &&
    cfg.SITE_PAY_WECHAT_API_V3_KEY &&
    cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PEM &&
    cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PEM
  ) {
    const notifyUrl =
      cfg.SITE_PAY_WECHAT_NOTIFY_URL ||
      (baseUrl ? `${baseUrl}/api/site-pay/callbacks/wechat` : '')
    if (notifyUrl) {
      providers.wechat_v3 = new WeChatPayV3Provider({
        mchId: cfg.SITE_PAY_WECHAT_MCH_ID,
        appId: cfg.SITE_PAY_WECHAT_APP_ID,
        serialNo: cfg.SITE_PAY_WECHAT_SERIAL_NO,
        notifyUrl,
        apiV3Key: cfg.SITE_PAY_WECHAT_API_V3_KEY,
        privateKeyPem: cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PEM,
        publicKeyId: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_ID ?? null,
        publicKeyPem: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PEM,
      })
    }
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
      })
    }
  }

  const devMockEnabled = Boolean(cfg.SITE_PAY_DEV_MOCK_ENABLED && ALLOWED_MOCK_NODE_ENVS.has(nodeEnv))
  if (devMockEnabled) {
    providers.dev_mock = new DevMockSiteProvider()
  }

  let active: SitePaymentProvider | null = null
  if (requested && providers[requested]) {
    active = providers[requested]!
  } else {
    active =
      providers.wechat_v3 ??
      providers.hupijiao ??
      (devMockEnabled ? (providers.dev_mock ?? null) : null)
  }

  return { active, providers, devMockEnabled }
}
