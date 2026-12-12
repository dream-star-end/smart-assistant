import type { Pool } from 'pg'

export type SitePgTierKey = 'free' | 'lite' | 'pro' | 'max' | 'ultra'

export interface SitePgTierSpec {
  planCode: 'lite' | 'pro' | 'max' | 'ultra'
  label: string
  maxBytes: number
  quotaLabel: string
}

export interface SitePgQuotaEntitlement {
  /** Only visible to the owner; all of their sites, across every pool node. */
  sharedUsage?: { usedBytes: number; remainingBytes: number; siteCount: number }
  eligible: boolean
  planCode: string
  tierKey: SitePgTierKey
  planName: string
  maxBytes: number
  quotaLabel: string
  isAdmin: boolean
  tiers: SitePgTierSpec[]
}

export const SITE_PG_QUOTA_BYTES = {
  lite: 500 * 1024 * 1024, // 524_288_000 (500 MiB)
  pro: 1024 * 1024 * 1024, // 1_073_741_824 (1 GiB)
  max: 2 * 1024 * 1024 * 1024, // 2_147_483_648 (2 GiB)
  ultra: 5 * 1024 * 1024 * 1024, // 5_368_709_120 (5 GiB)
} as const

export const SITE_PG_TIER_SPECS: readonly SitePgTierSpec[] = [
  { planCode: 'lite', label: 'Lite', maxBytes: SITE_PG_QUOTA_BYTES.lite, quotaLabel: '500 MiB' },
  { planCode: 'pro', label: 'Pro', maxBytes: SITE_PG_QUOTA_BYTES.pro, quotaLabel: '1 GiB' },
  { planCode: 'max', label: 'Max', maxBytes: SITE_PG_QUOTA_BYTES.max, quotaLabel: '2 GiB' },
  { planCode: 'ultra', label: 'Ultra', maxBytes: SITE_PG_QUOTA_BYTES.ultra, quotaLabel: '5 GiB' },
] as const

interface ResolvedPlanCandidate {
  planCode: string
  tierKey: Exclude<SitePgTierKey, 'free'>
  planName: string
  maxBytes: number
  quotaLabel: string
}

const PLAN_CANDIDATE_MAP: Readonly<Record<string, ResolvedPlanCandidate>> = {
  lite: {
    planCode: 'lite',
    tierKey: 'lite',
    planName: 'Lite',
    maxBytes: SITE_PG_QUOTA_BYTES.lite,
    quotaLabel: '500 MiB',
  },
  pro: {
    planCode: 'pro',
    tierKey: 'pro',
    planName: 'Pro',
    maxBytes: SITE_PG_QUOTA_BYTES.pro,
    quotaLabel: '1 GiB',
  },
  'org-pro': {
    planCode: 'org-pro',
    tierKey: 'pro',
    planName: '企业 Pro',
    maxBytes: SITE_PG_QUOTA_BYTES.pro,
    quotaLabel: '1 GiB',
  },
  max: {
    planCode: 'max',
    tierKey: 'max',
    planName: 'Max',
    maxBytes: SITE_PG_QUOTA_BYTES.max,
    quotaLabel: '2 GiB',
  },
  'org-max': {
    planCode: 'org-max',
    tierKey: 'max',
    planName: '企业 Max',
    maxBytes: SITE_PG_QUOTA_BYTES.max,
    quotaLabel: '2 GiB',
  },
  ultra: {
    planCode: 'ultra',
    tierKey: 'ultra',
    planName: 'Ultra',
    maxBytes: SITE_PG_QUOTA_BYTES.ultra,
    quotaLabel: '5 GiB',
  },
  'org-ultra': {
    planCode: 'org-ultra',
    tierKey: 'ultra',
    planName: '企业 Ultra',
    maxBytes: SITE_PG_QUOTA_BYTES.ultra,
    quotaLabel: '5 GiB',
  },
}

function cloneTierSpecs(): SitePgTierSpec[] {
  return SITE_PG_TIER_SPECS.map((t) => ({ ...t }))
}

function lookupPlanCandidate(rawCode: string | null | undefined): ResolvedPlanCandidate | null {
  if (typeof rawCode !== 'string') return null
  const normalized = rawCode.trim().toLowerCase()
  if (!normalized) return null
  return PLAN_CANDIDATE_MAP[normalized] ?? null
}

export function resolveSitePgEntitlementFromPlans(input: {
  role?: string | null
  userPlanCode?: string | null
  orgPlanCode?: string | null
}): SitePgQuotaEntitlement {
  const tiers = cloneTierSpecs()
  const isAdmin = typeof input.role === 'string' && input.role.trim().toLowerCase() === 'admin'
  if (isAdmin) {
    return {
      eligible: true,
      planCode: 'admin',
      tierKey: 'ultra',
      planName: '管理员 (Ultra)',
      maxBytes: SITE_PG_QUOTA_BYTES.ultra,
      quotaLabel: '5 GiB',
      isAdmin: true,
      tiers,
    }
  }

  const userCandidate = lookupPlanCandidate(input.userPlanCode)
  const orgCandidate = lookupPlanCandidate(input.orgPlanCode)

  let winner: ResolvedPlanCandidate | null = null
  if (userCandidate && orgCandidate) {
    winner = orgCandidate.maxBytes > userCandidate.maxBytes ? orgCandidate : userCandidate
  } else {
    winner = userCandidate ?? orgCandidate
  }

  if (!winner) {
    return {
      eligible: false,
      planCode: 'free',
      tierKey: 'free',
      planName: '免费版',
      maxBytes: 0,
      quotaLabel: '未包含',
      isAdmin: false,
      tiers,
    }
  }

  return {
    eligible: true,
    planCode: winner.planCode,
    tierKey: winner.tierKey,
    planName: winner.planName,
    maxBytes: winner.maxBytes,
    quotaLabel: winner.quotaLabel,
    isAdmin: false,
    tiers,
  }
}

export function createPgSitePgQuotaResolver(
  pool: Pool,
): (userId: number, runner?: Pick<Pool, 'query'>) => Promise<SitePgQuotaEntitlement> {
  return async (
    userId: number,
    runner: Pick<Pool, 'query'> = pool,
  ): Promise<SitePgQuotaEntitlement> => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return resolveSitePgEntitlementFromPlans({})
    }
    try {
      const { rows } = await runner.query<{
        role: string | null
        user_plan_code: string | null
        org_plan_code: string | null
      }>(
        `SELECT
           (
             SELECT u.role
               FROM users u
              WHERE u.id = $1::bigint
              LIMIT 1
           ) AS role,
           (
             SELECT us.plan_code
               FROM user_subscriptions us
               LEFT JOIN subscription_plans sp
                 ON sp.code = us.plan_code AND sp.scope = 'user'
              WHERE us.user_id = $1::bigint
                AND us.status = 'active'
                AND us.period_end > NOW()
              ORDER BY COALESCE(sp.tier, 0) DESC, us.period_end DESC
              LIMIT 1
           ) AS user_plan_code,
           (
             SELECT os.plan_code
               FROM org_memberships om
               JOIN org_subscriptions os
                 ON os.org_id = om.org_id
                AND os.status = 'active'
                AND os.period_end > NOW()
               JOIN subscription_plans sp
                 ON sp.code = os.plan_code AND sp.scope = 'org'
              WHERE om.user_id = $1::bigint
                AND om.status = 'active'
              ORDER BY sp.tier DESC, os.plan_code
              LIMIT 1
           ) AS org_plan_code`,
        [userId],
      )
      const row = rows[0]
      if (!row) return resolveSitePgEntitlementFromPlans({})
      return resolveSitePgEntitlementFromPlans({
        role: row.role,
        userPlanCode: row.user_plan_code,
        orgPlanCode: row.org_plan_code,
      })
    } catch (err) {
      const pgCode =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : ''
      if (pgCode === '42P01' || pgCode === '42703') {
        return resolveSitePgEntitlementFromPlans({})
      }
      throw err
    }
  }
}
