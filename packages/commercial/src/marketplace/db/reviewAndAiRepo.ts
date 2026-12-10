import type { MarketplacePluginType } from '@openclaude/protocol'
import { query, tx } from '../../db/queries.js'
import type { RiskFlag } from '../skillScanner.js'
import {
  loadCapabilityApprovalGraph,
  lockCapabilityApprovalGraph,
  validateLockedCapabilityRequirements,
} from './capabilityValidation.js'
import { type ArtifactKind, MarketplaceError, marketplacePluginType } from './typesAndErrors.js'

export interface PendingVersionRow {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
  description: string
  tags: string[]
  rawArtifact: string
  artifactHash: string
  rawSkillMd: string | null
  manifest: unknown
  riskFlags: RiskFlag[]
  submittedBy: string
  ownerUserId: string
  createdAt: string
  rawBundle: Record<string, string> | null
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  category: string | null
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string | null
  aiNote: string | null
}

export async function listPendingVersions(limit = 100): Promise<PendingVersionRow[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    description: string
    tags: RiskFlag[] | unknown
    raw_artifact: string
    artifact_hash: string
    raw_skill_md: string | null
    manifest: unknown
    risk_flags: RiskFlag[] | unknown
    submitted_by: string
    owner_user_id: string
    created_at: string
    raw_bundle: unknown
    benchmark: unknown
    category: string | null
    use_cases: unknown
    outcome_examples: unknown
    human_md: string | null
    ai_note: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.description, v.tags,
            v.raw_artifact, v.artifact_hash, v.raw_skill_md, v.manifest, v.raw_bundle, v.benchmark,
            v.risk_flags, v.submitted_by::text, l.owner_user_id::text, v.created_at::text,
            v.category, v.use_cases, v.outcome_examples, v.human_md, v.ai_note
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.status = 'pending'
      ORDER BY v.created_at ASC
      LIMIT $1`,
    [Math.min(limit, 500)],
  )
  return r.rows.map((x) => ({
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    description: x.description,
    tags: (x.tags as string[]) ?? [],
    rawArtifact: x.raw_artifact,
    artifactHash: x.artifact_hash,
    rawSkillMd: x.raw_skill_md,
    manifest: x.manifest ?? null,
    riskFlags: (x.risk_flags as RiskFlag[]) ?? [],
    submittedBy: x.submitted_by,
    ownerUserId: x.owner_user_id,
    createdAt: x.created_at,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: (x.use_cases as string[]) ?? [],
    outcomeExamples: (x.outcome_examples as string[]) ?? [],
    humanMd: x.human_md ?? null,
    aiNote: x.ai_note ?? null,
  }))
}

export async function reviewVersion(args: {
  versionId: string
  reviewerUserId: number | null
  approve: boolean
  note?: string
  allowSelfReview?: boolean
  source?: 'human' | 'ai'
  aiNote?: string | null
}): Promise<void> {
  const source = args.source ?? 'human'
  const discovered = await loadCapabilityApprovalGraph(args.versionId)
  if (!discovered) throw new MarketplaceError('VERSION_NOT_FOUND', 'version 不存在')
  await tx(async (c) => {
    const graph = await lockCapabilityApprovalGraph(c, args.versionId, discovered)
    const row = graph.rootVersion
    const lockedListing = graph.rootListing
    if (lockedListing.kind === 'connector')
      throw new MarketplaceError('KIND_MISMATCH', 'connector 必须使用专用审核流程')
    if (row.status !== 'pending') throw new MarketplaceError('NOT_PENDING', '该版本已被审核')
    if (
      args.reviewerUserId != null &&
      !args.allowSelfReview &&
      BigInt(row.submittedBy) === BigInt(args.reviewerUserId)
    )
      throw new MarketplaceError('REVIEWER_IS_AUTHOR', '审核人不能是发布者本人')

    if (args.approve && lockedListing.kind === 'agent')
      await validateLockedCapabilityRequirements(c, graph)

    const isAi = source === 'ai'
    await query(
      `UPDATE marketplace_skill_versions
          SET status = $2, reviewed_by = $3, reviewed_at = NOW(), review_note = $4,
              review_source = $5,
              ai_review_state = CASE WHEN $6::boolean THEN 'done' ELSE ai_review_state END,
              ai_note = CASE WHEN $6::boolean THEN $7 ELSE ai_note END,
              ai_reviewed_at = CASE WHEN $6::boolean THEN NOW() ELSE ai_reviewed_at END
        WHERE id = $1`,
      [
        args.versionId,
        args.approve ? 'approved' : 'rejected',
        args.reviewerUserId,
        args.note ?? null,
        source,
        isAi,
        isAi ? (args.aiNote ?? null) : null,
      ],
      c,
    )
    if (args.approve) {
      const listing = await query(
        `UPDATE marketplace_skill_listings
            SET current_approved_version_id = $2,
                state = CASE WHEN state = 'unlisted' THEN 'active' ELSE state END,
                revoked_reason = CASE WHEN state = 'unlisted' THEN NULL ELSE revoked_reason END,
                updated_at = NOW()
          WHERE slug = $1 AND state <> 'revoked'`,
        [row.slug, args.versionId],
        c,
      )
      if ((listing.rowCount ?? 0) === 0)
        throw new MarketplaceError('LISTING_REVOKED', `slug "${row.slug}" 已被平台下架`)
    }
  })
}

export interface ReviewVersionBatchResult {
  versionId: string
  ok: boolean
  code?: MarketplaceError['code']
  message?: string
}

/** Batch review helper. Keeps single-version semantics by reusing reviewVersion. */
export async function reviewVersions(args: {
  versionIds: string[]
  reviewerUserId: number
  approve: boolean
  note?: string
  allowSelfReview?: boolean
}): Promise<ReviewVersionBatchResult[]> {
  const results: ReviewVersionBatchResult[] = []
  for (const versionId of args.versionIds) {
    try {
      await reviewVersion({
        versionId,
        reviewerUserId: args.reviewerUserId,
        approve: args.approve,
        note: args.note,
        allowSelfReview: args.allowSelfReview,
      })
      results.push({ versionId, ok: true })
    } catch (e) {
      if (!(e instanceof MarketplaceError)) throw e
      results.push({ versionId, ok: false, code: e.code, message: e.message })
    }
  }
  return results
}

export async function approvePlatformVersion(
  slug: string,
  version: string,
  expectedArtifactHash: string,
  expectedKind: 'agent' | 'skill' = 'agent',
): Promise<void> {
  const target = await query<{ id: string }>(
    'SELECT id::text FROM marketplace_skill_versions WHERE slug = $1 AND version = $2',
    [slug, version],
  )
  const versionId = target.rows[0]?.id
  if (!versionId)
    throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
  const discovered = await loadCapabilityApprovalGraph(versionId)
  if (!discovered)
    throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
  await tx(async (c) => {
    const graph = await lockCapabilityApprovalGraph(c, versionId, discovered)
    const row = graph.rootVersion
    if (graph.rootListing.kind !== expectedKind)
      throw new MarketplaceError(
        'KIND_MISMATCH',
        `platform seed 期望 ${expectedKind} 类,实际 ${graph.rootListing.kind}(${slug}@${version})`,
      )
    if (graph.rootListing.state === 'revoked')
      throw new MarketplaceError('LISTING_REVOKED', `slug "${slug}" 已被平台下架`)
    if (row.slug !== slug || row.version !== version)
      throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
    if (row.artifactHash !== expectedArtifactHash)
      throw new MarketplaceError(
        'ARTIFACT_MISMATCH',
        `platform seed artifact 不匹配,拒绝批准外来内容(${slug}@${version})`,
      )
    await validateLockedCapabilityRequirements(c, graph)
    await query(
      `UPDATE marketplace_skill_versions
          SET status = 'approved', reviewed_by = submitted_by, reviewed_at = NOW(),
              review_note = 'platform-official seed', review_source = 'platform'
        WHERE id = $1`,
      [row.id],
      c,
    )
    await query(
      `UPDATE marketplace_skill_listings
          SET current_approved_version_id = $2,
              state = CASE WHEN state = 'unlisted' THEN 'active' ELSE state END,
              updated_at = NOW()
        WHERE slug = $1 AND state <> 'revoked'`,
      [slug, row.id],
      c,
    )
  })
}

export interface AiReviewCandidate extends PendingVersionRow {
  aiAttempts: number
}

function mapAiCandidateRow(x: {
  id: string
  slug: string
  kind: string
  plugin_type: string | null
  version: string
  name: string
  description: string
  tags: unknown
  raw_artifact: string
  artifact_hash: string
  raw_skill_md: string | null
  manifest: unknown
  risk_flags: unknown
  submitted_by: string
  owner_user_id: string
  created_at: string
  raw_bundle: unknown
  benchmark: unknown
  category: string | null
  use_cases: unknown
  outcome_examples: unknown
  human_md: string | null
  ai_note: string | null
  ai_attempts: number | string
}): AiReviewCandidate {
  return {
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    description: x.description,
    tags: (x.tags as string[]) ?? [],
    rawArtifact: x.raw_artifact,
    artifactHash: x.artifact_hash,
    rawSkillMd: x.raw_skill_md,
    manifest: x.manifest ?? null,
    riskFlags: (x.risk_flags as RiskFlag[]) ?? [],
    submittedBy: x.submitted_by,
    ownerUserId: x.owner_user_id,
    createdAt: x.created_at,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: (x.use_cases as string[]) ?? [],
    outcomeExamples: (x.outcome_examples as string[]) ?? [],
    humanMd: x.human_md ?? null,
    aiNote: x.ai_note ?? null,
    aiAttempts:
      typeof x.ai_attempts === 'string' ? Number.parseInt(x.ai_attempts, 10) : x.ai_attempts,
  }
}

export async function claimNextAiReview(): Promise<AiReviewCandidate | null> {
  return tx(async (c) => {
    const sel = await query<{ id: string }>(
      `SELECT id::text AS id
         FROM marketplace_skill_versions
        WHERE status = 'pending' AND ai_review_state = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [],
      c,
    )
    const id = sel.rows[0]?.id
    if (!id) return null
    await query(
      `UPDATE marketplace_skill_versions
          SET ai_review_state = 'running', ai_locked_at = NOW(), ai_attempts = ai_attempts + 1
        WHERE id = $1`,
      [id],
      c,
    )
    const full = await query<Parameters<typeof mapAiCandidateRow>[0]>(
      `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.description, v.tags,
              v.raw_artifact, v.artifact_hash, v.raw_skill_md, v.manifest, v.raw_bundle, v.benchmark,
              v.risk_flags, v.submitted_by::text, l.owner_user_id::text, v.created_at::text,
              v.category, v.use_cases, v.outcome_examples, v.human_md, v.ai_note, v.ai_attempts
         FROM marketplace_skill_versions v
         JOIN marketplace_skill_listings l ON l.slug = v.slug
        WHERE v.id = $1`,
      [id],
      c,
    )
    const row = full.rows[0]
    return row ? mapAiCandidateRow(row) : null
  })
}

export async function recoverStaleAiReviews(
  staleMs: number,
  maxAttempts: number,
): Promise<{ requeued: number; skipped: number }> {
  const r = await query<{ ai_review_state: string }>(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = CASE WHEN ai_attempts >= $2 THEN 'skipped' ELSE 'queued' END,
            ai_note = CASE WHEN ai_attempts >= $2
                           THEN 'AI 审核多次未完成(疑似中断),已转人工复核' ELSE ai_note END,
            ai_reviewed_at = CASE WHEN ai_attempts >= $2 THEN NOW() ELSE ai_reviewed_at END,
            ai_locked_at = NULL
      WHERE status = 'pending'
        AND ai_review_state = 'running'
        AND ai_locked_at < NOW() - ($1 * INTERVAL '1 millisecond')
    RETURNING ai_review_state`,
    [staleMs, maxAttempts],
  )
  let requeued = 0
  let skipped = 0
  for (const row of r.rows) {
    if (row.ai_review_state === 'skipped') skipped++
    else requeued++
  }
  return { requeued, skipped }
}

export async function finishAiReviewEscalate(versionId: string, note: string): Promise<void> {
  await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'done', ai_note = $2, ai_reviewed_at = NOW(), ai_locked_at = NULL
      WHERE id = $1 AND ai_review_state = 'running'`,
    [versionId, note],
  )
}

export async function markAiReviewSkipped(versionId: string, note: string): Promise<void> {
  await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'skipped', ai_note = $2, ai_reviewed_at = NOW(), ai_locked_at = NULL
      WHERE id = $1 AND ai_review_state = 'running'`,
    [versionId, note],
  )
}

export async function skipQueuedAiReviews(note: string): Promise<number> {
  const r = await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'skipped', ai_note = $1, ai_reviewed_at = NOW()
      WHERE status = 'pending' AND ai_review_state = 'queued'`,
    [note],
  )
  return r.rowCount ?? 0
}

export interface AiReviewRecord {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
  status: string
  aiNote: string | null
  reviewedAt: string | null
}

export async function listRecentAiReviews(limit = 50): Promise<AiReviewRecord[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    status: string
    ai_note: string | null
    reviewed_at: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.status, v.ai_note,
            v.reviewed_at::text
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.review_source = 'ai'
      ORDER BY v.reviewed_at DESC NULLS LAST
      LIMIT $1`,
    [Math.min(Math.max(1, limit), 200)],
  )
  return r.rows.map((x) => ({
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    status: x.status,
    aiNote: x.ai_note ?? null,
    reviewedAt: x.reviewed_at ?? null,
  }))
}
