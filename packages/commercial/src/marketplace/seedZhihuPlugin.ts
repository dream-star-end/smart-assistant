import { assertPluginAvailable, configurePluginCatalog } from '../plugins/catalogPolicy.js'
/** Idempotent version-controlled publication of the official Zhihu Plugin. */

import { skillContentHash } from '@openclaude/storage'

import { canonicalBytes } from '../plugins/contracts/artifactDigest.js'
import { getPool } from '../db/index.js'
import { query } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import type { PluginLeaseRedis } from '../plugins/accountLease.js'
import {
  OFFICIAL_MANAGED_BROWSER_TRANSITION_GATE_REASON,
  type OfficialManagedBrowserTransitionScope,
  openOfficialManagedBrowserPluginListingGate,
  transitionOfficialManagedBrowserPluginVersion,
} from '../plugins/officialManagedBrowserTransition.js'
import {
  approveOfficialRuntimePluginVersion,
  loadVerifiedRuntimePluginContract,
} from '../plugins/review.js'
import {
  COMPILED_ZHIHU_PLUGIN,
  ZHIHU_PLUGIN_ARTIFACT,
  ZHIHU_PLUGIN_CONTRACT,
  ZHIHU_PLUGIN_SLUG,
  ZHIHU_PLUGIN_VERSION,
} from '../plugins/zhihuContract.js'
import { MarketplaceError, publishOfficialZhihuVersion } from './marketplaceDb.js'
import { scanSkillArtifact } from './skillScanner.js'

const OFFICIAL_NAME = '知乎'
const OFFICIAL_DESCRIPTION =
  '通过隔离受管浏览器和知乎网页界面，读取当前账号、用户资料、问题、回答、评论、搜索、关注流、通知、我的回答/文章和热榜；开启写入后默认逐次确认，也可另行授权免确认执行回答、评论、投票和关注。无需购买知乎开放平台套餐，不读取或重放网页接口响应。扫码状态加密保存；遇到验证码或风控立即停止。'
const OFFICIAL_TAGS = ['知乎', '问答', '社交媒体', '内容检索', '内容发布', '网页自动化']
const OFFICIAL_USE_CASES = [
  '读取当前账号和指定用户的公开资料',
  '查看问题、回答全文、评论和热榜',
  '搜索问题或用户，查看关注流与消息通知',
  '查看我的回答和文章',
  '默认逐次确认；账号单独授权后可回答问题或发表评论',
  '默认逐次确认；账号单独授权后可设置赞同/反对或关注状态',
]

interface LocatedVersion {
  id: string
  owner_user_id: string
  submitted_by: string
  status: string
  ai_review_state: string | null
  review_source: string | null
  kind: string
  plugin_type: string | null
  listing_state: string
  revoked_reason: string | null
  current_approved_version_id: string | null
}

export interface SeedZhihuPluginResult {
  ownerUserId: number
  versionId: string
  published: boolean
  migratedPluginInstalls: number
  migratedPluginAccounts: number
}

export function assertZhihuUpgradeVerificationScope(
  scope: OfficialManagedBrowserTransitionScope,
  verificationUserId: number,
  sourceArtifactHash: string,
  sourceExecContractHash: string,
): void {
  const currentVersionId = scope.currentVersionId
  const account = scope.accounts.find((row) => row.userId === verificationUserId)
  if (
    !currentVersionId ||
    scope.installs.length === 0 ||
    scope.accounts.length === 0 ||
    !scope.installs.some((row) => row.userId === verificationUserId) ||
    scope.installs.some(
      (row) => row.versionId !== currentVersionId || row.artifactHash !== sourceArtifactHash,
    ) ||
    !account ||
    scope.accounts.some(
      (row) =>
        row.versionId !== currentVersionId ||
        row.status !== 'active' ||
        row.specHash !== sourceArtifactHash ||
        row.execContractHash !== sourceExecContractHash,
    )
  )
    throw new Error(
      'Zhihu upgrade scope must contain exact current installs/accounts and the verified active account',
    )
}

export type ZhihuDeployDecision = 'noop' | 'promote' | 'unverified'

/** Exact-image smoke may only execute these; write ids are excluded by construction. */
export function zhihuExactImageReadActionIds(): string[] {
  const reads = ZHIHU_PLUGIN_CONTRACT.actions
    .filter((action) => action.effect === 'read')
    .map((action) => action.id)
  const writes = new Set(
    ZHIHU_PLUGIN_CONTRACT.actions
      .filter((action) => action.effect === 'write')
      .map((action) => action.id),
  )
  if (reads.some((id) => writes.has(id))) throw new Error('Zhihu read/write action id collision')
  if (reads.length === 0) throw new Error('Zhihu contract has no read actions')
  return reads
}

/** Identity proofs; never eligible for --allow-challenged. */
export const ZHIHU_SEED_IDENTITY_READ_ACTION_IDS = ['get_self', 'get_user'] as const

export const ZHIHU_SEED_CLI_USAGE =
  'usage: seed-zhihu-plugin.ts --verify-and-seed-user=ID|--verify-and-upgrade-user=ID [--allow-challenged=actionId,...]|--smoke-only|--advisory-status|--seed-only|--close-listing-gate|--transition-to-release=PATH|--open-listing-gate-to-release=PATH|--open-listing-gate-current|--assert-current-release-compatible=PATH|--classify-current-for-release=PATH'

const LIVE_VERIFY_MODE_RE = /^--verify-and-(seed|upgrade)-user=(\d{1,16})$/
const ALLOW_CHALLENGED_PREFIX = '--allow-challenged='

/** Parse seed-zhihu-plugin.ts argv (process.argv.slice(2)). */
export function parseZhihuSeedCliArgs(
  cliArgs: readonly string[],
  readActionIds: readonly string[] = zhihuExactImageReadActionIds(),
): { mode: string; allowChallenged: Set<string> } {
  const mode = cliArgs[0] ?? ''
  const liveMatch = LIVE_VERIFY_MODE_RE.exec(mode)
  const extras = cliArgs.slice(1)
  const allowArgs = extras.filter((arg) => arg.startsWith(ALLOW_CHALLENGED_PREFIX))
  if (allowArgs.length > 1) throw new Error('--allow-challenged may be specified at most once')
  if (allowArgs.length === 1) {
    if (!liveMatch)
      throw new Error(
        '--allow-challenged is only valid with --verify-and-seed-user or --verify-and-upgrade-user',
      )
    if (extras.length !== 1) throw new Error(ZHIHU_SEED_CLI_USAGE)
    const raw = allowArgs[0]!.slice(ALLOW_CHALLENGED_PREFIX.length)
    const ids = raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
    if (ids.length === 0) throw new Error('--allow-challenged requires at least one action id')
    const allowedReads = new Set(readActionIds)
    const identity = new Set<string>(ZHIHU_SEED_IDENTITY_READ_ACTION_IDS)
    const allowChallenged = new Set<string>()
    for (const id of ids) {
      if (!allowedReads.has(id)) throw new Error(`--allow-challenged lists unknown read action: ${id}`)
      if (identity.has(id)) throw new Error(`--allow-challenged cannot include identity action ${id}`)
      allowChallenged.add(id)
    }
    return { mode, allowChallenged }
  }
  if (cliArgs.length !== 1) throw new Error(ZHIHU_SEED_CLI_USAGE)
  return { mode, allowChallenged: new Set() }
}

/** Incomplete-but-honest read: complete=false + degradedReason is evidence, not a pass. */
export function classifyZhihuExactImageResult(result: unknown): 'pass' | 'degraded' {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'pass'
  const rec = result as Record<string, unknown>
  if (rec.complete === false && typeof rec.degradedReason === 'string' && rec.degradedReason.length > 0)
    return 'degraded'
  return 'pass'
}

/** Unattended deploy classifier: pin-aligned active listing is a zero-write no-op. */
export function classifyZhihuDeployDecision(input: {
  listingState: string | null
  listingVersion: string | null
  listingArtifactHash: string | null
  listingExecHash: string | null
  compiledVersion: string
  compiledArtifactHash: string
  compiledExecHash: string
  approvedForDeploy: boolean
}): ZhihuDeployDecision {
  const pinMatches =
    input.listingVersion === input.compiledVersion &&
    input.listingArtifactHash === input.compiledArtifactHash &&
    input.listingExecHash === input.compiledExecHash
  if (input.listingState === 'active' && pinMatches) return 'noop'
  if (input.approvedForDeploy) return 'promote'
  return 'unverified'
}

async function locateVersion(): Promise<LocatedVersion | null> {
  const row = await query<LocatedVersion>(
    `SELECT v.id::text, l.owner_user_id::text, v.submitted_by::text,
            v.status, v.ai_review_state, v.review_source,
            l.kind, l.plugin_type, l.state AS listing_state, l.revoked_reason,
            l.current_approved_version_id::text
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.slug = $1 AND v.version = $2
      LIMIT 1`,
    [ZHIHU_PLUGIN_SLUG, ZHIHU_PLUGIN_VERSION],
  )
  return row.rows[0] ?? null
}

function ownerFromLocatedVersion(row: LocatedVersion): number {
  const ownerUserId = Number(row.owner_user_id)
  if (
    !Number.isSafeInteger(ownerUserId) ||
    ownerUserId <= 0 ||
    row.submitted_by !== row.owner_user_id ||
    row.kind !== 'connector' ||
    row.plugin_type !== 'managed-browser' ||
    row.listing_state === 'revoked' ||
    !(
      (row.status === 'approved' && row.review_source === 'platform') ||
      (row.status === 'pending' && row.ai_review_state === null)
    )
  )
    throw new Error('Zhihu Plugin slug/version lacks platform seed provenance')
  return ownerUserId
}

function configuredOwner(env: NodeJS.ProcessEnv): number | null {
  const raw = env.OPENCLAUDE_PLATFORM_OWNER_USER_ID
  if (raw === undefined || raw === '') return null
  if (!/^\d{1,16}$/.test(raw)) throw new Error('OPENCLAUDE_PLATFORM_OWNER_USER_ID is invalid')
  const ownerUserId = Number(raw)
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)
    throw new Error('OPENCLAUDE_PLATFORM_OWNER_USER_ID is invalid')
  return ownerUserId
}

async function initialOwner(): Promise<number> {
  const row = await query<{ id: string }>(
    "SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1",
  )
  const ownerUserId = Number(row.rows[0]?.id)
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)
    throw new Error('Zhihu Plugin seed requires an active admin owner')
  return ownerUserId
}

async function recordedListingOwner(env: NodeJS.ProcessEnv): Promise<number | null> {
  const row = await query<{
    owner_user_id: string
    kind: string
    plugin_type: string | null
    listing_state: string
    version_id: string | null
    version_status: string | null
    review_source: string | null
  }>(
    `SELECT l.owner_user_id::text, l.kind, l.plugin_type, l.state AS listing_state,
            v.id::text AS version_id, v.status AS version_status, v.review_source
       FROM marketplace_skill_listings l
       LEFT JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
      WHERE l.slug = $1`,
    [ZHIHU_PLUGIN_SLUG],
  )
  const listing = row.rows[0]
  if (!listing) return null
  const ownerUserId = Number(listing.owner_user_id)
  if (
    !Number.isSafeInteger(ownerUserId) ||
    ownerUserId <= 0 ||
    listing.kind !== 'connector' ||
    listing.plugin_type !== 'managed-browser' ||
    !['active', 'unlisted'].includes(listing.listing_state) ||
    !listing.version_id ||
    listing.version_status !== 'approved' ||
    listing.review_source !== 'platform'
  )
    throw new Error('Zhihu Plugin slug is not a trusted platform listing')
  const verified = await loadVerifiedRuntimePluginContract(Number(listing.version_id), getPool(), {
    env,
    allowUnlisted: true,
  }).catch(() => null)
  if (!verified || verified.pluginType !== 'managed-browser' || verified.slug !== ZHIHU_PLUGIN_SLUG)
    throw new Error('Zhihu Plugin recorded owner trust verification failed')
  return ownerUserId
}

export async function findApprovedZhihuPlugin(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ versionId: string; ownerUserId: number } | null> {
  const row = await locateVersion()
  if (
    !row ||
    row.status !== 'approved' ||
    row.review_source !== 'platform' ||
    row.listing_state !== 'active' ||
    row.current_approved_version_id !== row.id
  )
    return null
  const verified = await loadVerifiedRuntimePluginContract(Number(row.id), getPool(), {
    env,
  }).catch(() => null)
  if (
    !verified ||
    verified.pluginType !== 'managed-browser' ||
    verified.slug !== ZHIHU_PLUGIN_SLUG ||
    verified.artifactHash !== COMPILED_ZHIHU_PLUGIN.artifactHash ||
    verified.execContractHash !== COMPILED_ZHIHU_PLUGIN.execContractHash
  )
    return null
  return { versionId: row.id, ownerUserId: ownerFromLocatedVersion(row) }
}

export async function seedZhihuPlugin(input: {
  functionalVerified: true
  ownerUserId?: number
  env?: NodeJS.ProcessEnv
  leaseRedis?: PluginLeaseRedis | null
  /** Upgrade-only scope proven by exact-image read smoke; never inferred by the seed itself. */
  expectedScope?: OfficialManagedBrowserTransitionScope
  beforeListingOpen?: (target: { versionId: string }) => Promise<void>
}): Promise<SeedZhihuPluginResult> {
  configurePluginCatalog(assertFlavorIdentity({ env: input.env ?? process.env }))
  assertPluginAvailable(ZHIHU_PLUGIN_SLUG)
  if (input.functionalVerified !== true)
    throw new Error('Zhihu Plugin requires live functional verification')
  const env = input.env ?? process.env
  let located = await locateVersion()
  const recordedOwner = located ? ownerFromLocatedVersion(located) : await recordedListingOwner(env)
  const requestedOwner = input.ownerUserId ?? configuredOwner(env)
  if (recordedOwner !== null && requestedOwner !== null && recordedOwner !== requestedOwner)
    throw new Error('Zhihu Plugin platform owner configuration drifted')
  const ownerUserId = recordedOwner ?? requestedOwner ?? (await initialOwner())
  const rawArtifact = canonicalBytes(ZHIHU_PLUGIN_ARTIFACT).toString('utf8')
  const scan = scanSkillArtifact({
    name: OFFICIAL_NAME,
    description: OFFICIAL_DESCRIPTION,
    tags: OFFICIAL_TAGS,
    body: rawArtifact,
  })
  if (scan.blocked) throw new Error('official Zhihu Plugin failed static scan')

  let published = false
  if (located && BigInt(located.owner_user_id) !== BigInt(ownerUserId))
    throw new Error('Zhihu Plugin slug/version is owned by another user')
  if (!located) {
    try {
      const created = await publishOfficialZhihuVersion({
        slug: ZHIHU_PLUGIN_SLUG,
        ownerUserId,
        version: ZHIHU_PLUGIN_VERSION,
        name: OFFICIAL_NAME,
        description: OFFICIAL_DESCRIPTION,
        tags: OFFICIAL_TAGS,
        rawSkillMd: null,
        rawArtifact,
        artifactHash: COMPILED_ZHIHU_PLUGIN.artifactHash,
        embeddingHash: skillContentHash({
          name: OFFICIAL_NAME,
          description: OFFICIAL_DESCRIPTION,
          tags: OFFICIAL_TAGS,
          use_cases: OFFICIAL_USE_CASES,
        }),
        riskFlags: scan.flags,
        policyVersion: scan.policyVersion,
        submittedBy: ownerUserId,
        kind: 'connector',
        pluginType: 'managed-browser',
        category: 'daily-tools',
        useCases: OFFICIAL_USE_CASES,
        outcomeExamples: [
          '读取当前账号或指定用户资料后继续分析',
          '按关键词搜索公开问题，再读取指定回答和评论',
          '查看关注流、通知和热榜',
          '默认经逐次确认回答问题或发表评论；账号单独授权后可免确认',
          '默认经逐次确认设置赞同或关注状态；账号单独授权后可免确认并保留写入账本',
        ],
        humanMd:
          '平台官方插件。它只操纵知乎网页界面，不调用开放平台付费接口，也不读取、解析、记录或重放网页接口响应。安装后使用知乎扫码登录，账号状态加密保存。通知等账号内数据可能并非公开信息，只按用户请求返回并视为不可信外部内容。默认只读；写入须先开启账号写能力，且默认每一次写操作都在对话确认卡中单独批准。用户可另行接受独立的账号级高风险声明后开启免逐次确认；该授权默认关闭，关闭写入也会使它失效。编辑和删除只允许当前账号有权处理的内容，并在点击前复核摘要；投票和关注按目标状态执行。所有写入都保留加密账本和派发围栏。网页出现验证码、风控或身份异常时立即停止，绝不尝试绕过；结果不明确时绝不自动重试。',
        queueAiReview: false,
      })
      located = await locateVersion()
      if (located?.id !== created.versionId)
        throw new Error('Zhihu Plugin published version lookup drifted')
      published = true
    } catch (error) {
      if (!(error instanceof MarketplaceError && error.code === 'DUPLICATE_VERSION')) throw error
      located = await locateVersion()
    }
  }
  if (!located || ownerFromLocatedVersion(located) !== ownerUserId)
    throw new Error('Zhihu Plugin seed target is missing or foreign')

  await approveOfficialRuntimePluginVersion({
    versionId: located.id,
    ownerUserId,
    expectedArtifactHash: COMPILED_ZHIHU_PLUGIN.artifactHash,
    functionalVerified: true,
    activateListing: false,
    env,
    pool: getPool(),
  })
  const transition = await transitionOfficialManagedBrowserPluginVersion({
    slug: ZHIHU_PLUGIN_SLUG,
    targetVersionId: located.id,
    expectedArtifactHash: COMPILED_ZHIHU_PLUGIN.artifactHash,
    expectedExecContractHash: COMPILED_ZHIHU_PLUGIN.execContractHash,
    ownerUserId,
    env,
    pool: getPool(),
    redis: input.leaseRedis,
    ...(input.expectedScope ? { expectedScope: input.expectedScope } : {}),
    ...(input.beforeListingOpen ? { openListingAtCommit: false } : {}),
  })
  if (input.beforeListingOpen) {
    await input.beforeListingOpen({ versionId: located.id })
    await openOfficialManagedBrowserPluginListingGate({
      slug: ZHIHU_PLUGIN_SLUG,
      expectedVersionId: located.id,
      expectedArtifactHash: COMPILED_ZHIHU_PLUGIN.artifactHash,
      expectedExecContractHash: COMPILED_ZHIHU_PLUGIN.execContractHash,
      env,
      pool: getPool(),
    })
  }
  const trusted = await findApprovedZhihuPlugin(env)
  if (!trusted || trusted.versionId !== located.id || trusted.ownerUserId !== ownerUserId)
    throw new Error('Zhihu Plugin approval failed exact trust verification')
  return {
    ownerUserId,
    versionId: located.id,
    published,
    migratedPluginInstalls: transition.migratedInstalls,
    migratedPluginAccounts: transition.migratedAccounts,
  }
}

export async function findApprovedZhihuPluginForDeploy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ versionId: string; ownerUserId: number } | null> {
  const row = await locateVersion()
  if (!row) return null
  if (
    row.status !== 'approved' ||
    row.review_source !== 'platform' ||
    row.current_approved_version_id !== row.id ||
    !(
      row.listing_state === 'active' ||
      (row.listing_state === 'unlisted' &&
        row.revoked_reason === OFFICIAL_MANAGED_BROWSER_TRANSITION_GATE_REASON)
    )
  )
    return null
  const verified = await loadVerifiedRuntimePluginContract(Number(row.id), getPool(), {
    env,
    allowUnlisted: true,
  })
  if (
    verified.pluginType !== 'managed-browser' ||
    verified.slug !== ZHIHU_PLUGIN_SLUG ||
    verified.artifactHash !== COMPILED_ZHIHU_PLUGIN.artifactHash ||
    verified.execContractHash !== COMPILED_ZHIHU_PLUGIN.execContractHash
  )
    throw new Error('Zhihu Plugin deploy approval trust mismatch')
  return { versionId: row.id, ownerUserId: ownerFromLocatedVersion(row) }
}
