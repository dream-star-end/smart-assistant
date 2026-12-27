/** Inline keyboard presentation. Keep the public callback API for existing consumers. */
import { buildSignedCallbackData } from './approvalIntegrity.js'
import type { TelegramInlineKeyboardMarkup } from './botApi.js'

export {
  buildSignedCallbackData,
  decisionIdDigest8,
  timingSafeEqualAscii,
  verifyTelegramApprovalCallback,
  type TelegramApprovalAction,
  type VerifyTelegramCallbackResult,
} from './approvalIntegrity.js'

export interface BuildTelegramApprovalCardParams {
  secret: string
  chatId: string | number
  decisionId: string
  code: string
  title: string
  summary: string
  sourceLabel?: string
  riskLabel?: string
  expiresAtMs?: number
  nowMs?: number
}

export function buildTelegramApprovalCard(params: BuildTelegramApprovalCardParams): {
  text: string
  reply_markup: TelegramInlineKeyboardMarkup
} {
  const header = [
    '【待拍板】',
    params.riskLabel ? `[${params.riskLabel}]` : '',
    params.sourceLabel ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  const text = [
    header,
    `事项：${params.title}`,
    `摘要：${params.summary.slice(0, 300)}`,
    `短码：${params.code}（也可回复 /approve ${params.code} 或 /deny ${params.code}）`,
  ].join('\n')

  const approveData = buildSignedCallbackData({
    secret: params.secret,
    action: 'approve',
    code: params.code,
    decisionId: params.decisionId,
    chatId: params.chatId,
    expiresAtMs: params.expiresAtMs,
    nowMs: params.nowMs,
  })
  const denyData = buildSignedCallbackData({
    secret: params.secret,
    action: 'deny',
    code: params.code,
    decisionId: params.decisionId,
    chatId: params.chatId,
    expiresAtMs: params.expiresAtMs,
    nowMs: params.nowMs,
  })

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: `✅ 批准 (${params.code})`, callback_data: approveData },
          { text: `❌ 拒绝 (${params.code})`, callback_data: denyData },
        ],
      ],
    },
  }
}
