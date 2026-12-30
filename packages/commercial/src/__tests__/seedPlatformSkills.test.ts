/**
 * 平台官方技能幂等上架（seedPlatformSkills）单测（OCV5-1073）：
 *  1. 校验 48 个官方技能清单（26 baseline 1..26 + 22 curated 27..48）完整合规：唯一 slug、
 *     连续 featuredRank 1..48、合法 category、无内部/退役技能、22 个 curated 均带合法 upstream（MIT/Apache-2.0）
 *     且商品页元数据零扫描命中；
 *  2. 实测读取真实磁盘上全部 48 个技能（26 个 ccb-baseline + 22 个 marketplace-catalog，含 curated
 *     的 references/scripts/assets bundle），验证均通过 preparePlatformSkill + scanSkillArtifact
 *     （ok: true、0 blocked flag、正文非空且 ≤ SKILL_BODY_MAX_BYTES、artifactHash 一致），且 22 个
 *     curated 目录均有非空且匹配协议的 LICENSE 文件；
 *  3. 验证 collectSkillBundleFiles 不混入根目录 LICENSE / SKILL.md、隐藏文件、__pycache__ 或 >2 级目录，
 *     且 resolveDefaultCuratedSkillsDir 在源码路径与 dist/master.mjs 布局下均可正确解析；
 *  4. 验证首次 publish+approve+featuredRank、二次 DUPLICATE_VERSION 幂等 noop、
 *     社区同名占位（SLUG_OWNED_BY_OTHER）与管理员下架（LISTING_REVOKED）干净跳过、
 *     单技能异常隔离不阻断其他技能、无 admin owner 优雅跳过；
 *  5. 验证 marketplaceDb listApprovedForSearch / getListingDetail 仅对
 *     review_source='platform' 且 ∈ PLATFORM_OFFICIAL_SKILL_SLUGS 的技能标出 official: true；
 *  6. 验证 internalProxyBootstrap.ts 在 v5 leader 回调中完成接线。
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Pool, QueryResultRow } from 'pg'
import ts from 'typescript'

import { isMarketplaceCategoryId } from '@openclaude/protocol'
import { marketplaceArtifactHash } from '@openclaude/storage'

import { resetPool, setPoolOverride } from '../db/index.js'
import {
  MarketplaceError,
  type PublishInput,
  getListingDetail,
  listApprovedForSearch,
} from '../marketplace/marketplaceDb.js'
import { humanMetaScanBody, parseHumanMeta } from '../marketplace/marketplaceMeta.js'
import { SKILL_BODY_MAX_BYTES } from '../marketplace/publishSkillPipeline.js'
import {
  DEFAULT_BASELINE_SKILLS_DIR,
  DEFAULT_CURATED_SKILLS_DIR,
  PLATFORM_BASELINE_SKILL_DEFS,
  PLATFORM_CURATED_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_SLUGS,
  type SeedPlatformSkillsDeps,
  collectSkillBundleFiles,
  preparePlatformSkill,
  resolveDefaultBaselineSkillsDir,
  resolveDefaultCuratedSkillsDir,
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

describe('seedPlatformSkills — 48 个官方技能（26 基线 + 22 精选开源）清单与磁盘合规性', () => {
  test('定义清单完整：48 个唯一 slug、连续 featuredRank 1..48、合法分类、无内部/退役技能且 22 个 curated 均带合法 upstream', () => {
    assert.equal(PLATFORM_BASELINE_SKILL_DEFS.length, 26)
    assert.equal(PLATFORM_CURATED_SKILL_DEFS.length, 22)
    assert.equal(PLATFORM_OFFICIAL_SKILL_DEFS.length, 48)
    assert.equal(PLATFORM_OFFICIAL_SKILL_SLUGS.size, 48)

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

      // 校验商品页元数据均通过 parseHumanMeta 且不触发任何静态安全标记
      const parsedMeta = parseHumanMeta({
        category: def.category,
        useCases: [...def.useCases],
        ...(def.outcomeExamples ? { outcomeExamples: [...def.outcomeExamples] } : {}),
        ...(def.humanMd ? { humanMd: def.humanMd } : {}),
      })
      const metaScan = scanSkillArtifact({
        name: def.name,
        description: def.description,
        tags: [...def.tags],
        body: humanMetaScanBody(parsedMeta),
      })
      assert.equal(
        metaScan.blocked,
        false,
        `${def.slug} metadata blocked by scanner: ${JSON.stringify(metaScan.flags)}`,
      )
      assert.deepEqual(
        metaScan.flags,
        [],
        `${def.slug} metadata produced unexpected scanner flags: ${JSON.stringify(metaScan.flags)}`,
      )
    }

    assert.deepEqual(
      [...ranks].sort((a, b) => a - b),
      Array.from({ length: 48 }, (_, i) => i + 1),
      'featuredRank must be contiguous 1..48',
    )

    assert.deepEqual(
      PLATFORM_BASELINE_SKILL_DEFS.map((d) => d.featuredRank),
      Array.from({ length: 26 }, (_, i) => i + 1),
      'baseline featuredRank must remain 1..26',
    )
    assert.deepEqual(
      PLATFORM_CURATED_SKILL_DEFS.map((d) => d.featuredRank),
      Array.from({ length: 22 }, (_, i) => i + 27),
      'curated featuredRank must be contiguous 27..48',
    )

    for (const def of PLATFORM_CURATED_SKILL_DEFS) {
      assert.equal(def.source, 'curated', `${def.slug} must set source: 'curated'`)
      assert.ok(def.upstream, `${def.slug} must define upstream attribution`)
      assert.match(def.upstream.repo, /^[^/\s]+\/[^/\s]+$/, `${def.slug} upstream.repo invalid`)
      assert.ok(def.upstream.path.trim().length > 0, `${def.slug} upstream.path must be non-empty`)
      assert.ok(
        def.upstream.license === 'MIT' || def.upstream.license === 'Apache-2.0',
        `${def.slug} upstream.license must be MIT or Apache-2.0`,
      )
      assert.equal(def.outcomeExamples?.length, 2, `${def.slug} must define 2 outcomeExamples`)
      assert.ok(def.humanMd?.includes(def.upstream.repo), `${def.slug} humanMd must cite upstream repo`)
      assert.ok(
        def.humanMd?.includes(def.upstream.license),
        `${def.slug} humanMd must cite upstream license`,
      )
    }

    for (const excluded of EXCLUDED_INTERNAL_SLUGS) {
      assert.ok(
        !PLATFORM_OFFICIAL_SKILL_SLUGS.has(excluded),
        `internal/retired skill must not be seeded: ${excluded}`,
      )
    }
  })

  test('全部 48 个真实磁盘 SKILL.md（含 curated 附属 bundle）均通过 preparePlatformSkill 与静态扫描（0 block）', () => {
    for (const def of PLATFORM_OFFICIAL_SKILL_DEFS) {
      const prepared = preparePlatformSkill(def, DEFAULT_BASELINE_SKILLS_DIR, DEFAULT_CURATED_SKILLS_DIR)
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

      if (def.source !== 'curated') {
        assert.equal(prepared.rawBundle, null, `baseline skill ${def.slug} must not attach rawBundle`)
      } else {
        assert.equal(prepared.humanMeta.outcomeExamples.length, 2, `${def.slug} outcomeExamples mismatch`)
        assert.ok(prepared.humanMeta.humanMd && prepared.humanMeta.humanMd.length > 0)
        if (prepared.rawBundle) {
          assert.equal('LICENSE' in prepared.rawBundle, false, `${def.slug} bundle must not contain LICENSE`)
          assert.equal('SKILL.md' in prepared.rawBundle, false, `${def.slug} bundle must not contain SKILL.md`)
        }
      }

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

  test('全部 22 个 curated 技能目录均有非空 LICENSE 文件且内容匹配对应 MIT 或 Apache-2.0 协议', () => {
    for (const def of PLATFORM_CURATED_SKILL_DEFS) {
      const licensePath = path.join(DEFAULT_CURATED_SKILLS_DIR, def.slug, 'LICENSE')
      assert.equal(existsSync(licensePath), true, `missing LICENSE for curated skill ${def.slug}: ${licensePath}`)
      const content = readFileSync(licensePath, 'utf8').trim()
      assert.ok(content.length > 80, `LICENSE too short for ${def.slug}`)
      if (def.upstream?.license === 'MIT') {
        assert.match(
          content,
          /MIT License|Permission is hereby granted, free of charge/i,
          `${def.slug} LICENSE does not contain MIT license text`,
        )
      } else {
        assert.match(
          content,
          /Apache License|Version 2\.0/i,
          `${def.slug} LICENSE does not contain Apache-2.0 license text`,
        )
      }
    }
  })
})

describe('seedPlatformSkills — bundle 收集与路径解析', () => {
  test('编程专题沿用原商品名，兼容旧基线；新附录损坏或越界时不回读旧副本', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'oc-skill-chapters-'))
    try {
      const refs = path.join(dir, 'coding-suite', 'references')
      const chapters = ['code-review', 'debugging', 'testing'].map((slug) => {
        const def = PLATFORM_BASELINE_SKILL_DEFS.find((item) => item.slug === slug)
        assert.ok(def)
        const direct = path.join(dir, slug)
        mkdirSync(direct)
        writeFileSync(
          path.join(direct, 'SKILL.md'),
          `# Legacy guide for ${slug} with a reproducible example.`,
        )
        return def
      })
      for (const def of chapters) {
        const legacy = preparePlatformSkill(def, dir)
        assert.ok(legacy.ok)
        assert.match(legacy.rawSkillMd, /Legacy guide/)
      }
      for (const def of chapters) {
        const chapter = path.join(refs, def.slug)
        mkdirSync(chapter, { recursive: true })
        const file = path.join(chapter, 'SKILL.md')
        assert.throws(() => preparePlatformSkill(def, dir), { code: 'ENOENT' })
        symlinkSync(path.join(dir, def.slug, 'SKILL.md'), file)
        assert.throws(() => preparePlatformSkill(def, dir), /Invalid baseline coding chapter/)
        rmSync(file)
        const body = `# Current chapter for ${def.slug} with a reproducible example.`
        writeFileSync(file, body)
        const current = preparePlatformSkill(def, dir)
        assert.ok(current.ok)
        assert.equal(current.slug, def.slug)
        assert.equal(stripSkillFrontmatter(current.rawSkillMd), body)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('collectSkillBundleFiles 正确收集 references/scripts/assets/evals，绝不混入 LICENSE、SKILL.md、隐藏文件、__pycache__ 或超深文件', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'oc-skill-bundle-test-'))
    try {
      const skillDir = path.join(tmpDir, 'demo-curated')
      mkdirSync(path.join(skillDir, 'references', 'sub', 'too-deep'), { recursive: true })
      mkdirSync(path.join(skillDir, 'scripts', '__pycache__'), { recursive: true })
      mkdirSync(path.join(skillDir, 'assets'), { recursive: true })
      mkdirSync(path.join(skillDir, 'evals'), { recursive: true })
      mkdirSync(path.join(skillDir, 'other'), { recursive: true })

      writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-curated\n---\n# Demo\n\nBody.\n')
      writeFileSync(path.join(skillDir, 'LICENSE'), 'MIT License\nPermission is hereby granted, free of charge...')
      writeFileSync(path.join(skillDir, 'references', 'guide.md'), '# Guide\n')
      writeFileSync(path.join(skillDir, 'references', '.hidden.md'), 'hidden\n')
      writeFileSync(path.join(skillDir, 'references', 'sub', 'checklist.md'), '# Checklist\n')
      writeFileSync(path.join(skillDir, 'references', 'sub', 'too-deep', 'ignored.md'), 'too deep\n')
      writeFileSync(path.join(skillDir, 'scripts', 'helper.py'), 'print("ok")\n')
      writeFileSync(path.join(skillDir, 'scripts', '__pycache__', 'helper.pyc'), 'bytecode')
      writeFileSync(path.join(skillDir, 'assets', 'template.txt'), 'template\n')
      writeFileSync(
        path.join(skillDir, 'evals', 'evals.json'),
        JSON.stringify({
          version: 1,
          cases: [{ id: 'basic-demo', prompt: 'run demo', assertions: ['returns expected summary'] }],
        }),
      )
      writeFileSync(path.join(skillDir, 'other', 'readme.md'), 'ignored root dir\n')

      const collected = collectSkillBundleFiles(skillDir)
      assert.deepEqual(
        collected.map((f) => f.path),
        [
          'assets/template.txt',
          'evals/evals.json',
          'references/guide.md',
          'references/sub/checklist.md',
          'scripts/helper.py',
        ],
      )

      // 端到端校验 preparePlatformSkill 对 curated 技能加载 bundle 且不包含 LICENSE / SKILL.md
      const syntheticDef = {
        ...PLATFORM_CURATED_SKILL_DEFS[0],
        slug: 'demo-curated',
      }
      const prepared = preparePlatformSkill(syntheticDef, DEFAULT_BASELINE_SKILLS_DIR, tmpDir)
      assert.equal(prepared.ok, true, `synthetic curated prepare failed: ${JSON.stringify(prepared)}`)
      if (prepared.ok) {
        assert.ok(prepared.rawBundle)
        assert.deepEqual(Object.keys(prepared.rawBundle).sort(), [
          'assets/template.txt',
          'evals/evals.json',
          'references/guide.md',
          'references/sub/checklist.md',
          'scripts/helper.py',
        ])
        assert.equal('LICENSE' in prepared.rawBundle, false)
        assert.equal('SKILL.md' in prepared.rawBundle, false)
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('resolveDefaultBaselineSkillsDir 兼容单文件 dist/master.mjs 打包布局', () => {
    const repoRoot = path.resolve(DEFAULT_BASELINE_SKILLS_DIR, '../../../../..')
    const bundledMasterUrl = pathToFileURL(path.join(repoRoot, 'dist', 'master.mjs')).href
    const resolved = resolveDefaultBaselineSkillsDir(bundledMasterUrl, '/tmp')
    assert.equal(resolved, DEFAULT_BASELINE_SKILLS_DIR)
    assert.equal(existsSync(path.join(resolved, 'office-suite', 'SKILL.md')), true)
  })

  test('resolveDefaultCuratedSkillsDir 兼容源码路径与单文件 dist/master.mjs 打包布局', () => {
    // 1. 隔离模拟仓库布局验证源码路径、dist/master.mjs 与 cwd 回退均命中
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'oc-curated-dir-test-'))
    try {
      const expectedDir = path.join(tmpRepo, 'packages', 'commercial', 'marketplace-catalog', 'skills')
      mkdirSync(path.join(expectedDir, 'marketing-copywriting'), { recursive: true })
      writeFileSync(path.join(expectedDir, 'marketing-copywriting', 'SKILL.md'), '---\nname: marketing-copywriting\n---\nBody\n')

      const srcModuleUrl = pathToFileURL(
        path.join(tmpRepo, 'packages', 'commercial', 'src', 'marketplace', 'seedPlatformSkills.ts'),
      ).href
      const bundledMasterUrl = pathToFileURL(path.join(tmpRepo, 'dist', 'master.mjs')).href

      assert.equal(resolveDefaultCuratedSkillsDir(srcModuleUrl, '/tmp'), expectedDir)
      assert.equal(resolveDefaultCuratedSkillsDir(bundledMasterUrl, '/tmp'), expectedDir)
      assert.equal(
        resolveDefaultCuratedSkillsDir(pathToFileURL('/nonexistent/bin/app.mjs').href, tmpRepo),
        expectedDir,
      )
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true })
    }

    // 2. 真实仓库路径验证（src 与 dist/master.mjs 均解析至 DEFAULT_CURATED_SKILLS_DIR）
    const repoRoot = path.resolve(DEFAULT_CURATED_SKILLS_DIR, '../../../..')
    const srcModuleUrl = pathToFileURL(
      path.join(repoRoot, 'packages', 'commercial', 'src', 'marketplace', 'seedPlatformSkills.ts'),
    ).href
    const bundledMasterUrl = pathToFileURL(path.join(repoRoot, 'dist', 'master.mjs')).href
    assert.equal(resolveDefaultCuratedSkillsDir(srcModuleUrl, '/tmp'), DEFAULT_CURATED_SKILLS_DIR)
    assert.equal(resolveDefaultCuratedSkillsDir(bundledMasterUrl, '/tmp'), DEFAULT_CURATED_SKILLS_DIR)
    assert.equal(existsSync(path.join(DEFAULT_CURATED_SKILLS_DIR, 'marketing-copywriting', 'SKILL.md')), true)
  })
})

describe('seedPlatformSkills — 幂等编排与隔离保护', () => {
  test('换主时排净当前技能，不在原槽开始后续技能，也不返回整批成功', async () => {
    const controller = new AbortController()
    const events: string[] = []
    const defs = PLATFORM_OFFICIAL_SKILL_DEFS.slice(0, 2)
    await assert.rejects(
      seedPlatformSkills({
        ownerUserId: 1, defs, signal: controller.signal,
        publishSkillVersion: async ({ slug }) => {
          events.push('publish:' + slug)
          controller.abort()
          return { versionId: '1' }
        },
        approvePlatformVersion: async slug => { events.push('approve:' + slug) },
        setListingFeaturedRank: async slug => { events.push('rank:' + slug) },
      }),
      { name: 'AbortError' },
    )
    assert.deepEqual(events, ['publish:', 'approve:', 'rank:'].map(s => s + defs[0]!.slug))
  })

  test('首次运行全量 48 个 publish + approve(skill) + setListingFeaturedRank；二次重复运行干净 noop', async () => {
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
    assert.equal(first.seeded.length, 48)
    assert.equal(first.skipped.length, 0)
    assert.deepEqual(first.errors, [])
    assert.equal(approved.length, 48)
    assert.equal(ranked.size, 48)
    assert.equal(ranked.get('office-suite'), 1)
    assert.equal(ranked.get('manage-taskboard'), 26)
    assert.equal(ranked.get('marketing-copywriting'), 27)
    assert.equal(ranked.get('mermaid-diagram'), 48)

    // 二次重跑：所有 48 项走 DUPLICATE_VERSION → 幂等 approve + rank，归入 skipped，0 错误
    approved.length = 0
    const second = await seedPlatformSkills(mockDeps)
    assert.equal(second.ownerUserId, 1)
    assert.equal(second.seeded.length, 0)
    assert.equal(second.skipped.length, 48)
    assert.deepEqual(second.errors, [])
    assert.equal(approved.length, 48)
    assert.equal(ranked.size, 48)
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
  test('listApprovedForSearch 与 getListingDetail 仅对平台官方技能（含 curated）标出 official: true', async () => {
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
      {
        id: '104',
        slug: 'marketing-copywriting',
        kind: 'skill',
        plugin_type: null,
        name: '营销文案撰写',
        description: '精选外部开源技能',
        tags: ['营销文案'],
        artifact_hash: '1'.repeat(64),
        embedding_hash: '2'.repeat(64),
        benchmark: null,
        install_count: '3',
        category: 'design-creative',
        use_cases: ['撰写高转化落地页文案'],
        featured_rank: 27,
        usage30d: '4',
        users30d: '2',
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
        'marketing-copywriting',
        {
          slug: 'marketing-copywriting',
          kind: 'skill',
          plugin_type: null,
          state: 'active',
          owner_user_id: '1',
          version: '1.0.0',
          vid: '104',
          name: '营销文案撰写',
          description: '精选外部开源技能',
          tags: ['营销文案'],
          artifact_hash: '1'.repeat(64),
          raw_artifact: '---\nname: marketing-copywriting\n---\nbody\n',
          raw_skill_md: '---\nname: marketing-copywriting\n---\nbody\n',
          manifest: null,
          risk_flags: [],
          review_source: 'platform',
          raw_bundle: null,
          benchmark: null,
          install_count: '3',
          category: 'design-creative',
          use_cases: ['撰写高转化落地页文案'],
          outcome_examples: ['输入产品定位 → 输出落地页文案'],
          human_md: '## 能力简介',
          featured_rank: 27,
          usage30d: '4',
          users30d: '2',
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
      assert.equal(bySlug.get('marketing-copywriting')?.official, true)
      assert.equal(bySlug.get('marketing-copywriting')?.featuredRank, 27)
      assert.equal(bySlug.get('document-writing')?.official, undefined)
      assert.equal(bySlug.get('community-skill')?.official, undefined)

      const officialDetail = await getListingDetail('office-suite')
      assert.equal(officialDetail?.official, true)
      assert.equal(officialDetail?.featuredRank, 1)
      assert.equal(officialDetail?.category, 'office-docs')

      const curatedDetail = await getListingDetail('marketing-copywriting')
      assert.equal(curatedDetail?.official, true)
      assert.equal(curatedDetail?.featuredRank, 27)
      assert.equal(curatedDetail?.category, 'design-creative')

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
    const source = ts.createSourceFile('internalProxyBootstrap.ts', bootstrapSource, ts.ScriptTarget.Latest, true)
    const calls: ts.CallExpression[] = []
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText() === 'seedPlatformSkills') calls.push(node)
      ts.forEachChild(node, visit)
    }
    visit(source)
    assert.equal(calls.length, 1, 'expected exactly one actual seed call')
    let callback: ts.Node = calls[0]!
    while (callback.parent && !ts.isArrowFunction(callback)) callback = callback.parent
    assert.ok(ts.isArrowFunction(callback) && ts.isCallExpression(callback.parent))
    const registration = callback.parent
    assert.equal(registration.expression.getText(), 'deps.setSeedPlatformAgentsForLeadership')
    assert.equal(registration.arguments[0], callback)
    const branch = registration.parent.parent
    assert.ok(ts.isBlock(branch) && ts.isIfStatement(branch.parent))
    assert.equal(branch.parent.thenStatement, branch)
    assert.match(branch.parent.expression.getText(), /^deps\.runtimeChannel\s*===\s*['"]v5['"]$/)
  })
})
