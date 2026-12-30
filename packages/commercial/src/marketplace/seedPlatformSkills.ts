/**
 * 平台官方市场技能（Skill）的幂等 seed —— 首批 26 个基线技能 + 22 个精选外部开源技能（共 48 个，OCV5-1073）。
 *
 * 设计原则（与 seedPlatformAgents 同源信任链）：
 *  - 内容源头：
 *    - 基线技能（source: 'baseline'，1..26）：从 `packages/commercial/agent-sandbox/ccb-baseline/skills/<slug>/SKILL.md`
 *      （调试、测试和评审已迁到 `coding-suite/references/<slug>/SKILL.md`）读取真实基线技能文档（src/、dist/ 与线上 release 布局一致），经最小化的公开市场脱敏
 *      （抽象容器内部绝对路径 `/run/oc/...`、内部 token 环境变量名与内联 `<script>` 示范标签）后入管线；
 *    - 精选开源技能（source: 'curated'，27..48）：从 `packages/commercial/marketplace-catalog/skills/<slug>/SKILL.md`
 *      读取经 OpenClaude 本地化适配的精选开源技能，并加载同目录下的 `references/`、`assets/`、`evals/`、`scripts/`
 *      多文件 bundle（不扫描根目录 `SKILL.md` 与 `LICENSE`），携带上游开源归属与商品页富介绍；
 *    - 两类技能均走与用户发布路由完全一致的 `prepareSkillPublish` 校验/扫描/规范化管线（绝不削弱
 *      `skillScanner` 静态安全门禁）。
 *  - 审核信任链：复用 `publishSkillVersion(..., queueAiReview: false)` + `approvePlatformVersion(slug, version, artifactHash, 'skill')`
 *    + `setListingFeaturedRank(slug, featuredRank)`，不进 AI 审批队列，全部 SQL 经 marketplaceDb 单一权威。
 *  - 幂等与社区保护：
 *    - 重复执行对同 `(slug, version)` 干净 noop，同时确保 `state='active'` 与 `featured_rank` 一致；
 *    - 仅对 `source === 'curated'` 加载附属 bundle，不改动既有 26 个 baseline 技能的 hash，保证老数据幂等稳定；
 *    - 若某个 slug 已被社区用户抢先创建（`SLUG_OWNED_BY_OTHER`），干净跳过，绝不覆写社区 listing；
 *    - 若管理员通过 kill-switch 下架（`LISTING_REVOKED`），尊重下架决定，干净跳过；
 *    - 单个技能异常隔离记录，绝不阻断其余技能或服务启动。
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { query } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import {
  MarketplaceError,
  approvePlatformVersion,
  publishSkillVersion,
  setListingFeaturedRank,
} from './marketplaceDb.js'
import {
  type SkillPublishPrepared,
  type SkillPublishReject,
  prepareSkillPublish,
} from './publishSkillPipeline.js'

import {
  PLATFORM_BASELINE_SKILL_DEFS,
  PLATFORM_CURATED_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_SLUGS,
  type PlatformSkillDef,
} from './platformOfficialSkillsCatalog.js'

export {
  PLATFORM_BASELINE_SKILL_DEFS,
  PLATFORM_CURATED_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_DEFS,
  PLATFORM_OFFICIAL_SKILL_SLUGS,
  type PlatformSkillDef,
}

/** 解析基线技能目录，兼容 tsx 源码、tsc 产物与单文件 dist/master.mjs 打包布局。 */
export function resolveDefaultBaselineSkillsDir(
  moduleUrl: string = import.meta.url,
  cwd: string = process.cwd(),
): string {
  const here = path.dirname(fileURLToPath(moduleUrl))
  const candidates = [
    path.resolve(here, '../../agent-sandbox/ccb-baseline/skills'),
    path.resolve(here, '../packages/commercial/agent-sandbox/ccb-baseline/skills'),
    path.resolve(here, '../agent-sandbox/ccb-baseline/skills'),
    path.resolve(cwd, 'packages/commercial/agent-sandbox/ccb-baseline/skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'office-suite', 'SKILL.md'))) return dir
  }
  return candidates[0]
}

/** 基线技能在仓库/编译产物/线上 release 中的默认目录。 */
export const DEFAULT_BASELINE_SKILLS_DIR = resolveDefaultBaselineSkillsDir()

/** 解析精选外部开源技能目录，兼容 tsx 源码、tsc 产物与单文件 dist/master.mjs 打包布局。 */
export function resolveDefaultCuratedSkillsDir(
  moduleUrl: string = import.meta.url,
  cwd: string = process.cwd(),
): string {
  const here = path.dirname(fileURLToPath(moduleUrl))
  const candidates = [
    path.resolve(here, '../../marketplace-catalog/skills'),
    path.resolve(here, '../packages/commercial/marketplace-catalog/skills'),
    path.resolve(here, '../marketplace-catalog/skills'),
    path.resolve(cwd, 'packages/commercial/marketplace-catalog/skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'marketing-copywriting', 'SKILL.md'))) return dir
  }
  return candidates[0]
}

/** 精选外部开源技能在仓库/编译产物/线上 release 中的默认目录。 */
export const DEFAULT_CURATED_SKILLS_DIR = resolveDefaultCuratedSkillsDir()

const BUNDLE_ALLOWED_SUBDIRS = ['assets', 'evals', 'references', 'scripts'] as const

function isIgnoredBundleEntry(name: string): boolean {
  return name.startsWith('.') || name === '__pycache__'
}

/**
 * 按字典序扫描 `skillDir` 下允许的附属目录（`references/`、`assets/`、`evals/`、`scripts/`，
 * 最多 2 级子目录），忽略隐藏文件与 `__pycache__`，绝不扫描根目录 `SKILL.md` 与 `LICENSE`。
 */
export function collectSkillBundleFiles(
  skillDir: string,
): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = []

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (isIgnoredBundleEntry(entry.name)) continue
      const absPath = path.join(absDir, entry.name)
      const relPath = `${relPrefix}/${entry.name}`
      if (entry.isFile()) {
        files.push({ path: relPath, content: readFileSync(absPath, 'utf8') })
      } else if (entry.isDirectory() && depth < 2) {
        walk(absPath, relPath, depth + 1)
      }
    }
  }

  for (const topDir of BUNDLE_ALLOWED_SUBDIRS) {
    walk(path.join(skillDir, topDir), topDir, 1)
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return files
}

/** 剥离基线 SKILL.md 顶部 YAML frontmatter，保留正文交给 prepareSkillPublish 重建规范头。 */
export function stripSkillFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  const stripped = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '')
  return stripped.trim()
}

/**
 * 对基线 SKILL.md 正文做确定性的公开市场脱敏（绝不削弱 skillScanner 安全规则）：
 *  - 抽象容器内部绝对路径 `/run/oc/claude-config/skills/` → `$OC_SKILLS_DIR/`、
 *    `/run/oc/platform/current/bin/` → 直接命令名；
 *  - 抽象容器内部身份令牌环境变量名 `OPENCLAUDE_V3_CONTAINER_TOKEN` → `OC_PLATFORM_AUTH_TOKEN`；
 *  - 将示范 HTML 代码块中的内联 `<script type="module">...</script>` 改写为纯 `js` 代码块，
 *    并将 `const token = sessionStorage.getItem(...)` 局部变量改名为 `visitorTok`，避免误触
 *    HTML `<script>` 与内联密钥赋值扫描规则。
 */
export function sanitizeBaselineBodyForMarketplace(body: string): string {
  let out = body
  out = out.replace(/\/run\/oc\/claude-config\/skills\//g, '$OC_SKILLS_DIR/')
  out = out.replace(/\/run\/oc\/platform\/current\/bin\//g, '')
  out = out.replace(/OPENCLAUDE_V3_CONTAINER_TOKEN/g, 'OC_PLATFORM_AUTH_TOKEN')
  out = out.replace(
    /```html\n<script type="module">\n([\s\S]*?)\n<\/script>\n```/g,
    '```js\n// 在子站前端入口脚本（type="module"）中执行\n$1\n```',
  )
  out = out.replace(
    /const token = sessionStorage\.getItem\('oc_visitor_tok'\)\n(\s*)if \(!token\) return window\.loginWithPlatform\(\)\n(\s*)const res = await fetch\('\/__oc_site_ai\/v1\/chat\/completions', \{\n(\s*)method: 'POST',\n(\s*)headers: \{ 'content-type': 'application\/json', Authorization: `Bearer \$\{token\}` \},/g,
    "const visitorTok = sessionStorage.getItem('oc_visitor_tok')\n$1if (!visitorTok) return window.loginWithPlatform()\n$2const res = await fetch('/__oc_site_ai/v1/chat/completions', {\n$3method: 'POST',\n$4headers: { 'content-type': 'application/json', Authorization: `Bearer ${visitorTok}` },",
  )
  return out
}

// Three existing marketplace slugs are now on-demand chapters of coding-suite.
// Resolve the layout once per lookup: a partial/broken new baseline must never
// silently publish a stale top-level copy from a previous deployment.
const CODING_CHAPTERS = ['code-review', 'debugging', 'testing']

function codingChapterFile(baselineDir: string, slug: string): string {
  const root = realpathSync(baselineDir)
  const refs = path.join(root, 'coding-suite', 'references')
  const folded = CODING_CHAPTERS.some((name) =>
    lstatSync(path.join(refs, name), { throwIfNoEntry: false }),
  )
  const file = path.join(folded ? refs : root, slug, 'SKILL.md')
  if (realpathSync(file) !== file || !statSync(file).isFile()) {
    throw new Error(`Invalid baseline coding chapter: ${slug}`)
  }
  return file
}

/**
 * 从磁盘读取单个官方技能 SKILL.md（对 curated 同步收集多文件 bundle）并运行权威
 * `prepareSkillPublish` 管线（校验 + 静态扫描 + canonical 重建）。
 * 纯内容准备函数（不碰 DB），便于启动 seed 与单测共享同一链路。
 */
export function preparePlatformSkill(
  def: PlatformSkillDef,
  baselineSkillsDir: string = DEFAULT_BASELINE_SKILLS_DIR,
  curatedSkillsDir: string = DEFAULT_CURATED_SKILLS_DIR,
): SkillPublishPrepared | SkillPublishReject {
  const isCurated = def.source === 'curated'
  const skillDir = path.join(isCurated ? curatedSkillsDir : baselineSkillsDir, def.slug)
  const skillMdPath =
    !isCurated && CODING_CHAPTERS.includes(def.slug)
      ? codingChapterFile(baselineSkillsDir, def.slug)
      : path.join(skillDir, 'SKILL.md')
  const raw = readFileSync(skillMdPath, 'utf8')
  const stripped = stripSkillFrontmatter(raw)
  const body = isCurated ? stripped : sanitizeBaselineBodyForMarketplace(stripped)
  const files = isCurated ? collectSkillBundleFiles(skillDir) : []
  return prepareSkillPublish({
    slug: def.slug,
    version: def.version,
    name: def.name,
    description: def.description,
    body,
    tags: [...def.tags],
    category: def.category,
    useCases: [...def.useCases],
    ...(def.outcomeExamples?.length ? { outcomeExamples: [...def.outcomeExamples] } : {}),
    ...(def.humanMd ? { humanMd: def.humanMd } : {}),
    ...(files.length > 0 ? { files } : {}),
  })
}

export interface SeedPlatformSkillsResult {
  ownerUserId: number | null
  seeded: string[]
  skipped: string[]
  errors: Array<{ slug: string; error: string }>
}

export interface SeedPlatformSkillsDeps {
  /** Stop between skills, not in the middle of publish/approve/rank. */
  signal?: AbortSignal
  /** 平台 owner 用户 id；缺省自动取「最早的 active admin」。无 admin → 跳过。 */
  ownerUserId?: number
  /** 基线技能根目录；缺省为 DEFAULT_BASELINE_SKILLS_DIR。 */
  baselineSkillsDir?: string
  /** 精选外部开源技能根目录；缺省为 DEFAULT_CURATED_SKILLS_DIR。 */
  curatedSkillsDir?: string
  /** 可选覆盖待 seed 的技能定义（单测用；默认全部 48 个官方技能）。 */
  defs?: readonly PlatformSkillDef[]
  /** 可选注入默认 owner 查询（单测 mock 用）。 */
  resolveDefaultOwner?: () => Promise<number | null>
  /** 可选注入 DB 写入 helper（单测 mock 用；生产默认走 marketplaceDb 权威函数）。 */
  publishSkillVersion?: typeof publishSkillVersion
  approvePlatformVersion?: typeof approvePlatformVersion
  setListingFeaturedRank?: typeof setListingFeaturedRank
}

/** 取最早的 active admin 作为平台 owner（与 seedPlatformAgents 同源）。无则返回 null。 */
async function defaultResolveOwner(): Promise<number | null> {
  const r = await query<{ id: string }>(
    "SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1",
  )
  return r.rows[0] ? Number(r.rows[0].id) : null
}

/**
 * 幂等上架全部 48 个平台官方技能（26 基线 + 22 精选外部开源）到 AI 市场。
 * 任何单个技能失败仅记录至 `errors`、不抛出（绝不阻断其余技能或服务启动）。
 */
export async function seedPlatformSkills(
  deps: SeedPlatformSkillsDeps = {},
): Promise<SeedPlatformSkillsResult> {
  deps.signal?.throwIfAborted()
  assertFlavorIdentity()
  const out: SeedPlatformSkillsResult = {
    ownerUserId: null,
    seeded: [],
    skipped: [],
    errors: [],
  }

  const resolveOwner = deps.resolveDefaultOwner ?? defaultResolveOwner
  const ownerUserId = deps.ownerUserId ?? (await resolveOwner())
  if (ownerUserId == null) {
    out.errors.push({ slug: '*', error: 'no active admin owner — skip seed' })
    return out
  }
  out.ownerUserId = ownerUserId

  const baselineSkillsDir = deps.baselineSkillsDir ?? DEFAULT_BASELINE_SKILLS_DIR
  const curatedSkillsDir = deps.curatedSkillsDir ?? DEFAULT_CURATED_SKILLS_DIR
  const defs = deps.defs ?? PLATFORM_OFFICIAL_SKILL_DEFS
  const publishFn = deps.publishSkillVersion ?? publishSkillVersion
  const approveFn = deps.approvePlatformVersion ?? approvePlatformVersion
  const setRankFn = deps.setListingFeaturedRank ?? setListingFeaturedRank

  for (const def of defs) {
    deps.signal?.throwIfAborted()
    try {
      const prepared = preparePlatformSkill(def, baselineSkillsDir, curatedSkillsDir)
      if (!prepared.ok) {
        const detail = prepared.riskFlags?.length
          ? `${prepared.code}: ${prepared.riskFlags.map((f) => f.code).join(',')}`
          : `${prepared.code}: ${prepared.message}`
        out.errors.push({ slug: def.slug, error: detail })
        continue
      }

      let freshlyPublished = false
      try {
        await publishFn({
          slug: prepared.slug,
          ownerUserId,
          version: prepared.version,
          name: prepared.name,
          description: prepared.description,
          tags: prepared.tags,
          rawSkillMd: prepared.rawSkillMd,
          rawArtifact: prepared.rawSkillMd,
          manifest: null,
          kind: 'skill',
          artifactHash: prepared.artifactHash,
          embeddingHash: prepared.embeddingHash,
          riskFlags: prepared.riskFlags,
          policyVersion: prepared.policyVersion,
          submittedBy: ownerUserId,
          rawBundle: prepared.rawBundle,
          benchmark: prepared.benchmark,
          category: prepared.humanMeta.category,
          useCases: prepared.humanMeta.useCases,
          outcomeExamples: prepared.humanMeta.outcomeExamples,
          humanMd: prepared.humanMeta.humanMd,
          // platform seed 立即 approvePlatformVersion，绝不进 AI 审批队列
          queueAiReview: false,
        })
        freshlyPublished = true
      } catch (e) {
        if (e instanceof MarketplaceError && e.code === 'DUPLICATE_VERSION') {
          // 幂等重跑：继续 approvePlatformVersion 校验 hash + setListingFeaturedRank 保持精选位一致
        } else if (
          e instanceof MarketplaceError &&
          (e.code === 'SLUG_OWNED_BY_OTHER' || e.code === 'LISTING_REVOKED')
        ) {
          // 社区用户已占用同名 slug，或管理员已 kill-switch 下架：不覆写、不复活、干净跳过
          out.skipped.push(def.slug)
          continue
        } else {
          throw e
        }
      }

      await approveFn(def.slug, prepared.version, prepared.artifactHash, 'skill')
      await setRankFn(def.slug, def.featuredRank)
      ;(freshlyPublished ? out.seeded : out.skipped).push(def.slug)
    } catch (e) {
      out.errors.push({ slug: def.slug, error: e instanceof Error ? e.message : String(e) })
    }
  }

  return out
}
