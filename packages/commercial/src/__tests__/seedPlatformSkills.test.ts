/**
 * 平台官方技能幂等上架（seedPlatformSkills）单测（OCV5-1073）：
 *  1. 实测读取真实磁盘上全部 26 个 ccb-baseline/skills/<slug>/SKILL.md，验证均通过
 *     prepareSkillPublish + scanSkillArtifact（ok: true、0 blocked flag、正文非空且 ≤ SKILL_BODY_MAX_BYTES、
 *     category ∈ MARKETPLACE_CATEGORIES、slug/featuredRank 唯一连续 1..26）；
 *  2. 验证首次 publish+approve+featuredRank、二次 DUPLICATE_VERSION 幂等 noop、
 *     社区同名占位（SLUG_OWNED_BY_OTHER）与管理员下架（LISTING_REVOKED）干净跳过、
 *     单技能异常隔离不阻断其他技能、无 admin owner 优雅跳过；
 *  3. 验证 marketplaceDb listApprovedForSearch / getListingDetail 仅对
 *     review_source='platform' 且 ∈ PLATFORM_OFFICIAL_SKILL_SLUGS 的技能标出 official: true；
 *  4. 验证 internalProxyBootstrap.ts 在 v5 leader 回调中完成接线。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Pool, QueryResultRow } from 'pg'

import { isMarketplaceCategoryId } from '@openclaude/protocol'
import { marketplaceArtifactHash } from '@openclaude/storage'

import { resetPool, setPoolOverride } from '../db/index.js'
import {
  MarketplaceError,
  type PublishInput,
  getListingDetail,
  listApprovedForSearch,
} from '../marketplace/marketplaceDb.js'
import { SKILL_BODY_MAX_BYTES } from '../marketplace/publishSkillPipeline.js'
import {
  DEFAULT_BASELINE_SKILLS_DIR,
  PLATFORM_OFFICIAL_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_SLUGS,
  type SeedPlatformSkillsDeps,
  preparePlatformSkill,
  resolveDefaultBaselineSkillsDir,
  seedPlatformSkills,
  stripSkillFrontmatter,
} from '../marketplace/seedPlatformSkills.js'
import { scanSkillArtifact } from '../marketplace/skillScanner.js'

const EXCLUDED_INTERNAL_SLUGS = [
  'scansci-pdf',
  'platform-capabilities',
  'system-info',
  'skill-management',
  'skill-search',
  'market',
  'cursor-cli',
  'ssh',
  'connector-authoring',
  'app-connectors',
  'minimax-media',
  'ths',
  'wechat-notify',
  'oc-ingest',
  'oc-litrag',
] as const

describe('seedPlatformSkills — 真实磁盘 26 个官方基线技能合规性', () => {
  test('定义清单完整：26 个唯一 slug、连续 featuredRank 1..26、合法分类且不含内部/退役技能', () => {
    assert.equal(PLATFORM_OFFICIAL_SKILL_DEFS.length, 26)
    assert.equal(PLATFORM_OFFICIAL_SKILL_SLUGS.size, 26)

    const slugs = new Set<string>()
    const ranks: number[] = []
    for (const def of PLATFORM_OFFICIAL_SKILL_DEFS) {
      assert.ok(!slugs.has(def.slug), `duplicate slug: ${def.slug}`)
      slugs.add(def.slug)
      assert.ok(PLATFORM_OFFICIAL_SKILL_SLUGS.has(def.slug))
      assert.equal(def.version, '1.0.0')
      assert.ok(isMarketplaceCategoryId(def.category), `invalid category for ${def.slug}: ${def.category}`)
      assert.equal(def.useCases.length, 3, `${def.slug} must have 3 useCases`)
      assert.ok(def.tags.length > 0, `${def.slug} must have tags`)
      ranks.push(def.featuredRank)
    }

    assert.deepEqual(
      [...ranks].sort((a, b) => a - b),
      Array.from({ length: 26 }, (_, i) => i + 1),
      'featuredRank must be contiguous 1..26',
    )

    for (const excluded of EXCLUDED_INTERNAL_SLUGS) {
      assert.ok(
        !PLATFORM_OFFICIAL_SKILL_SLUGS.has(excluded),
        `internal/retired skill must not be seeded: ${excluded}`,
      )
    }
  })

  test('全部 26 个真实基线 SKILL.md 均通过 prepareSkillPublish 与静态扫描（0 block）', () => {
    for (const def of PLATFORM_OFFICIAL_SKILL_DEFS) {
      const prepared = preparePlatformSkill(def, DEFAULT_BASELINE_SKILLS_DIR)
      assert.equal(
        prepared.ok,
        true,
        `${def.slug} preparePlatformSkill failed: ${JSON.stringify(prepared)}`,
      )
      if (!prepared.ok) continue

      assert.equal(prepared.slug, def.slug)
      assert.equal(prepared.version, def.version)
      assert.equal(prepared.humanMeta.category, def.category)
      assert.deepEqual(prepared.humanMeta.useCases, [...def.useCases])
      assert.ok(prepared.rawSkillMd.startsWith(`---\nname: ${def.slug}\n`), `${def.slug} frontmatter name mismatch`)
      assert.equal(prepared.artifactHash, marketplaceArtifactHash(prepared.rawSkillMd))
      assert.equal(
        prepared.riskFlags.some((f) => f.block),
        false,
        `${def.slug} has blocked riskFlags: ${JSON.stringify(prepared.riskFlags)}`,
      )

      const body = stripSkillFrontmatter(prepared.rawSkillMd)
      assert.ok(body.length > 0, `${def.slug} body must be non-empty`)
      assert.ok(
        Buffer.byteLength(body, 'utf8') <= SKILL_BODY_MAX_BYTES,
        `${def.slug} body exceeds SKILL_BODY_MAX_BYTES`,
      )

      // 二次直调 scanSkillArtifact 验证产出工件本身无任何阻断命中
      const directScan = scanSkillArtifact({
        name: prepared.name,
        description: prepared.description,
        tags: prepared.tags,
        body,
      })
      assert.equal(
        directScan.blocked,
        false,
        `${def.slug} direct scan blocked: ${JSON.stringify(directScan.flags)}`,
      )
    }
  })
})

describe('seedPlatformSkills — 幂等编排与隔离保护', () => {
  test('首次运行全量 publish + approve(skill) + setListingFeaturedRank；二次重复运行干净 noop', async () => {
    const published = new Map<string, { artifactHash: string; ownerUserId: number }>()
    const approved: Array<{ slug: string; version: string; hash: string; kind?: string }> = []
    const ranked = new Map<string, number | null>()

    const mockDeps: SeedPlatformSkillsDeps = {
      ownerUserId: 1,
      publishSkillVersion: async (input: PublishInput) => {
        assert.equal(input.kind, 'skill')
        assert.equal(input.queueAiReview, false)
        assert.equal(input.ownerUserId, 1)
        assert.equal(input.submittedBy, 1)
        const key = `${input.slug}@${input.version}`
        if (published.has(key)) {
          throw new MarketplaceError('DUPLICATE_VERSION', `版本 ${input.version} 已存在`)
        }
        published.set(key, { artifactHash: input.artifactHash, ownerUserId: input.ownerUserId })
        return { versionId: String(published.size) }
      },
      approvePlatformVersion: async (
        slug: string,
        version: string,
        expectedHash: string,
        expectedKind?: 'agent' | 'skill',
      ) => {
        assert.equal(expectedKind, 'skill')
        const rec = published.get(`${slug}@${version}`)
        assert.ok(rec, `approve called before publish for ${slug}@${version}`)
        assert.equal(rec.artifactHash, expectedHash)
        approved.push({ slug, version, hash: expectedHash, kind: expectedKind })
      },
      setListingFeaturedRank: async (slug: string, rank: number | null) => {
        ranked.set(slug, rank)
      },
    }

    const first = await seedPlatformSkills(mockDeps)
    assert.equal(first.ownerUserId, 1)
    assert.equal(first.seeded.length, 26)
    assert.equal(first.skipped.length, 0)
    assert.deepEqual(first.errors, [])
    assert.equal(approved.length, 26)
    assert.equal(ranked.size, 26)
    assert.equal(ranked.get('office-suite'), 1)
    assert.equal(ranked.get('manage-taskboard'), 26)

    // 二次重跑：所有 26 项走 DUPLICATE_VERSION → 幂等 approve + rank，归入 skipped，0 错误
    approved.length = 0
    const second = await seedPlatformSkills(mockDeps)
    assert.equal(second.ownerUserId, 1)
    assert.equal(second.seeded.length, 0)
    assert.equal(second.skipped.length, 26)
    assert.deepEqual(second.errors, [])
    assert.equal(approved.length, 26)
    assert.equal(ranked.size, 26)
  })

  test('社区用户已占用的 slug（SLUG_OWNED_BY_OTHER）与已下架（LISTING_REVOKED）干净跳过，不覆写不误批', async () => {
    const subset = PLATFORM_OFFICIAL_SKILL_DEFS.slice(0, 3)
    const approvedSlugs: string[] = []
    const rankedSlugs: string[] = []

    const res = await seedPlatformSkills({
      ownerUserId: 1,
      defs: subset,
      publishSkillVersion: async (input) => {
        if (input.slug === subset[0].slug) {
          throw new MarketplaceError('SLUG_OWNED_BY_OTHER', 'slug 已被社区用户占用')
        }
        if (input.slug === subset[1].slug) {
          throw new MarketplaceError('LISTING_REVOKED', 'slug 已被管理员下架')
        }
        return { versionId: '99' }
      },
      approvePlatformVersion: async (slug) => {
        approvedSlugs.push(slug)
      },
      setListingFeaturedRank: async (slug) => {
        rankedSlugs.push(slug)
      },
    })

    assert.deepEqual(res.seeded, [subset[2].slug])
    assert.deepEqual(res.skipped, [subset[0].slug, subset[1].slug])
    assert.deepEqual(res.errors, [])
    assert.deepEqual(approvedSlugs, [subset[2].slug])
    assert.deepEqual(rankedSlugs, [subset[2].slug])
  })

  test('单技能异常隔离：遇错记录 errors 且继续处理其余技能', async () => {
    const subset = PLATFORM_OFFICIAL_SKILL_DEFS.slice(0, 3)
    const res = await seedPlatformSkills({
      ownerUserId: 1,
      defs: subset,
      publishSkillVersion: async (input) => {
        if (input.slug === subset[1].slug) {
          throw new Error('simulated db timeout')
        }
        return { versionId: '1' }
      },
      approvePlatformVersion: async () => {},
      setListingFeaturedRank: async () => {},
    })

    assert.deepEqual(res.seeded, [subset[0].slug, subset[2].slug])
    assert.deepEqual(res.skipped, [])
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0].slug, subset[1].slug)
    assert.match(res.errors[0].error, /simulated db timeout/)
  })

  test('无 active admin owner 时安全跳过且不触发任何写操作', async () => {
    let publishCalls = 0
    const res = await seedPlatformSkills({
      resolveDefaultOwner: async () => null,
      publishSkillVersion: async () => {
        publishCalls++
        return { versionId: '1' }
      },
    })
    assert.equal(res.ownerUserId, null)
    assert.deepEqual(res.seeded, [])
    assert.deepEqual(res.skipped, [])
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0].slug, '*')
    assert.equal(publishCalls, 0)
  })
})

describe('seedPlatformSkills — marketplaceDb official 标记与启动接线', () => {
  test('listApprovedForSearch 与 getListingDetail 仅对平台官方技能标出 official: true', async () => {
    const searchRows: QueryResultRow[] = [
      {
        id: '101',
        slug: 'office-suite',
        kind: 'skill',
        plugin_type: null,
        name: '全能办公套件',
        description: '官方办公套件',
        tags: ['办公'],
        artifact_hash: 'a'.repeat(64),
        embedding_hash: 'b'.repeat(64),
        benchmark: null,
        install_count: '5',
        category: 'office-docs',
        use_cases: ['写周报与方案'],
        featured_rank: 1,
        usage30d: '10',
        users30d: '3',
        rating_up: '0',
        rating_down: '0',
        review_source: 'platform',
      },
      {
        id: '102',
        slug: 'document-writing',
        kind: 'skill',
        plugin_type: null,
        name: '社区同名技能',
        description: '非平台审核通过',
        tags: ['写作'],
        artifact_hash: 'c'.repeat(64),
        embedding_hash: 'd'.repeat(64),
        benchmark: null,
        install_count: '1',
        category: 'office-docs',
        use_cases: ['社区投稿'],
        featured_rank: null,
        usage30d: '0',
        users30d: '0',
        rating_up: '0',
        rating_down: '0',
        review_source: 'human',
      },
      {
        id: '103',
        slug: 'community-skill',
        kind: 'skill',
        plugin_type: null,
        name: '社区技能',
        description: '普通社区技能',
        tags: ['工具'],
        artifact_hash: 'e'.repeat(64),
        embedding_hash: 'f'.repeat(64),
        benchmark: null,
        install_count: '2',
        category: 'daily-tools',
        use_cases: ['日常效率'],
        featured_rank: null,
        usage30d: '0',
        users30d: '0',
        rating_up: '0',
        rating_down: '0',
        review_source: 'platform',
      },
    ]

    const detailBySlug = new Map<string, QueryResultRow>([
      [
        'office-suite',
        {
          slug: 'office-suite',
          kind: 'skill',
          plugin_type: null,
          state: 'active',
          owner_user_id: '1',
          version: '1.0.0',
          vid: '101',
          name: '全能办公套件',
          description: '官方办公套件',
          tags: ['办公'],
          artifact_hash: 'a'.repeat(64),
          raw_artifact: '---\nname: office-suite\n---\nbody\n',
          raw_skill_md: '---\nname: office-suite\n---\nbody\n',
          manifest: null,
          risk_flags: [],
          review_source: 'platform',
          raw_bundle: null,
          benchmark: null,
          install_count: '5',
          category: 'office-docs',
          use_cases: ['写周报与方案'],
          outcome_examples: [],
          human_md: null,
          featured_rank: 1,
          usage30d: '10',
          users30d: '3',
          rating_up: '0',
          rating_down: '0',
        },
      ],
      [
        'community-skill',
        {
          slug: 'community-skill',
          kind: 'skill',
          plugin_type: null,
          state: 'active',
          owner_user_id: '2',
          version: '1.0.0',
          vid: '103',
          name: '社区技能',
          description: '普通社区技能',
          tags: ['工具'],
          artifact_hash: 'e'.repeat(64),
          raw_artifact: '---\nname: community-skill\n---\nbody\n',
          raw_skill_md: '---\nname: community-skill\n---\nbody\n',
          manifest: null,
          risk_flags: [],
          review_source: 'human',
          raw_bundle: null,
          benchmark: null,
          install_count: '2',
          category: 'daily-tools',
          use_cases: ['日常效率'],
          outcome_examples: [],
          human_md: null,
          featured_rank: null,
          usage30d: '0',
          users30d: '0',
          rating_up: '0',
          rating_down: '0',
        },
      ],
    ])

    const fakePool = {
      async query<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
        if (sql.includes('v.id::text AS vid')) {
          const slug = String(params[0] ?? '')
          const row = detailBySlug.get(slug)
          const rows = row ? [row] : []
          return { rows: rows as Row[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] }
        }
        return {
          rows: searchRows as Row[],
          rowCount: searchRows.length,
          command: 'SELECT',
          oid: 0,
          fields: [],
        }
      },
      async end() {},
    }

    setPoolOverride(fakePool as unknown as Pool)
    try {
      const list = await listApprovedForSearch('skill')
      const bySlug = new Map(list.map((r) => [r.slug, r]))
      assert.equal(bySlug.get('office-suite')?.official, true)
      assert.equal(bySlug.get('office-suite')?.featuredRank, 1)
      assert.equal(bySlug.get('document-writing')?.official, undefined)
      assert.equal(bySlug.get('community-skill')?.official, undefined)

      const officialDetail = await getListingDetail('office-suite')
      assert.equal(officialDetail?.official, true)
      assert.equal(officialDetail?.featuredRank, 1)
      assert.equal(officialDetail?.category, 'office-docs')

      const communityDetail = await getListingDetail('community-skill')
      assert.equal(communityDetail?.official, undefined)
    } finally {
      await resetPool()
    }
  })

  test('internalProxyBootstrap.ts 在 v5 leader seed 回调中调用 seedPlatformSkills', () => {
    const bootstrapSource = readFileSync(
      new URL('../bootstrap/internalProxyBootstrap.ts', import.meta.url),
      'utf8',
    )
    assert.equal(
      bootstrapSource.match(/seedPlatformSkills\(\)/g)?.length,
      1,
      'seedPlatformSkills must have exactly one leadership-gated call in internalProxyBootstrap.ts',
    )
  })

  test('resolveDefaultBaselineSkillsDir 兼容单文件 dist/master.mjs 打包布局', () => {
    const repoRoot = path.resolve(DEFAULT_BASELINE_SKILLS_DIR, '../../../../..')
    const bundledMasterUrl = pathToFileURL(path.join(repoRoot, 'dist', 'master.mjs')).href
    const resolved = resolveDefaultBaselineSkillsDir(bundledMasterUrl, '/tmp')
    assert.equal(resolved, DEFAULT_BASELINE_SKILLS_DIR)
    assert.equal(existsSync(path.join(resolved, 'office-suite', 'SKILL.md')), true)
  })
})
