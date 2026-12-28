/** 市场域：编译、静态审核、待审版本落库；不执行连接器、不授予上架资格。 */
import { skillContentHash } from '@openclaude/storage'
import type { Pool } from 'pg'
import { canonicalBytes } from '../plugins/contracts/artifactDigest.js'
import { compileSpec } from '../plugins/contracts/connectorCompiler.js'
import type { OfficialMarketConnector } from '../plugins/contracts/official/index.js'
import { MarketplaceError, publishOfficialMarketConnectorVersion } from './marketplaceDb.js'
import { humanMetaScanBody, parseHumanMeta } from './marketplaceMeta.js'
import { scanSkillArtifact } from './skillScanner.js'

export function prepareOfficialSeed(official: OfficialMarketConnector) {
  // ① 编译 + 权限摘要
  const compiled = compileSpec(official.spec, official.decision)
  const contract = compiled.execContract
  const permissionSummary = {
    authMode: contract.authMode,
    apiOrigins: [...contract.credentialAudiencePolicy.apiOrigins],
    actions: contract.actions.map((a) => ({
      id: a.id,
      method: a.request.method,
      effect: a.effect,
      builtins: [a.requestTransform, a.resultTransform].filter((x): x is string => !!x),
    })),
  }

  // ② 静态扫描(工件 + 商品页文案)
  const humanMeta = parseHumanMeta({
    category: official.listing.category,
    useCases: [...official.listing.useCases],
    outcomeExamples: [...official.listing.outcomeExamples],
    humanMd: official.listing.humanMd,
  })
  const rawArtifact = canonicalBytes(official.spec).toString('utf8')
  const tags = [...official.listing.tags]
  const scan = scanSkillArtifact({
    name: official.listing.name,
    description: official.listing.description,
    tags,
    body: rawArtifact,
  })
  const metaScan = scanSkillArtifact({
    name: official.listing.name,
    description: '',
    tags: [],
    body: humanMetaScanBody(humanMeta),
  })
  const scanSummary = {
    blocked: scan.blocked || metaScan.blocked,
    flags: scan.flags.length + metaScan.flags.length,
    policyVersion: scan.policyVersion,
  }
  const base = {
    slug: official.slug,
    version: official.version,
    artifactHash: compiled.specHash,
    execContractHash: compiled.execContractHash,
    permissionSummary,
    scan: scanSummary,
  }
  if (scanSummary.blocked) throw new Error(`static scan blocked ${official.slug}`)

  return { official, compiled, contract, base, humanMeta, tags, rawArtifact, scan, metaScan }
}

export async function stageOfficialSeed(
  pool: Pool,
  author: number,
  prepared: ReturnType<typeof prepareOfficialSeed>,
): Promise<{ versionId: string; alreadyLive: boolean }> {
  const { official, compiled, humanMeta, tags, rawArtifact, scan, metaScan } = prepared
  let versionId: string
  try {
    versionId = (
      await publishOfficialMarketConnectorVersion({
        slug: official.slug,
        version: official.version,
        ownerUserId: author,
        name: official.listing.name,
        description: official.listing.description,
        tags,
        rawSkillMd: null,
        rawArtifact,
        artifactHash: compiled.specHash,
        embeddingHash: skillContentHash({
          name: official.listing.name,
          description: official.listing.description,
          tags,
          use_cases: humanMeta.useCases,
        }),
        riskFlags: [...scan.flags, ...metaScan.flags],
        policyVersion: scan.policyVersion,
        submittedBy: author,
        kind: 'connector',
        pluginType: 'declarative-http',
        category: humanMeta.category,
        useCases: humanMeta.useCases,
        outcomeExamples: humanMeta.outcomeExamples,
        humanMd: humanMeta.humanMd,
        queueAiReview: false,
      })
    ).versionId
  } catch (e) {
    if (!(e instanceof MarketplaceError && e.code === 'DUPLICATE_VERSION')) throw e
    const r = await pool.query<{ id: string; artifact_hash: string; submitted_by: string }>(
      `SELECT id::text, artifact_hash, submitted_by::text
         FROM marketplace_skill_versions WHERE slug = $1 AND version = $2`,
      [official.slug, official.version],
    )
    const row = r.rows[0]
    if (!row || row.artifact_hash !== compiled.specHash || Number(row.submitted_by) !== author)
      throw new Error(`official connector seed collision: ${official.slug}@${official.version}`)
    versionId = row.id
  }

  const before = await pool.query<{ status: string; current: string | null; state: string }>(
    `SELECT v.status, l.current_approved_version_id::text AS current, l.state
       FROM marketplace_skill_versions v JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.id = $1`,
    [versionId],
  )
  const b = before.rows[0]
  const alreadyLive = b?.status === 'approved' && b.current === versionId && b.state === 'active'

  return { versionId, alreadyLive }
}
