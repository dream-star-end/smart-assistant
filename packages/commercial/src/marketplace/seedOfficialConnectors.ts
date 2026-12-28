/**
 * 平台官方**市场**连接器的发布 seed(OCV5-402,首个是 `bili`)。只上 AI 市场、不预装。
 *
 * 走连接器审核流程,不旁路:
 *   ① 编译 spec + SecurityDecision(与审核签名同一个编译器),出权限摘要;
 *   ② 静态安全扫描:工件本身 + 商品页文案(与 prepareConnectorPublish 同一扫描器);
 *   ③ 实测(live functional verification):用刚编译出的契约,经引擎唯一 HTTP 出口把每个动作对真实上游
 *      跑一遍,全部 code=0 且有数据才算通过 —— 这就是人审路径要求的「隔离实测」证明,不是凭空打勾;
 *   ④ 以 pending 版本发布(版本号取代码常量,如 1.0.0;不进 AI 队列);
 *   ⑤ 系统审核员(active admin,≠ 作者)在一个事务里完成编译签名 + 功能验收留痕 + 上架。
 *
 * `dryRun` 只做 ①②③,不写库。重复执行:同一版本已上架则是 noop;库里同版本工件不同则 fail-closed。
 */

import type { Pool } from 'pg'
import type { EngineHttpDeps } from '../connectors/engine/driver.js'
import { type LiveCheck, verifyOfficialConnector } from '../connectors/officialSeedVerification.js'
import { getPool } from '../db/index.js'
import { tx } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import { assertPluginAvailable, configurePluginCatalog } from '../plugins/catalogPolicy.js'
import { ensureConnectorSeedPrincipals } from '../plugins/catalogPrincipals.js'
import { OFFICIAL_MARKET_CONNECTORS } from '../plugins/contracts/official/index.js'
import { approveMarketplaceConnectorVersionWithRunner } from './connectorReview.js'
import { prepareOfficialSeed, stageOfficialSeed } from './officialSeedPublication.js'

export type { LiveCheck }

export interface OfficialConnectorSeedReport {
  slug: string
  version: string
  artifactHash: string
  execContractHash: string
  permissionSummary: {
    authMode: string
    apiOrigins: string[]
    actions: Array<{ id: string; method: string; effect: string; builtins: string[] }>
  }
  scan: { blocked: boolean; flags: number; policyVersion: number }
  live: LiveCheck[]
  outcome: 'dry-run' | 'published' | 'noop'
  versionId?: string
}

export interface SeedOfficialConnectorOptions {
  slug: string
  dryRun?: boolean
  deps?: EngineHttpDeps
  env?: NodeJS.ProcessEnv
  pool?: Pool
}

export async function seedOfficialMarketConnector(
  opts: SeedOfficialConnectorOptions,
): Promise<OfficialConnectorSeedReport> {
  configurePluginCatalog(assertFlavorIdentity())
  assertPluginAvailable(opts.slug)
  const official = OFFICIAL_MARKET_CONNECTORS.find((c) => c.slug === opts.slug)
  if (official === undefined) throw new Error(`unknown official connector ${opts.slug}`)

  const prepared = prepareOfficialSeed(official)
  const { compiled, contract, base } = prepared

  // ③ 实测
  const live = await verifyOfficialConnector(official, contract, opts.deps)
  if (live.some((c) => !c.ok)) {
    const failed = live.filter((c) => !c.ok).map((c) => `${c.action}(${c.detail})`)
    throw new Error(`live verification failed: ${failed.join(', ')}`)
  }
  if (opts.dryRun) return { ...base, live, outcome: 'dry-run' }

  // ④ 发布 pending 版本 + ⑤ 审核上架
  const pool = opts.pool ?? getPool()
  const { author, reviewer } = await ensureConnectorSeedPrincipals(pool)
  const { versionId, alreadyLive } = await stageOfficialSeed(pool, author, prepared)

  await tx(async (client) => {
    await approveMarketplaceConnectorVersionWithRunner(
      {
        versionId,
        reviewerUserId: reviewer,
        securityDecision: official.decision,
        expectedSpecHash: compiled.specHash,
        functionalVerified: true,
        functionalVerificationMode: 'live',
        note: `official market connector seed; live verification ${live
          .map((c) => `${c.action}:${c.detail}`)
          .join('; ')}`.slice(0, 1000),
        source: 'human',
        env: opts.env,
      },
      client,
    )
  }, pool)

  return { ...base, live, outcome: alreadyLive ? 'noop' : 'published', versionId }
}
