/**
 * Deterministic static safety precheck & >24h pending SLA evaluator for skill,
 * agent, and connector marketplace submissions (OCV5-933).
 */
import { type Logger, createLogger } from '../logging/logger.js'
import { type HumanMeta, humanMetaScanBody } from './marketplaceMeta.js'
import { type RiskFlag, scanSkillArtifact } from './skillScanner.js'

const precheckLogger = createLogger({ base: { module: 'marketplace-precheck' } })

export const MARKETPLACE_ESTIMATED_SLA_HOURS = 24 as const
export const MARKETPLACE_PENDING_SLA_MS = MARKETPLACE_ESTIMATED_SLA_HOURS * 60 * 60 * 1000

const SLA_ALERT_DEDUP_MS = 60 * 60 * 1000
const MAX_SLA_ALERT_CACHE = 1024
const slaOverdueWarnedAt = new Map<string, number>()

export type MarketplacePrecheckRiskLevel = 'low' | 'medium' | 'high'

export interface MarketplacePrecheckCheck {
  readonly id: string
  readonly passed: boolean
  readonly severity: MarketplacePrecheckRiskLevel
  readonly summary: string
}

export interface MarketplaceAutoPrecheckResult {
  readonly passed: boolean
  readonly riskLevel: MarketplacePrecheckRiskLevel
  readonly checks: MarketplacePrecheckCheck[]
  readonly estimatedSlaHours: 24
}

export interface MarketplaceAutoPrecheckInput {
  readonly kind?: 'skill' | 'agent' | 'connector'
  readonly name: string
  readonly description: string
  readonly tags?: readonly string[]
  readonly bodyText?: string | null
  readonly humanMeta?: Partial<HumanMeta> | null
  readonly riskFlags?: readonly RiskFlag[] | null
  readonly hasBundleScripts?: boolean
}

function mergeFlags(
  primary: readonly RiskFlag[],
  extra?: readonly RiskFlag[] | null,
): RiskFlag[] {
  const seen = new Set<string>()
  const merged: RiskFlag[] = []
  for (const flag of [...primary, ...(extra ?? [])]) {
    const key = `${flag.code}:${flag.severity}:${flag.sample ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(flag)
  }
  return merged
}

function checkStaticSecurity(
  blocked: boolean,
  highFlags: readonly RiskFlag[],
  warnFlags: readonly RiskFlag[],
): MarketplacePrecheckCheck {
  const passed = !blocked && highFlags.length === 0
  if (!passed) {
    const codes = highFlags.map((f) => f.code).join(', ') || 'blocked'
    return {
      id: 'static_security_scan',
      passed: false,
      severity: 'high',
      summary: `发现 ${highFlags.length || 1} 项高危安全风险(${codes})`,
    }
  }
  const hasWarn = warnFlags.length > 0
  return {
    id: 'static_security_scan',
    passed: true,
    severity: hasWarn ? 'medium' : 'low',
    summary: hasWarn
      ? `静态扫描通过，含 ${warnFlags.length} 项人工关注提示`
      : '静态安全扫描通过，未发现敏感凭据或高危指令',
  }
}

function checkHumanListingSafety(
  name: string,
  humanMeta: Partial<HumanMeta>,
): MarketplacePrecheckCheck {
  const fullMeta: HumanMeta = {
    category: (humanMeta.category ?? 'efficiency') as HumanMeta['category'],
    useCases: humanMeta.useCases ? [...humanMeta.useCases] : [],
    outcomeExamples: humanMeta.outcomeExamples ? [...humanMeta.outcomeExamples] : [],
    humanMd: humanMeta.humanMd ?? null,
  }
  const metaScan = scanSkillArtifact({
    name,
    description: '',
    tags: [],
    body: humanMetaScanBody(fullMeta),
  })
  return {
    id: 'human_listing_safety',
    passed: !metaScan.blocked,
    severity: metaScan.blocked ? 'high' : metaScan.flags.length > 0 ? 'medium' : 'low',
    summary: metaScan.blocked
      ? '商品展示文案包含高危内容或疑似凭据'
      : '商品展示文案安全检查通过',
  }
}

function checkExecutableSurface(
  kind: 'skill' | 'agent' | 'connector',
  hasBundleScripts: boolean | undefined,
  warnFlags: readonly RiskFlag[],
): MarketplacePrecheckCheck {
  const hasFlagExec = warnFlags.some(
    (f) =>
      f.category === 'script' ||
      f.code.includes('script') ||
      f.code.includes('exec') ||
      f.code.includes('shell'),
  )
  const hasExecSurface = kind === 'connector' || Boolean(hasBundleScripts) || hasFlagExec
  return {
    id: 'executable_surface',
    passed: true,
    severity: hasExecSurface ? 'medium' : 'low',
    summary:
      kind === 'connector'
        ? '外部连接器需核验声明式域名与鉴权边界'
        : hasExecSurface
          ? '包含脚本或命令调用面，进入人工安全复核队列'
          : '纯提示词/声明式产物，无额外脚本执行面',
  }
}

/**
 * Run deterministic static safety precheck across artifact content, human
 * listing metadata, and executable surface. Pure & synchronous.
 */
export function runMarketplaceAutoPrecheck(
  input: MarketplaceAutoPrecheckInput,
): MarketplaceAutoPrecheckResult {
  const kind = input.kind ?? 'skill'
  const bodyScan = scanSkillArtifact({
    name: input.name,
    description: input.description,
    tags: [...(input.tags ?? [])],
    body: input.bodyText ?? '',
  })
  const allFlags = mergeFlags(bodyScan.flags, input.riskFlags)
  const highFlags = allFlags.filter((f) => f.severity === 'high')
  const warnFlags = allFlags.filter((f) => f.severity !== 'high')
  const metaComplete = input.name.trim().length >= 2 && input.description.trim().length >= 4

  const checks: MarketplacePrecheckCheck[] = [
    checkStaticSecurity(bodyScan.blocked, highFlags, warnFlags),
    {
      id: 'metadata_completeness',
      passed: metaComplete,
      severity: metaComplete ? 'low' : 'medium',
      summary: metaComplete ? '名称与功能摘要完整' : '名称或功能描述过短，需补充清晰用途说明',
    },
  ]
  if (input.humanMeta) checks.push(checkHumanListingSafety(input.name, input.humanMeta))
  checks.push(checkExecutableSurface(kind, input.hasBundleScripts, warnFlags))

  const passed = checks.every((c) => c.passed)
  const riskLevel: MarketplacePrecheckRiskLevel =
    !passed || checks.some((c) => c.severity === 'high')
      ? 'high'
      : checks.some((c) => c.severity === 'medium')
        ? 'medium'
        : 'low'

  return { passed, riskLevel, checks, estimatedSlaHours: MARKETPLACE_ESTIMATED_SLA_HOURS }
}

export interface MarketplacePendingSlaStatus {
  readonly slaOverdue: boolean
  readonly pendingHours: number
  readonly estimatedSlaHours: 24
}

export function evaluateMarketplacePendingSla(
  row: {
    versionId: string
    slug: string
    status?: string
    createdAt: string | Date
  },
  opts?: {
    nowMs?: number
    logger?: Pick<Logger, 'warn'>
  },
): MarketplacePendingSlaStatus {
  const nowMs = opts?.nowMs ?? Date.now()
  const createdMs =
    row.createdAt instanceof Date
      ? row.createdAt.getTime()
      : Date.parse(String(row.createdAt))
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0
  const pendingHours = Math.round((ageMs / 3_600_000) * 10) / 10
  const isPending = (row.status ?? 'pending') === 'pending'
  const slaOverdue = isPending && ageMs > MARKETPLACE_PENDING_SLA_MS

  if (slaOverdue) {
    const customLogger = opts?.logger
    const prevWarnAt = slaOverdueWarnedAt.get(row.versionId)
    if (customLogger || prevWarnAt === undefined || nowMs - prevWarnAt >= SLA_ALERT_DEDUP_MS) {
      if (!customLogger) {
        slaOverdueWarnedAt.set(row.versionId, nowMs)
        while (slaOverdueWarnedAt.size > MAX_SLA_ALERT_CACHE) {
          const oldest = slaOverdueWarnedAt.keys().next().value
          if (oldest === undefined) break
          slaOverdueWarnedAt.delete(oldest)
        }
      }
      ;(customLogger ?? precheckLogger).warn('marketplace.pending_sla_overdue', {
        versionId: row.versionId,
        slug: row.slug,
        pendingHours,
        estimatedSlaHours: MARKETPLACE_ESTIMATED_SLA_HOURS,
      })
    }
  }

  return {
    slaOverdue,
    pendingHours,
    estimatedSlaHours: MARKETPLACE_ESTIMATED_SLA_HOURS,
  }
}

export function resetMarketplaceSlaAlertCacheForTests(): void {
  slaOverdueWarnedAt.clear()
}
