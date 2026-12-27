/**
 * Feishu (Lark) Webhook Signature Verification, AES-256-CBC Payload Decryption,
 * Verification Token check, and Interactive Card Action HMAC signing.
 *
 * Zero external dependencies — pure `node:crypto`.
 */

import { computeFeishuSignature, signFeishuCardAction, timingSafeEqualStr } from './messageCodec.js'
export { computeFeishuSignature, signFeishuCardAction, timingSafeEqualStr }
export { decryptFeishuPayload, encryptFeishuPayload } from './messageCodec.js'

export const FEISHU_TIMESTAMP_HEADER = 'x-lark-request-timestamp'
export const FEISHU_NONCE_HEADER = 'x-lark-request-nonce'
export const FEISHU_SIGNATURE_HEADER = 'x-lark-signature'
export const DEFAULT_FEISHU_MAX_SKEW_MS = 5 * 60_000

export type VerifyFeishuSignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing_headers' | 'timestamp_out_of_window' | 'signature_mismatch' }

/**
 * Verify Feishu webhook signature (`X-Lark-Request-Timestamp`, `X-Lark-Request-Nonce`,
 * `X-Lark-Signature`) and guard against timestamp replay outside `maxSkewMs`.
 */
export function verifyFeishuSignature(params: {
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  encryptKey: string
  nowMs?: number
  maxSkewMs?: number
}): VerifyFeishuSignatureResult {
  const readHeader = (name: string): string => {
    const direct = params.headers[name]
    if (typeof direct === 'string') return direct.trim()
    if (Array.isArray(direct) && typeof direct[0] === 'string') return direct[0].trim()
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(params.headers)) {
      if (k.toLowerCase() === lower) {
        if (typeof v === 'string') return v.trim()
        if (Array.isArray(v) && typeof v[0] === 'string') return v[0].trim()
      }
    }
    return ''
  }

  const timestamp = readHeader(FEISHU_TIMESTAMP_HEADER)
  const nonce = readHeader(FEISHU_NONCE_HEADER)
  const signature = readHeader(FEISHU_SIGNATURE_HEADER)
  if (!timestamp || !nonce || !signature) {
    return { ok: false, reason: 'missing_headers' }
  }

  const tsSec = Number(timestamp)
  const nowMs = params.nowMs ?? Date.now()
  const maxSkewMs = params.maxSkewMs ?? DEFAULT_FEISHU_MAX_SKEW_MS
  if (!Number.isFinite(tsSec) || Math.abs(nowMs - tsSec * 1000) > maxSkewMs) {
    return { ok: false, reason: 'timestamp_out_of_window' }
  }

  const expected = computeFeishuSignature({
    timestamp,
    nonce,
    encryptKey: params.encryptKey,
    rawBody: params.rawBody,
  })
  if (!timingSafeEqualStr(expected, signature)) {
    return { ok: false, reason: 'signature_mismatch' }
  }
  return { ok: true }
}

export function verifyFeishuToken(providedToken: unknown, expectedToken?: string): boolean {
  const expected = expectedToken?.trim()
  // Fail-closed: empty/missing verificationToken MUST NOT allow unauthenticated webhook traffic.
  if (!expected) return false
  if (typeof providedToken !== 'string' || !providedToken) return false
  return timingSafeEqualStr(providedToken, expected)
}

export function verifyFeishuCardActionSignature(params: {
  secret: string
  signature: string
  action: 'approve' | 'deny'
  code: string
  decisionId: string
  chatId: string
  expiresAtMs: number
}): boolean {
  if (!params.signature) return false
  const expected = signFeishuCardAction({
    secret: params.secret,
    action: params.action,
    code: params.code,
    decisionId: params.decisionId,
    chatId: params.chatId,
    expiresAtMs: params.expiresAtMs,
  })
  return timingSafeEqualStr(expected, params.signature)
}
