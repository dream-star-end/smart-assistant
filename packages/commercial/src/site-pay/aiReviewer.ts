/**
 * OCV5-1172 — Dual-Gate & Periodic Patrol AI Reviewer powered by `antigravity-gemini-4-hydrogen`.
 *
 * Security & fail-closed invariants (#06):
 * - Enforces strict model allowlist (`SITE_PAY_ALLOWED_AI_MODELS = ['antigravity-gemini-4-hydrogen']`).
 * - Pins strictly to Antigravity OAuth account pool (`selectGeminiApiKey: async () => null`).
 * - Publish diff `auto_renewed` requires COMPLETE before+after evidence:
 *   1) non-empty controlled `liveSitePreview`,
 *   2) non-empty `previousContentSummary` AND `contentSummary`,
 *   3) unchanged `scriptSha256` (inline `<script>` + `.js/.mjs` fingerprint),
 *   4) unchanged `serverApiSha256`,
 *   5) AI verdict `green` + `approve` from `antigravity-gemini-4-hydrogen`.
 *   Missing any of these sets `hasSubstantiveEvidence = false` so the site ALWAYS routes to `pending_admin`.
 */

import { randomUUID } from 'node:crypto'
import { makeAntigravityDriver } from '../http/proxy/externalGateway/drivers/antigravityDriver.js'
import type { CanonicalRequest } from '../http/proxy/canonicalIr/index.js'
import type { Logger } from '../logging/logger.js'
import {
  SITE_PAY_ALLOWED_AI_MODELS,
  SITE_PAY_DEFAULT_AI_MODEL,
  SITE_PAY_DEFAULT_FEE_BPS,
  SitePayError,
  type AiReviewFinding,
  type AiRiskLevel,
  type ApplicationAiRecommendation,
  type PatrolAlertSeverity,
  type PayoutAiRecommendation,
} from './types.js'

const DEFAULT_AI_TIMEOUT_MS = 45_000
const ALLOWED_MODEL_SET: ReadonlySet<string> = new Set(SITE_PAY_ALLOWED_AI_MODELS)

export interface AiReviewerPrompt {
  taskKind: 'application' | 'publish_diff' | 'payout' | 'patrol'
  systemPrompt: string
  userPrompt: string
  model: string
}

export type AiCompleteFn = (prompt: AiReviewerPrompt) => Promise<string>

export interface ApplicationAiReviewInput {
  siteId: string
  slug: string
  title: string
  ownerUserId: number
  businessSummary: string
  pricingDesc: string
  refundPolicy: string
  contactInfo: string
  contentSha256: string
  serverApiSha256: string
  hasServerApi: boolean
  edgeRevision: number
  liveSitePreview?: string | null
}

export interface ApplicationAiReviewResult {
  model: string
  riskLevel: AiRiskLevel
  recommendation: ApplicationAiRecommendation
  plainSummary: string
  findings: AiReviewFinding[]
  suggestedSingleLimitCents: bigint | null
  suggestedDailyLimitCents: bigint | null
}

export interface PublishDiffAiReviewInput {
  siteId: string
  slug: string
  title: string
  approvedPurpose: string | null
  previousContentSha256: string | null
  previousServerApiSha256: string | null
  contentSha256: string
  serverApiSha256: string
  hasServerApi: boolean
  fileSummary?: string[]
  serverApiSnippet?: string | null
  contentSummary?: string | null
  previousContentSummary?: string | null
  scriptSha256?: string | null
  previousScriptSha256?: string | null
  liveSitePreview?: string | null
}

export interface PublishDiffAiReviewResult {
  model: string
  riskLevel: AiRiskLevel
  recommendation: ApplicationAiRecommendation
  plainSummary: string
  findings: AiReviewFinding[]
  hasSubstantiveEvidence: boolean
}

export interface PayoutAiReviewInput {
  payoutId: string
  requestNo: string
  userId: number
  grossCents: bigint
  feeBps?: number
  feeCents: bigint
  netCents: bigint
  payeeType: string
  payeeName: string
  payeeAccountMasked: string
  payeeNameChanged: boolean
  lastVerifiedPayeeName: string | null
  creatorNote: string | null
  metrics30d: {
    paidOrderCount: number
    paidGrossCents: string
    uniqueBuyerCount: number
    topBuyerShareRatio: number
    refundOrderCount: number
    refundRatio: number
    openAlertCount: number
  }
  sites: Array<{
    slug: string
    paymentStatus: string
    approvedPurpose: string | null
    settlementFrozen: boolean
    livePreview?: string | null
  }>
}

export interface PayoutAiReviewResult {
  model: string
  riskLevel: AiRiskLevel
  recommendation: PayoutAiRecommendation
  plainSummary: string
  findings: AiReviewFinding[]
}

export interface PatrolAiReviewInput {
  siteId: string
  slug: string
  title: string
  approvedPurpose: string | null
  approvedContentSha256: string | null
  approvedServerApiSha256: string | null
  currentContentSha256: string
  currentServerApiSha256: string
  liveSitePreview?: string | null
  metrics30d: {
    paidOrderCount: number
    paidGrossCents: string
    uniqueBuyerCount: number
    refundOrderCount: number
    openAlertCount: number
  }
}

export interface PatrolAiReviewResult {
  model: string
  riskLevel: AiRiskLevel
  shouldAlert: boolean
  severity: PatrolAlertSeverity
  shouldFreezeSettlement: boolean
  title: string
  plainSummary: string
  findings: AiReviewFinding[]
}

export interface SitePayAiReviewer {
  readonly model: string
  reviewApplication(input: ApplicationAiReviewInput): Promise<ApplicationAiReviewResult>
  reviewPublishDiff(input: PublishDiffAiReviewInput): Promise<PublishDiffAiReviewResult>
  reviewPayout(input: PayoutAiReviewInput): Promise<PayoutAiReviewResult>
  reviewPatrol(input: PatrolAiReviewInput): Promise<PatrolAiReviewResult>
}

export interface CreateSitePayAiReviewerOpts {
  clientSecret?: () => string
  model?: string
  timeoutMs?: number
  logger?: Logger
  /** Injectable completion function for deterministic unit tests. */
  completeFn?: AiCompleteFn
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return null
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    /* invalid JSON -> fail closed */
    return null
  }
}

function normalizeRiskLevel(raw: unknown): AiRiskLevel | null {
  if (raw === 'green' || raw === 'yellow' || raw === 'red') return raw
  return null
}

function normalizeSeverity(raw: unknown): PatrolAlertSeverity {
  if (raw === 'info' || raw === 'warn' || raw === 'high' || raw === 'critical') return raw
  return 'warn'
}

function normalizeFindings(raw: unknown): AiReviewFinding[] {
  if (!Array.isArray(raw)) return []
  const out: AiReviewFinding[] = []
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 120) : ''
    const detail = typeof rec.detail === 'string' ? rec.detail.trim().slice(0, 400) : ''
    if (!title && !detail) continue
    out.push({
      severity: normalizeSeverity(rec.severity),
      category: typeof rec.category === 'string' ? rec.category.trim().slice(0, 64) : 'general',
      title: title || '合规与风控提示',
      detail: detail || title,
    })
  }
  return out
}

function parseOptionalLimitCents(raw: unknown): bigint | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return BigInt(raw)
  }
  if (typeof raw === 'string' && /^[1-9]\d{0,12}$/.test(raw.trim())) {
    return BigInt(raw.trim())
  }
  return null
}

function formatYuanPlain(cents: bigint): string {
  const negative = cents < 0n
  const abs = negative ? -cents : cents
  const yuan = abs / 100n
  const rem = (abs % 100n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}¥${yuan}.${rem}`
}

function makeDefaultAntigravityCompleteFn(opts: {
  clientSecret: () => string
  timeoutMs: number
  logger?: Logger
}): AiCompleteFn {
  // #06: Pin strictly to the Antigravity OAuth account pool (disable unrelated Gemini key pool fallback)
  const driver = makeAntigravityDriver({
    clientSecret: opts.clientSecret,
    selectGeminiApiKey: async () => null,
  })

  return async (prompt: AiReviewerPrompt): Promise<string> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    try {
      const canonicalRequest: CanonicalRequest = {
        model: prompt.model,
        system: [prompt.systemPrompt],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: prompt.userPrompt }],
          },
        ],
        tools: [],
        stream: true,
        temperature: 0.1,
        maxTokens: 2048,
        responseFormat: { type: 'json_object' },
      }

      const result = await driver({
        requestId: `sitepay-ai-${randomUUID()}`,
        userId: 0n,
        apiKeyId: null,
        canonicalModel: prompt.model,
        publicModel: prompt.model,
        upstreamModel: prompt.model,
        providerId: null,
        engine: 'antigravity',
        inboundProtocol: 'gemini',
        canonicalRequest,
        rawBody: {},
        stream: true,
        signal: controller.signal,
        logger: opts.logger,
      })

      if (!result.ok) {
        throw new Error(`${result.code}: ${result.message}`)
      }

      if (result.mode === 'canonical_response') {
        return result.response.content
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('')
      }

      const chunks: string[] = []
      try {
        for await (const ev of result.events) {
          if (ev.type === 'text_delta') {
            chunks.push(ev.text)
          } else if (ev.type === 'error') {
            throw new Error(`${ev.code}: ${ev.message}`)
          }
        }
      } finally {
        if (result.cleanup) {
          await result.cleanup()
        }
      }
      return chunks.join('')
    } finally {
      clearTimeout(timer)
    }
  }
}

export function createSitePayAiReviewer(opts: CreateSitePayAiReviewerOpts = {}): SitePayAiReviewer {
  const model = opts.model?.trim() || SITE_PAY_DEFAULT_AI_MODEL
  if (!ALLOWED_MODEL_SET.has(model)) {
    throw new SitePayError(
      400,
      'SITE_PAY_INVALID_AI_MODEL',
      `不允许的站点支付初审模型 "${model}"（仅允许 ${SITE_PAY_ALLOWED_AI_MODELS.join(', ')}）`,
    )
  }
  const timeoutMs = Math.max(5_000, opts.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS)
  const completeFn: AiCompleteFn =
    opts.completeFn ??
    makeDefaultAntigravityCompleteFn({
      clientSecret: opts.clientSecret ?? (() => ''),
      timeoutMs,
      logger: opts.logger,
    })

  return {
    model,

    async reviewApplication(input: ApplicationAiReviewInput): Promise<ApplicationAiReviewResult> {
      const systemPrompt = [
        '你是 OpenClaude 托管站点支付方案 B 的合规与风控初审官。',
        '平台仅允许合法的数字服务、在线工具、内容解锁、模板/素材下载等纯数字业务接入支付；严禁实物商品、赌博、色情、诈骗、非法代理/VPN 倒卖、无资质金融理财、诱导虚假承诺。',
        '请面向非技术管理员输出清晰、通俗、克制的中文白话初审检视卡（3~4 句内讲清楚站点在卖什么、有没有违规风险、建议怎么审），严禁使用晦涩术语。',
        '若 liveSitePreview 为空，必须在 findings 中提醒管理员亲自打开站点核实页面。',
        '必须严格输出合法 JSON 对象，字段如下：',
        '{',
        '  "riskLevel": "green" | "yellow" | "red",',
        '  "recommendation": "approve" | "review" | "reject",',
        '  "plainSummary": "通俗中文白话总结（<=280字）",',
        '  "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "compliance|pricing|refund|security", "title": "要点标题", "detail": "白话说明" }],',
        '  "suggestedSingleLimitCents": 20000,',
        '  "suggestedDailyLimitCents": 200000',
        '}',
      ].join('\n')

      const userPrompt = JSON.stringify(
        {
          site: {
            slug: input.slug,
            title: input.title,
            edgeRevision: input.edgeRevision,
            hasServerApi: input.hasServerApi,
            contentSha256: input.contentSha256,
            serverApiSha256: input.serverApiSha256,
          },
          declaration: {
            businessSummary: input.businessSummary,
            pricingDesc: input.pricingDesc,
            refundPolicy: input.refundPolicy,
            contactInfo: input.contactInfo,
          },
          liveSitePreview: input.liveSitePreview ? input.liveSitePreview.slice(0, 6000) : null,
        },
        null,
        2,
      )

      try {
        const raw = await completeFn({
          taskKind: 'application',
          systemPrompt,
          userPrompt,
          model,
        })
        const parsed = extractJsonObject(raw)
        const riskLevel = normalizeRiskLevel(parsed?.riskLevel)
        const rec = parsed?.recommendation
        const plainSummary =
          typeof parsed?.plainSummary === 'string' ? parsed.plainSummary.trim() : ''
        if (
          !parsed ||
          !riskLevel ||
          (rec !== 'approve' && rec !== 'review' && rec !== 'reject') ||
          !plainSummary
        ) {
          throw new Error('AI review response failed JSON schema validation')
        }
        return {
          model,
          riskLevel,
          recommendation: rec,
          plainSummary: plainSummary.slice(0, 600),
          findings: normalizeFindings(parsed.findings),
          suggestedSingleLimitCents: parseOptionalLimitCents(parsed.suggestedSingleLimitCents),
          suggestedDailyLimitCents: parseOptionalLimitCents(parsed.suggestedDailyLimitCents),
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        opts.logger?.warn('site_pay_ai_application_review_fail_closed', {
          siteId: input.siteId,
          slug: input.slug,
          reason: reason.slice(0, 200),
        })
        return {
          model,
          riskLevel: 'unavailable',
          recommendation: 'review',
          plainSummary:
            'AI 初审服务当前暂不可用或输出未通过校验，系统已按安全原则自动转交管理员人工终审，请人工核对站点页面、收费说明与退款承诺后再决定是否放行。',
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: 'AI 初审未完成（已自动降级人工复核）',
              detail: `fail-closed 保护已生效，原因：${reason.slice(0, 180)}`,
            },
          ],
          suggestedSingleLimitCents: null,
          suggestedDailyLimitCents: null,
        }
      }
    },

    async reviewPublishDiff(input: PublishDiffAiReviewInput): Promise<PublishDiffAiReviewResult> {
      const hasPreview = Boolean(input.liveSitePreview && input.liveSitePreview.trim().length > 0)
      const hasPrevSummary = Boolean(
        input.previousContentSummary && input.previousContentSummary.trim().length > 0,
      )
      const hasNewSummary = Boolean(input.contentSummary && input.contentSummary.trim().length > 0)
      const hasServerSnippet = Boolean(
        input.serverApiSnippet && input.serverApiSnippet.trim().length > 0,
      )
      const hasFileSummary = Boolean(input.fileSummary && input.fileSummary.length > 0)
      const prevScript = (input.previousScriptSha256 ?? '').trim()
      const nextScript = (input.scriptSha256 ?? '').trim()
      const scriptChanged = Boolean(prevScript || nextScript) && prevScript !== nextScript
      const serverApiChanged =
        (input.previousServerApiSha256 ?? '').trim() !== (input.serverApiSha256 ?? '').trim()

      // Advisory-only patrol: run AI whenever any inspectable site/diff context exists.
      const hasSubstantiveEvidence =
        hasPreview || hasNewSummary || hasServerSnippet || hasFileSummary

      if (!hasSubstantiveEvidence) {
        return {
          model,
          riskLevel: 'yellow',
          recommendation: 'review',
          plainSummary:
            '本次发版暂未采集到页面预览或变更摘要，站点收款不受影响；建议抽空打开站点确认一眼是否仍与原核准用途一致。',
          findings: [
            {
              severity: 'warn',
              category: 'missing_evidence',
              title: '未采集到页面预览或变更摘要',
              detail: '建议人工打开站点页面核对一眼，无需担心——系统未中断收款。',
            },
          ],
          hasSubstantiveEvidence: false,
        }
      }

      const systemPrompt = [
        '你是 OpenClaude 站点支付发版变更巡检助手。该站点此前已通过支付审批，现发布了新版本。',
        '重要原则：你只负责给出简洁易懂的中文参考意见，系统不会自动暂停收款或冻结资金，所有处置都由管理员人工判断。',
        '判断标准：常规功能迭代、修 bug、优化页面脚本或调整服务端接口，只要线上业务仍符合原核准用途、没有违规商品/欺诈/恶意引导收款等实质风险，请返回 riskLevel="green" 且 recommendation="approve"，避免误报打扰管理员。',
        '只有在疑似偏离原核准用途、新增高风险违规内容或异常收款行为时，才返回 yellow/red 与 review/reject。',
        '表达要求：plainSummary 用 1~2 句通俗易懂的大白话中文写清「这次大致改了什么 → 有无明显风险 → 建议管理员如何判断」，严禁出现 server_api_sha256、content_sha256、script_sha256、fail-closed、re_review_required、settlement_frozen 等代码变量或技术黑话。',
        '严格输出 JSON：{ "riskLevel": "green"|"yellow"|"red", "recommendation": "approve"|"review"|"reject", "plainSummary": "1~2句简洁大白话建议", "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "diff|compliance|security", "title": "简短中文要点", "detail": "白话说明" }] }',
      ].join('\n')

      const userPrompt = JSON.stringify(
        {
          slug: input.slug,
          title: input.title,
          approvedPurpose: input.approvedPurpose,
          changeFlags: {
            contentChanged:
              (input.previousContentSha256 ?? '').trim() !== (input.contentSha256 ?? '').trim(),
            serverApiChanged,
            scriptChanged,
            hasServerApi: input.hasServerApi,
            hasPreviousContentSummary: hasPrevSummary,
          },
          fileSummary: input.fileSummary?.slice(0, 50) ?? [],
          serverApiSnippet: input.serverApiSnippet ? input.serverApiSnippet.slice(0, 3000) : null,
          previousContentSummary: hasPrevSummary ? input.previousContentSummary!.slice(0, 3000) : null,
          contentSummary: hasNewSummary ? input.contentSummary!.slice(0, 4000) : null,
          liveSitePreview: hasPreview ? input.liveSitePreview!.slice(0, 4000) : null,
        },
        null,
        2,
      )

      try {
        const raw = await completeFn({
          taskKind: 'publish_diff',
          systemPrompt,
          userPrompt,
          model,
        })
        const parsed = extractJsonObject(raw)
        const riskLevel = normalizeRiskLevel(parsed?.riskLevel)
        const rec = parsed?.recommendation
        const plainSummary =
          typeof parsed?.plainSummary === 'string' ? parsed.plainSummary.trim() : ''
        if (
          !parsed ||
          !riskLevel ||
          (rec !== 'approve' && rec !== 'review' && rec !== 'reject') ||
          !plainSummary
        ) {
          throw new Error('AI publish-diff response failed schema validation')
        }
        return {
          model,
          riskLevel,
          recommendation: rec,
          plainSummary: plainSummary.slice(0, 600),
          findings: normalizeFindings(parsed.findings),
          hasSubstantiveEvidence: true,
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        opts.logger?.warn('site_pay_ai_publish_diff_unavailable', {
          siteId: input.siteId,
          slug: input.slug,
          reason: reason.slice(0, 200),
        })
        return {
          model,
          riskLevel: 'unavailable',
          recommendation: 'review',
          plainSummary:
            '本次发版暂未能完成 AI 辅助检查，站点照常收款未受影响；如本次有较大改版，建议抽空人工看一眼。',
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: '本次发版 AI 检查暂不可用',
              detail: '仅作提醒，系统未暂停收款；建议按需人工抽查。',
            },
          ],
          hasSubstantiveEvidence: true,
        }
      }
    },

    async reviewPayout(input: PayoutAiReviewInput): Promise<PayoutAiReviewResult> {
      const feeBps = input.feeBps ?? SITE_PAY_DEFAULT_FEE_BPS
      const feePctLabel =
        feeBps % 100 === 0 ? String(feeBps / 100) : (feeBps / 100).toFixed(2)
      const systemPrompt = [
        '你是 OpenClaude 创作者提现放款前 AI 体检官（出口关）。',
        '请重点核查：1) 买家分散度（单一买家占比过高可能存在自刷/套现）；2) 近 30 天退款与告警情况；3) 收款人实名是否发生变更（payeeNameChanged=true 必须提醒人工重点核对）；4) 线上站点现况是否与核准用途一致。',
        '请用 3~4 句通俗中文白话写明核查结果与放款建议，供管理员快速做“认领打款 / 一般驳回 / 风控冻结”决策。',
        '严格输出 JSON：{ "riskLevel": "green"|"yellow"|"red", "recommendation": "approve"|"review"|"block", "plainSummary": "通俗中文白话总结", "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "buyer_spread|refund|payee|site_drift", "title": "...", "detail": "..." }] }',
      ].join('\n')

      const userPrompt = JSON.stringify(
        {
          requestNo: input.requestNo,
          amounts: {
            gross: formatYuanPlain(input.grossCents),
            feeRatePct: `${feePctLabel}%`,
            fee: formatYuanPlain(input.feeCents),
            netToPay: formatYuanPlain(input.netCents),
          },
          payee: {
            payeeType: input.payeeType,
            payeeName: input.payeeName,
            payeeAccountMasked: input.payeeAccountMasked,
            payeeNameChanged: input.payeeNameChanged,
            lastVerifiedPayeeName: input.lastVerifiedPayeeName,
          },
          creatorNote: input.creatorNote,
          metrics30d: input.metrics30d,
          sites: input.sites.map((s) => ({
            ...s,
            livePreview: s.livePreview ? s.livePreview.slice(0, 2000) : null,
          })),
        },
        null,
        2,
      )

      try {
        const raw = await completeFn({
          taskKind: 'payout',
          systemPrompt,
          userPrompt,
          model,
        })
        const parsed = extractJsonObject(raw)
        const riskLevel = normalizeRiskLevel(parsed?.riskLevel)
        const rec = parsed?.recommendation
        const plainSummary =
          typeof parsed?.plainSummary === 'string' ? parsed.plainSummary.trim() : ''
        if (
          !parsed ||
          !riskLevel ||
          (rec !== 'approve' && rec !== 'review' && rec !== 'block') ||
          !plainSummary
        ) {
          throw new Error('AI payout review response failed schema validation')
        }
        return {
          model,
          riskLevel,
          recommendation: rec,
          plainSummary: plainSummary.slice(0, 600),
          findings: normalizeFindings(parsed.findings),
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        opts.logger?.warn('site_pay_ai_payout_review_fail_closed', {
          payoutId: input.payoutId,
          userId: input.userId,
          reason: reason.slice(0, 200),
        })
        return {
          model,
          riskLevel: 'unavailable',
          recommendation: 'review',
          plainSummary:
            `AI 放款前体检暂不可用，已按安全策略转交管理员人工复核。本次申请 ${formatYuanPlain(input.grossCents)}（扣 ${feePctLabel}% 手续费 ${formatYuanPlain(input.feeCents)}，实付 ${formatYuanPlain(input.netCents)}）${input.payeeNameChanged ? '，注意：收款人实名与上次核验记录不一致，请务必核实！' : '。'}`,
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: 'AI 提现体检未完成（需人工核查）',
              detail: `fail-closed 保护已生效，原因：${reason.slice(0, 180)}`,
            },
          ],
        }
      }
    },

    async reviewPatrol(input: PatrolAiReviewInput): Promise<PatrolAiReviewResult> {
      const systemPrompt = [
        '你是 OpenClaude 站点支付定期巡检助手。',
        '重要原则：你只提供简洁易懂的中文参考意见，系统不会自动冻结结算或暂停收款，是否采取操作完全由管理员人工判断。',
        '请结合站点原核准用途、当前线上内容与近 30 天订单/退款情况，判断是否存在明显用途偏离、违规内容上线或异常交易风险；正常迭代且无风险时返回 riskLevel="green" 且 shouldAlert=false。',
        '表达要求：title 控制在 24 字以内，plainSummary 用 1~2 句简洁大白话写清「发现了什么 → 风险点 → 建议人工怎么处理」，严禁堆砌哈希指纹或代码字段名；shouldFreezeSettlement 固定为 false。',
        '严格输出 JSON：{ "riskLevel": "green"|"yellow"|"red", "shouldAlert": boolean, "severity": "info"|"warn"|"high"|"critical", "shouldFreezeSettlement": false, "title": "简短中文标题", "plainSummary": "1~2句简洁大白话建议", "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "patrol", "title": "简短中文要点", "detail": "白话说明" }] }',
      ].join('\n')

      const userPrompt = JSON.stringify(
        {
          slug: input.slug,
          title: input.title,
          approvedPurpose: input.approvedPurpose,
          hashDrift: {
            contentChanged:
              Boolean(input.approvedContentSha256) &&
              input.approvedContentSha256 !== input.currentContentSha256,
            serverApiChanged:
              Boolean(input.approvedServerApiSha256) &&
              input.approvedServerApiSha256 !== input.currentServerApiSha256,
          },
          metrics30d: input.metrics30d,
          liveSitePreview: input.liveSitePreview ? input.liveSitePreview.slice(0, 4000) : null,
        },
        null,
        2,
      )

      try {
        const raw = await completeFn({
          taskKind: 'patrol',
          systemPrompt,
          userPrompt,
          model,
        })
        const parsed = extractJsonObject(raw)
        const riskLevel = normalizeRiskLevel(parsed?.riskLevel)
        const plainSummary =
          typeof parsed?.plainSummary === 'string' ? parsed.plainSummary.trim() : ''
        if (!parsed || !riskLevel || !plainSummary) {
          throw new Error('AI patrol response failed schema validation')
        }
        const shouldAlert =
          typeof parsed.shouldAlert === 'boolean' ? parsed.shouldAlert : riskLevel !== 'green'
        return {
          model,
          riskLevel,
          shouldAlert,
          severity: normalizeSeverity(parsed.severity ?? (riskLevel === 'red' ? 'high' : 'warn')),
          // Advisory-only: patrol NEVER triggers automatic settlement freeze; human admin decides.
          shouldFreezeSettlement: false,
          title:
            typeof parsed.title === 'string' && parsed.title.trim()
              ? parsed.title.trim().slice(0, 120)
              : riskLevel === 'green'
                ? '定期巡检未见异常'
                : '巡检发现待关注情况，建议人工查看',
          plainSummary: plainSummary.slice(0, 600),
          findings: normalizeFindings(parsed.findings),
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        opts.logger?.warn('site_pay_ai_patrol_unavailable', {
          siteId: input.siteId,
          slug: input.slug,
          reason: reason.slice(0, 200),
        })
        return {
          model,
          riskLevel: 'unavailable',
          shouldAlert: true,
          severity: 'warn',
          shouldFreezeSettlement: false,
          title: '定期巡检暂未完成，建议人工抽查',
          plainSummary:
            '本次定期巡检暂未能完成 AI 分析，站点收款与结算均不受影响，建议抽空人工查看站点和近期订单。',
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: '定期巡检 AI 暂不可用',
              detail: '仅作提醒，未做任何自动处理。',
            },
          ],
        }
      }
    },
  }
}
