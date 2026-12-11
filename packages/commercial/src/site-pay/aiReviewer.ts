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
      const prevScript = (input.previousScriptSha256 ?? '').trim()
      const nextScript = (input.scriptSha256 ?? '').trim()
      const scriptUnchanged = prevScript === nextScript

      // #06: Complete before/after evidence + controlled preview + unchanged script hash required for auto-renew
      const hasSubstantiveEvidence =
        hasPreview && hasPrevSummary && hasNewSummary && scriptUnchanged

      if (!hasSubstantiveEvidence) {
        const missingReasons: string[] = []
        if (!hasPreview) missingReasons.push('未采集到受控平台域页面预览')
        if (!hasPrevSummary) missingReasons.push('缺少上次核准版本内容摘要基线')
        if (!hasNewSummary) missingReasons.push('缺少本次发版内容摘要')
        if (!scriptUnchanged) missingReasons.push('检测到前端脚本或内联 <script> 指纹变化')
        return {
          model,
          riskLevel: 'yellow',
          recommendation: 'review',
          plainSummary: `发版复检不满足自动续期证据门槛（${missingReasons.join('；')}），按安全红线禁止自动续期，已转管理员人工复核。`,
          findings: [
            {
              severity: 'warn',
              category: scriptUnchanged ? 'missing_evidence' : 'script_changed',
              title: scriptUnchanged ? '缺少完整前后对比证据' : '前端脚本指纹发生变化',
              detail: missingReasons.join('；'),
            },
          ],
          hasSubstantiveEvidence: false,
        }
      }

      const systemPrompt = [
        '你是 OpenClaude 站点支付发版变更复检官。该站点之前已通过支付审批，现发布了新版本。',
        '请对比原核准用途、旧版内容摘要与新版页面实质内容，判断本次更新是否仅为文案/样式/小功能微调且仍符合原核准用途，还是存在变更业务用途、接入违规商品/诱导欺诈/异常收款逻辑的风险。',
        '只有确定安全且与原核准用途完全一致时，才返回 riskLevel="green" 且 recommendation="approve"；任何不确定情况均返回 yellow/red 与 review/reject。',
        '严格输出 JSON：{ "riskLevel": "green"|"yellow"|"red", "recommendation": "approve"|"review"|"reject", "plainSummary": "白话中文结论", "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "diff|compliance|security", "title": "...", "detail": "..." }] }',
      ].join('\n')

      const userPrompt = JSON.stringify(
        {
          slug: input.slug,
          title: input.title,
          approvedPurpose: input.approvedPurpose,
          previousContentSha256: input.previousContentSha256,
          contentSha256: input.contentSha256,
          previousServerApiSha256: input.previousServerApiSha256,
          serverApiSha256: input.serverApiSha256,
          previousScriptSha256: prevScript || null,
          scriptSha256: nextScript || null,
          hasServerApi: input.hasServerApi,
          fileSummary: input.fileSummary?.slice(0, 50) ?? [],
          serverApiSnippet: input.serverApiSnippet ? input.serverApiSnippet.slice(0, 3000) : null,
          previousContentSummary: input.previousContentSummary!.slice(0, 3000),
          contentSummary: input.contentSummary!.slice(0, 4000),
          liveSitePreview: input.liveSitePreview!.slice(0, 4000),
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
        opts.logger?.warn('site_pay_ai_publish_diff_fail_closed', {
          siteId: input.siteId,
          slug: input.slug,
          reason: reason.slice(0, 200),
        })
        return {
          model,
          riskLevel: 'unavailable',
          recommendation: 'review',
          plainSummary:
            '站点新版本发版后 AI 自动复检未完成，为防止偷梁换柱，系统已自动将该站保持「需重新复审」并暂停新建收款单，等待管理员确认。',
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: '发版复检 AI 不可用（已 fail-closed 降级复审）',
              detail: `原因：${reason.slice(0, 180)}`,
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
        '你是 OpenClaude 站点支付 L3 定期巡检官。',
        '请对比站点已核准用途、已核准指纹与当前线上内容、近期订单/退款指标，判断是否存在用途漂移、违规内容上线或异常欺诈迹象。',
        '严格输出 JSON：{ "riskLevel": "green"|"yellow"|"red", "shouldAlert": boolean, "severity": "info"|"warn"|"high"|"critical", "shouldFreezeSettlement": boolean, "title": "告警简标题", "plainSummary": "通俗中文白话巡检结论", "findings": [{ "severity": "info"|"warn"|"high"|"critical", "category": "patrol", "title": "...", "detail": "..." }] }',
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
        const shouldFreezeSettlement =
          typeof parsed.shouldFreezeSettlement === 'boolean'
            ? parsed.shouldFreezeSettlement
            : riskLevel === 'red'
        return {
          model,
          riskLevel,
          shouldAlert,
          severity: normalizeSeverity(parsed.severity ?? (riskLevel === 'red' ? 'high' : 'warn')),
          shouldFreezeSettlement,
          title:
            typeof parsed.title === 'string' && parsed.title.trim()
              ? parsed.title.trim().slice(0, 120)
              : riskLevel === 'green'
                ? 'L3 巡检通过'
                : 'L3 巡检发现风险信号',
          plainSummary: plainSummary.slice(0, 600),
          findings: normalizeFindings(parsed.findings),
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        opts.logger?.warn('site_pay_ai_patrol_fail_closed', {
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
          title: 'L3 定期巡检 AI 暂不可用（建议人工抽查）',
          plainSummary: `定期巡检调用 AI 失败（${reason.slice(0, 140)}），已生成提醒告警单供管理员人工抽查。`,
          findings: [
            {
              severity: 'warn',
              category: 'ai_unavailable',
              title: 'AI 巡检不可用',
              detail: reason.slice(0, 180),
            },
          ],
        }
      }
    },
  }
}
