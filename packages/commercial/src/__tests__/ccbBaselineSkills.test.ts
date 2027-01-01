/**
 * Guards the strict baseline-mount invariant: resolveCcbBaselineMounts() rejects
 * any skills/ dir that doesn't EXACTLY match V3_CCB_BASELINE_SKILL_NAMES, so a
 * shipped skill missing from the manifest (or vice-versa) fail-closes container
 * provisioning. This test catches that drift at build time (it bit M-market:
 * adding skills/market/ without listing it in the manifest).
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/ccbBaselineSkills.test.ts
 */
import * as assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { formatPluginManifestErrors, parsePluginManifest } from '@openclaude/protocol'
import { parseSkillEvalsJson } from '@openclaude/storage'

import { V3_CCB_BASELINE_SKILL_NAMES } from '../agent-sandbox/v3supervisor.js'
import { scanSkillArtifact } from '../marketplace/skillScanner.js'

const SITE_GUIDE_MAX_LINES = 768
const MEDIA_GUIDE_MAX_BYTES = 32 * 1024
const here = dirname(fileURLToPath(import.meta.url))
const skillsDir = join(here, '..', '..', 'agent-sandbox', 'ccb-baseline', 'skills')
const platformBinDir = join(here, '..', '..', 'agent-sandbox', 'platform-runtime', 'bin')
const entrypointTs = join(here, '..', '..', 'agent-sandbox', 'platform-runtime', 'entrypoint', 'entrypoint.ts')

/** entrypoint 在容器启动时链进 ~/.local/bin 与 /usr/local/bin 的平台 CLI（login shell 会重置 PATH，不在这里就找不到）。 */
function platformLinkedClis(): string[] {
  const m = /const PLATFORM_LINKED_CLIS = \[([\s\S]*?)\] as const/.exec(readFileSync(entrypointTs, 'utf8'))
  assert.ok(m, 'PLATFORM_LINKED_CLIS not found in entrypoint.ts')
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
}

describe('ccb-baseline skills ↔ manifest', () => {
  it('the shipped skills/ dir matches V3_CCB_BASELINE_SKILL_NAMES exactly', () => {
    const onDisk = readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
    const manifest = [...V3_CCB_BASELINE_SKILL_NAMES].sort()
    assert.deepEqual(
      onDisk,
      manifest,
      `baseline skills dir must match the manifest exactly (provisioning fail-closes otherwise).\n on-disk: ${onDisk.join(', ')}\n manifest: ${manifest.join(', ')}`,
    )
  })

  it('every skill dir contains SKILL.md plus only allowed extras (plugin.json, evals/, references/, scripts/)', () => {
    const allowed = new Set(['SKILL.md', 'plugin.json', 'evals', 'references', 'scripts'])
    for (const name of V3_CCB_BASELINE_SKILL_NAMES) {
      const entries = readdirSync(join(skillsDir, name)).sort()
      assert.ok(entries.includes('SKILL.md'), `skill ${name} missing SKILL.md`)
      for (const entry of entries) {
        assert.ok(
          allowed.has(entry),
          `skill ${name} has undeclared entry ${entry}; allowed: SKILL.md, plugin.json, evals/, references/, scripts/`,
        )
      }
      if (entries.includes('evals')) {
        const evalEntries = readdirSync(join(skillsDir, name, 'evals'))
        assert.deepEqual(
          evalEntries,
          ['evals.json'],
          `skill ${name}/evals must contain exactly evals.json`,
        )
      }
    }
  })

  it('every shipped plugin.json is a valid openclaude-plugin/1 manifest whose files exist (OCV5-383)', () => {
    let seen = 0
    for (const name of V3_CCB_BASELINE_SKILL_NAMES) {
      const manifestPath = join(skillsDir, name, 'plugin.json')
      if (!existsSync(manifestPath)) continue
      seen += 1
      assert.ok(statSync(manifestPath).size <= 64 * 1024, `skill ${name}/plugin.json is larger than 64KB`)
      const parsed = parsePluginManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
      assert.ok(parsed.ok, `skill ${name}/plugin.json invalid:\n${parsed.ok ? '' : formatPluginManifestErrors(parsed.errors)}`)
      if (!parsed.ok) continue
      const m = parsed.manifest
      assert.equal(m.name, name, `plugin.json name must equal its directory (${name}); the container launcher looks it up by directory`)
      for (const s of m.components.skills) assert.ok(existsSync(join(skillsDir, name, s.path)), `${name}: skills path ${s.path} missing`)
      for (const b of m.components.bin) {
        assert.ok(existsSync(join(skillsDir, name, b.entry)), `${name}: bin ${b.name} entry ${b.entry} missing`)
        // 每个 bin 都要有平台 shim（platform-runtime/bin/<name>.sh → PATH 上的 <name>），且经 plugin-exec 启动。
        const shim = join(platformBinDir, `${b.name}.sh`)
        assert.ok(existsSync(shim), `${name}: bin ${b.name} has no platform shim ${shim}`)
        assert.match(readFileSync(shim, 'utf8'), new RegExp(`plugin-exec" ${name} ${b.name} "\\$@"`))
        // 只放进 bundle 不够：Agent 的 Bash 是 login shell，PATH 里没有 bundle/bin（OCV5-383 上线验收发现 ths: command not found）。
        assert.ok(platformLinkedClis().includes(b.name), `${name}: bin ${b.name} must be listed in entrypoint PLATFORM_LINKED_CLIS so the Agent's shell can find it`)
      }
      for (const d of m.components.data) assert.ok(existsSync(join(skillsDir, name, d.path)), `${name}: data ${d.path} missing`)
    }
    assert.ok(seen >= 1, 'expected at least one baseline plugin (ths)')
  })

  it('every shipped evals.json parses under the platform schema (bad JSON fail-closes provisioning review)', () => {
    for (const name of V3_CCB_BASELINE_SKILL_NAMES) {
      const evalsPath = join(skillsDir, name, 'evals', 'evals.json')
      let raw: string
      try {
        raw = readFileSync(evalsPath, 'utf8')
      } catch {
        continue // 无 evals 是合法形态
      }
      const parsed = parseSkillEvalsJson(raw)
      assert.ok(
        parsed.ok,
        `skill ${name} evals.json invalid: ${parsed.ok ? '' : parsed.errors.join('; ')}`,
      )
    }
  })

  it('includes the market skill (AI marketplace ops)', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('market'))
  })

  it('closes PDF/PPTX/XLSX delivery with artifact-backed QA and the real slides flag', () => {
    const pdf = readFileSync(join(skillsDir, 'office-pdf', 'SKILL.md'), 'utf8')
    const slides = readFileSync(join(skillsDir, 'research-slides', 'SKILL.md'), 'utf8')
    const spreadsheet = readFileSync(join(skillsDir, 'office-spreadsheet', 'SKILL.md'), 'utf8')
    const suite = readFileSync(join(skillsDir, 'office-suite', 'SKILL.md'), 'utf8')
    for (const body of [pdf, slides, spreadsheet, suite]) {
      assert.match(body, /oc-artifact-qa inspect/)
    }
    assert.match(slides, /oc-slides --deck/)
    assert.match(suite, /oc-slides --deck/)
    assert.doesNotMatch(suite, /oc-slides --spec/)
    assert.match(pdf, /wqy-zenhei\.ttc/)
    assert.match(pdf, /subfontIndex=0/)
    assert.doesNotMatch(pdf, /TTFont\([^\n]*NotoSansCJK-Regular\.ttc/)
  })

  it('routes ordinary video requests to durable H3 instead of the MiniMax Token Plan', () => {
    const body = readFileSync(join(skillsDir, 'minimax-media', 'SKILL.md'), 'utf8')
    assert.match(body, /For ordinary video requests, use `oc-h3`/)
    assert.ok(body.indexOf('try `oc-muse video`') < body.indexOf('use `oc-h3`'), 'Muse comes before H3 (OCV5-572)')
    assert.match(body, /oc-h3 generate/)
    assert.match(body, /one 5, 10, or 15 second shot/)
    assert.match(body, /oc-video create/)
    assert.match(body, /Only use `mmx video` when the user explicitly requests Hailuo/)
    assert.doesNotMatch(body, /### Video\s+Submit only:\s+```bash\s+mmx video generate/)
  })

  it('ships manage-taskboard with identifier / claim / done iron rules', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('manage-taskboard'))
    const body = readFileSync(join(skillsDir, 'manage-taskboard', 'SKILL.md'), 'utf8')
    assert.match(body, /identifier/)
    assert.match(body, /绝不自己拼/)
    assert.match(body, /backlog/)
    assert.match(body, /claim/)
    assert.match(body, /done/)
    assert.match(body, /oc-task/)
    assert.match(body, /task_create/)
    assert.doesNotMatch(body, /OCV5-\$\{/)
  })

  it('ships the connector authoring workflow with its authority and safety gates', () => {
    assert.ok(
      (V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('connector-authoring'),
    )
    const body = readFileSync(join(skillsDir, 'connector-authoring', 'SKILL.md'), 'utf8')
    assert.match(body, /oc-market plugin examples/)
    assert.match(body, /plugin-blueprint-v1/)
    assert.match(body, /oc-market plugin prepare --file/)
    assert.match(body, /validationHash/)
    assert.match(body, /publishCommand/)
    assert.doesNotMatch(body, /--security-decision-file/)
    assert.match(body, /不得[^。]*真实密码/)
    assert.match(body, /只向用户确认一次/)
  })

  it('ships muse-media as a platform skill that calls oc-muse', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('muse-media'))
    const body = readFileSync(join(skillsDir, 'muse-media', 'SKILL.md'), 'utf8')
    assert.match(body, /oc-muse/)
    assert.doesNotMatch(body, /--image-role/)
  })

  it('ships ssh with baked-in OpenSSH, host channel, and no private-key leakage', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('ssh'))
    const body = readFileSync(join(skillsDir, 'ssh', 'SKILL.md'), 'utf8')
    const dockerfile = readFileSync(
      join(here, '..', '..', 'agent-sandbox', 'Dockerfile.openclaude-runtime'),
      'utf8',
    )
    assert.match(body, /\/usr\/bin\/ssh/)
    assert.match(body, /ssh-keygen/)
    assert.match(body, /host hostname/)
    assert.match(body, /不要写成 `host cmd/)
    assert.match(body, /永远不要在回复里打印私钥内容/)
    assert.match(body, /不要 `apt install openssh-client`/)
    assert.match(dockerfile, /openssh-client/)
    assert.match(dockerfile, /\/usr\/bin\/ssh-keygen/)
  })

  it('ships site-publishing skill calling oc-site and covering Supabase RLS safety', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('site-publishing'))
    const body = readFileSync(join(skillsDir, 'site-publishing', 'SKILL.md'), 'utf8')
    assert.ok(body.split('\n').length <= SITE_GUIDE_MAX_LINES, 'site-publishing/SKILL.md exceeds the site guide line budget')
    assert.match(body, /oc-site publish/)
    assert.match(body, /oc-site audit/)
    assert.match(body, /site_visual_qa\.py/)
    assert.match(body, /service_role/)
    assert.match(body, /ROW LEVEL SECURITY/i)
    assert.match(body, /site-design-craft/)
  })

  it('ships site-design-craft with DESIGN.md contract, 6 archetypes, China zero-Google-Fonts rule, QA rubric, evals, and dual-viewport QA (OCV5-960 / OCV5-973)', () => {
    assert.ok((V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('site-design-craft'))
    const craftDir = join(skillsDir, 'site-design-craft')
    assert.equal(existsSync(join(craftDir, 'assets')), false, 'top-level assets/ dir is forbidden in baseline skills')
    const body = readFileSync(join(craftDir, 'SKILL.md'), 'utf8')
    assert.ok(body.split('\n').length <= SITE_GUIDE_MAX_LINES, 'site-design-craft/SKILL.md exceeds the site guide line budget')
    assert.match(body, /name:\s*site-design-craft/)
    assert.match(body, /DESIGN\.md/)
    assert.match(body, /oc-browser/)
    assert.match(body, /1440×900/)
    assert.match(body, /390×844/)
    assert.match(body, /严禁外链\s*`fonts\.googleapis\.com`/)
    assert.match(body, /不依赖、不硬绑 Google Stitch/)
    assert.match(body, /oc-site audit/)
    assert.match(body, /site_visual_qa\.py/)
    assert.match(body, /qa-rubric\.md/)
    assert.doesNotMatch(body, /<link[^>]+fonts\.googleapis\.com/i)

    for (const scriptName of [
      'site_visual_qa.py',
      '_qa_dom_probes.py',
      '_qa_playwright_runners.py',
      'design_recommend.py',
      'optimize_images.py',
      'scaffold_site.py',
      '_scaffold_blocks.py',
      'subset_cn_font.py',
    ]) {
      assert.ok(
        existsSync(join(craftDir, 'scripts', scriptName)),
        `site-design-craft missing scripts/${scriptName}`,
      )
    }

    for (const refName of [
      'archetypes.md',
      'design-md-template.md',
      'anti-slop-checklist.md',
      'cn-fonts-and-stitch.md',
      'golden-scaffold-and-retrofit.md',
      'qa-rubric.md',
      'domain-blueprints.md',
      'visual-assets-pipeline.md',
      'industries.json',
      'blueprints.json',
      'cn-font-presets.json',
      'palettes.csv',
    ]) {
      const refPath = join(craftDir, 'references', refName)
      assert.ok(existsSync(refPath), `site-design-craft missing references/${refName}`)
      const refBody = readFileSync(refPath, 'utf8')
      assert.doesNotMatch(refBody, /<link[^>]+fonts\.googleapis\.com/i)
    }

    assert.match(body, /oc-site scaffold new/)
    assert.match(body, /oc-site scaffold inspect/)
    assert.match(body, /oc-site scaffold retrofit/)
    assert.match(body, /oc-site font-subset/)
    assert.match(body, /--strategy in-place/)
    assert.match(body, /--strategy migrate/)
    assert.match(body, /SIL OFL 1\.1/)

    const checklist = readFileSync(join(craftDir, 'references', 'anti-slop-checklist.md'), 'utf8')
    assert.match(checklist, /oc-browser resize/)
    assert.match(checklist, /--filename=/)
    assert.doesNotMatch(checklist, /oc-browser viewport/)

    const evalsPath = join(craftDir, 'evals', 'evals.json')
    assert.ok(existsSync(evalsPath), 'site-design-craft missing evals/evals.json')
    const evalsRaw = readFileSync(evalsPath, 'utf8')
    assert.doesNotMatch(evalsRaw, /<link[^>]+fonts\.googleapis\.com/i)
    const parsedEvals = parseSkillEvalsJson(evalsRaw)
    assert.ok(
      parsedEvals.ok,
      `site-design-craft evals.json invalid: ${parsedEvals.ok ? '' : parsedEvals.errors.join('; ')}`,
    )
    if (parsedEvals.ok) {
      assert.deepEqual(
        parsedEvals.file.cases.map((c) => c.id),
        [
          'podcast-tool-landing',
          'llm-kv-cache-calculator',
          'team-topic-voting-board',
          'c1-personal-homepage',
          'c2-community-cafe',
          'c3-mac-screenshot-tool',
          'c4-hutong-photo-workshop',
          'c5-film-street-portfolio',
        ],
      )
      for (const c of parsedEvals.file.cases) {
        assert.equal(c.assertions.length, 5, `case ${c.id} should have 5 assertions`)
      }
    }

    const archetypes = readFileSync(join(craftDir, 'references', 'archetypes.md'), 'utf8')
    for (const title of [
      'Warm Editorial Atelier',
      'Swiss Precision Grid',
      'Obsidian Instrument Panel',
      'Museum Monograph',
      'Tactile Paper Utility',
      'Botanical / Craft Commerce',
    ]) {
      assert.ok(archetypes.includes(title), `archetypes.md missing ${title}`)
    }
  })

  it('locks OCV5-878 research paper QA loop contracts across baseline and codex skills', () => {
    const docWritingZh = readFileSync(join(skillsDir, 'document-writing', 'SKILL.md'), 'utf8')
    const docWritingEn = readFileSync(
      join(here, '..', '..', 'agent-sandbox', 'platform-runtime', 'codex-skills', 'document-writing', 'SKILL.md'),
      'utf8',
    )
    for (const body of [docWritingZh, docWritingEn]) {
      assert.match(body, /oc-docx convert .*--metrics metrics\.json/)
      assert.match(body, /\{\{metric:/)
      assert.match(body, /oc-docx check .*--expect-formulas/)
      assert.match(body, /oc-docx extract .*--latex/)
      assert.match(body, /--toc/)
      assert.match(body, /--section/)
      assert.match(body, /oc-docx diff --base/)
      assert.match(body, /--out-highlighted/)
      assert.match(body, /structure_conservation/)
      assert.match(body, /oc-stylecheck/)
      assert.match(body, /oc-docx scrub/)
      assert.match(body, /oc-docx inspect/)
      assert.match(body, /oc-artifact-qa deliver/)
    }

    const sciWriting = readFileSync(join(skillsDir, 'scientific-writing', 'SKILL.md'), 'utf8')
    assert.match(sciWriting, /A 级/)
    assert.match(sciWriting, /B 级/)
    assert.match(sciWriting, /verbatim quote/)
    assert.match(sciWriting, /metrics\.json/)
    assert.match(sciWriting, /\{\{metric:/)
    assert.match(sciWriting, /逻辑闭合/)
    assert.match(sciWriting, /价值兑现/)
    assert.match(sciWriting, /oc-stylecheck/)
    assert.match(sciWriting, /\[需核查\]/)
    assert.match(sciWriting, /oc-docx check/)

    const ocCite = readFileSync(join(skillsDir, 'oc-cite', 'SKILL.md'), 'utf8')
    assert.match(ocCite, /A 级/)
    assert.match(ocCite, /B 级/)
    assert.match(ocCite, /oc-ingest/)
    assert.match(ocCite, /oc-litrag/)
    assert.match(ocCite, /record\.title/)
    assert.match(ocCite, /张冠李戴/)

    const review = readFileSync(join(skillsDir, 'multi-model-review', 'SKILL.md'), 'utf8')
    assert.match(review, /oc-docx extract .*--latex/)
    assert.match(review, /oc-docx check/)
    assert.match(review, /oc-cite verify/)
    assert.match(review, /oc-stylecheck/)
    assert.match(review, /P0/)
    assert.match(review, /decision-ledger\.json/)
    assert.match(
      review,
      /oc-review ledger init --file \/home\/agent\/\.openclaude\/generated\/review-<ts>\/decision-ledger\.json/,
    )
    assert.match(
      review,
      /oc-review ledger record --file \/home\/agent\/\.openclaude\/generated\/review-<ts>\/decision-ledger\.json/,
    )
    assert.match(
      review,
      /oc-review ledger show --file \/home\/agent\/\.openclaude\/generated\/review-<ts>\/decision-ledger\.json/,
    )
    assert.match(
      review,
      /oc-review collate[\s\S]*--ledger \/home\/agent\/\.openclaude\/generated\/review-<ts>\/decision-ledger\.json/,
    )
    assert.doesNotMatch(review, /(?:--file|--ledger)\s+decision-ledger\.json/)
    assert.match(review, /PASS_READY/)

    const style = readFileSync(join(skillsDir, 'research-writing-style', 'SKILL.md'), 'utf8')
    assert.match(
      style,
      /oc-stylecheck .*--style-file \/home\/agent\/\.openclaude\/research\/style\/profile\.md/,
    )
  })

  it('ships scientific-deep-audit, updated multi-model-review court gates, and pinned Python scientific deps (OCV5-895)', () => {
    assert.ok(
      (V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('scientific-deep-audit'),
      'V3_CCB_BASELINE_SKILL_NAMES must include scientific-deep-audit',
    )

    const sciAuditSkill = readFileSync(join(skillsDir, 'scientific-deep-audit', 'SKILL.md'), 'utf8')
    assert.match(sciAuditSkill, /name:\s*scientific-deep-audit/)
    assert.match(sciAuditSkill, /scripts\/cleanroom_verify_template\.py/)
    assert.match(sciAuditSkill, /repro_script/)
    assert.match(sciAuditSkill, /oc-review verify --unsafe-local-exec/)
    assert.doesNotMatch(sciAuditSkill, /oc-review verify --exec\b/)
    assert.match(sciAuditSkill, /sandbox_unavailable_collect_only/)
    assert.match(sciAuditSkill, /oc-review ledger init/)
    assert.match(sciAuditSkill, /OC_WITNESS_VERDICT/)
    assert.match(sciAuditSkill, /emit_witness_verdict/)
    assert.match(sciAuditSkill, /verified_by_machine/)
    assert.match(sciAuditSkill, /findingDigest/)
    assert.match(sciAuditSkill, /scriptSha256/)
    assert.match(sciAuditSkill, /--scientific-gate/)
    assert.match(sciAuditSkill, /chao1Residual<0\.5/)
    assert.match(sciAuditSkill, /PASS_READY/)
    assert.match(sciAuditSkill, /gpt-6\.3-astra/)
    assert.match(sciAuditSkill, /gpt-6\.2-sol/)
    assert.match(sciAuditSkill, /antigravity-gemini-4-neon/)
    assert.match(sciAuditSkill, /antigravity-gemini-4-carbon/)
    assert.doesNotMatch(sciAuditSkill, /grok-build/)
    assert.match(sciAuditSkill, /deepseek-v4-flash/)
    assert.match(sciAuditSkill, /excludedReviewers/)
    assert.match(sciAuditSkill, /check_smt_inequality/)
    assert.match(sciAuditSkill, /\bz3\b/)
    assert.doesNotMatch(sciAuditSkill, /box-api-claude-/)
    assert.doesNotMatch(sciAuditSkill, /gpt-5\.6-sol/)
    assert.match(sciAuditSkill, /k3\.1-pro/)
    assert.doesNotMatch(sciAuditSkill, /minimax-m3-go/)
    assert.doesNotMatch(sciAuditSkill, /qwen3\.7-plus-go/)

    const verifyTemplatePath = join(
      skillsDir,
      'scientific-deep-audit',
      'scripts',
      'cleanroom_verify_template.py',
    )
    assert.ok(existsSync(verifyTemplatePath), 'cleanroom_verify_template.py must exist')
    const verifyTemplate = readFileSync(verifyTemplatePath, 'utf8')
    for (const fn of [
      'check_jacobian_parity',
      'check_so3_invariants',
      'check_nonzero_roundtrip',
      'check_dimensions',
      'check_ssot_numbers',
      'check_callsite_impact',
      'check_smt_inequality',
      'emit_witness_verdict',
    ]) {
      assert.match(verifyTemplate, new RegExp(`def ${fn}\\(`))
    }
    assert.match(verifyTemplate, /def check_smt_inequality\(/)
    assert.match(verifyTemplate, /OC_WITNESS_VERDICT_FILE/)
    assert.match(verifyTemplate, /missing_keys/)
    assert.match(verifyTemplate, /NO_COVERAGE/)
    assert.match(verifyTemplate, /vacuous_assumptions/)

    const reviewSkill = readFileSync(join(skillsDir, 'multi-model-review', 'SKILL.md'), 'utf8')
    assert.match(reviewSkill, /scientific-deep-audit/)
    assert.match(reviewSkill, /repro_script/)
    assert.match(reviewSkill, /oc-review verify/)
    assert.match(reviewSkill, /--unsafe-local-exec/)
    assert.doesNotMatch(reviewSkill, /oc-review verify --exec\b/)
    assert.match(reviewSkill, /OC_WITNESS_VERDICT/)
    assert.match(reviewSkill, /findingDigest/)
    assert.match(reviewSkill, /scriptSha256/)
    assert.match(reviewSkill, /--verification/)
    assert.match(reviewSkill, /--scientific-gate/)
    assert.match(reviewSkill, /500\/429/)
    assert.match(reviewSkill, /gpt-6\.3-astra/)
    assert.match(reviewSkill, /gpt-6\.2-sol/)
    assert.match(reviewSkill, /antigravity-gemini-4-neon/)
    assert.match(reviewSkill, /antigravity-gemini-4-carbon/)
    assert.doesNotMatch(reviewSkill, /grok-build/)
    assert.match(reviewSkill, /deepseek-v4-flash/)
    assert.doesNotMatch(reviewSkill, /box-api-claude-/)
    assert.doesNotMatch(reviewSkill, /gpt-5\.6-sol/)
    assert.match(reviewSkill, /k3\.1-pro/)
    assert.doesNotMatch(reviewSkill, /minimax-m3-go/)
    assert.doesNotMatch(reviewSkill, /qwen3\.7-plus-go/)
    assert.doesNotMatch(reviewSkill, /kimi\/gpt\/deepseek\/glm/)

    const dockerfile = readFileSync(
      join(here, '..', '..', 'agent-sandbox', 'Dockerfile.openclaude-runtime'),
      'utf8',
    )
    assert.match(dockerfile, /pint==0\.25\.3/)
    assert.match(dockerfile, /uncertainties==3\.2\.3/)
    assert.match(dockerfile, /hypothesis==6\.170\.17/)
    assert.match(dockerfile, /z3-solver==5\.4\.1\.0/)
    assert.match(dockerfile, /pytest==9\.2\.0/)
  })

  it('locks OCV5-1597/OCV5-1601/OCV5-1604 media-studio SKILL.md progressive navigation, size budget, quality-first Omni-primary & audio/compose guidance, and reference handbooks', () => {
    assert.ok(
      (V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('media-studio'),
      'V3_CCB_BASELINE_SKILL_NAMES must include media-studio',
    )
    const mediaStudioDir = join(skillsDir, 'media-studio')
    const skillMd = readFileSync(join(mediaStudioDir, 'SKILL.md'), 'utf8')
    assert.ok(
      Buffer.byteLength(skillMd, 'utf8') <= MEDIA_GUIDE_MAX_BYTES,
      `media-studio/SKILL.md must stay <= ${MEDIA_GUIDE_MAX_BYTES} bytes, got ${Buffer.byteLength(skillMd, 'utf8')} bytes`,
    )
    assert.match(skillMd, /^---\nname:\s*media-studio\b/)
    assert.match(skillMd, /\npriority:\s*5\b/)
    assert.match(skillMd, /skill_view\("media-studio", subfile="references\/<file>"\)/)
    assert.doesNotMatch(skillMd, /\/internal\/v3\//)

    const abolishedLimitRe =
      /高耗前先估|先估积分|先估预算|600\s*积分|封顶\s*600|共享池\s*(?:10|24h|限流|限次|配额)|24h\s*[≤<]?\s*10|单用户\s*(?:24h\s*)?[≤<]?\s*10|全局\s*(?:24h\s*)?[≤<]?\s*60|预算敏感|省积分|控成本|超预算|积分单价|积分定价|积分估算|0\s*积分/
    assert.doesNotMatch(
      skillMd,
      abolishedLimitRe,
      'media-studio/SKILL.md must not contain abolished credit/budget/quota limits',
    )
    assert.match(skillMd, /不设项目积分预算与次数配额限制/)
    assert.match(skillMd, /效果最优/)

    const refFiles = [
      'models-image.md',
      'models-video.md',
      'models-audio-music.md',
      'workflows-and-director.md',
      'align.md',
      'cast.md',
      'master.md',
    ] as const
    for (const refName of refFiles) {
      assert.ok(
        skillMd.includes(`references/${refName}`),
        `media-studio/SKILL.md must reference references/${refName}`,
      )
      const refPath = join(mediaStudioDir, 'references', refName)
      assert.ok(existsSync(refPath), `media-studio missing references/${refName}`)
      const refBody = readFileSync(refPath, 'utf8')
      assert.ok(refBody.trim().length > 500, `references/${refName} must be substantive`)
      assert.doesNotMatch(refBody, /\/internal\/v3\//)
      assert.doesNotMatch(
        refBody,
        abolishedLimitRe,
        `references/${refName} must not contain abolished credit/budget/quota limits`,
      )
      const refScan = scanSkillArtifact({
        name: 'media-studio',
        description: `media-studio reference ${refName}`,
        tags: ['media-studio'],
        body: refBody,
      })
      assert.equal(refScan.blocked, false, `scanner blocked references/${refName}: ${JSON.stringify(refScan.flags)}`)
      assert.deepEqual(refScan.flags, [], `references/${refName} must produce zero scanner risk flags`)
    }

    const skillScan = scanSkillArtifact({
      name: 'media-studio',
      description: 'Drive Clarvy Media Studio end-to-end via oc-studio CLI',
      tags: ['media-studio'],
      body: skillMd,
    })
    assert.equal(skillScan.blocked, false, `scanner blocked media-studio/SKILL.md: ${JSON.stringify(skillScan.flags)}`)
    assert.deepEqual(skillScan.flags, [], 'media-studio/SKILL.md must produce zero scanner risk flags')

    for (const token of [
      'gpt-image-2',
      'nano3',
      'omni-1.2-flash',
      'veo-lite',
      'muse-video',
      'speech-2.8-hd',
      'speech-2.8-turbo',
      'soundVoice',
      'compare_select',
      'studio_project_card',
      'Charon',
      'voiceId',
      'transition="auto"',
      'keepVideoAudio:true',
    ]) {
      assert.ok(skillMd.includes(token), `media-studio/SKILL.md missing ${token}`)
    }
    assert.match(skillMd, /omni-1\.2-flash.*全时长/)
    assert.match(skillMd, /veo-lite.*仅当用户显式点名|veo-lite.*次选/)

    const videoRef = readFileSync(join(mediaStudioDir, 'references', 'models-video.md'), 'utf8')
    assert.match(videoRef, /全时长默认主力|全时长默认首选主力/)
    assert.match(videoRef, /严禁将其作为短镜默认模型|禁作短镜默认/)
    assert.ok(videoRef.includes('keepVideoAudio'), 'models-video.md must document keepVideoAudio')

    const audioRef = readFileSync(join(mediaStudioDir, 'references', 'models-audio-music.md'), 'utf8')
    assert.ok(audioRef.includes('分段逐镜口播'), 'models-audio-music.md must document per-shot segmented narration')
    assert.ok(
      audioRef.includes('Charon') &&
        audioRef.includes('Fenrir') &&
        audioRef.includes('Chinese (Mandarin)_Radio_Host') &&
        audioRef.includes('oc-studio voices'),
      'models-audio-music.md must list verified genre-matched voices and oc-studio voices',
    )
    assert.doesNotMatch(
      audioRef,
      /\b(presenter_male|presenter_female|audiobook_male_1|audiobook_female_1)\b/,
      'models-audio-music.md must not recommend non-existent MiniMax voice IDs',
    )

    const workflowsRef = readFileSync(join(mediaStudioDir, 'references', 'workflows-and-director.md'), 'utf8')
    assert.doesNotMatch(workflowsRef, /seedPlatformAgentHashes|directorGuidance\.ts|\bPINNED\b/)
    assert.doesNotMatch(
      workflowsRef,
      /\b(presenter_male|presenter_female|audiobook_male_1|audiobook_female_1)\b/,
      'workflows-and-director.md must not recommend non-existent MiniMax voice IDs',
    )
    assert.ok(workflowsRef.includes('search_voices'), 'workflows-and-director.md must document search_voices')
    for (const key of ['transition', 'transitionDurSec', 'keepVideoAudio', 'clipAudioGainDb', 'cues:cues*', 'studio-editor', 'media-studio-editing', 'oc-studio motion']) {
      assert.ok(workflowsRef.includes(key), `workflows-and-director.md missing ${key}`)
    }
  })

  it('locks OCV5-1606 media-studio-editing SKILL.md size, craft/motion/timeline and audio references, Apache 2.0 HyperFrames boundary, and zero scanner flags', () => {
    assert.ok(
      (V3_CCB_BASELINE_SKILL_NAMES as readonly string[]).includes('media-studio-editing'),
      'V3_CCB_BASELINE_SKILL_NAMES must include media-studio-editing',
    )
    const editingDir = join(skillsDir, 'media-studio-editing')
    const skillMd = readFileSync(join(editingDir, 'SKILL.md'), 'utf8')
    const byteLen = Buffer.byteLength(skillMd, 'utf8')
    assert.ok(
      byteLen <= MEDIA_GUIDE_MAX_BYTES,
      `media-studio-editing/SKILL.md must stay <= ${MEDIA_GUIDE_MAX_BYTES} bytes, got ${byteLen} bytes`,
    )
    assert.match(skillMd, /^---\nname:\s*media-studio-editing\b/)
    assert.match(skillMd, /\npriority:\s*5\b/)
    assert.match(skillMd, /skill_view\("media-studio-editing", subfile="references\/<file>"\)/)
    assert.doesNotMatch(skillMd, /\/internal\/v3\//)

    for (const token of [
      'studio-director',
      'studio-editor',
      'oc-studio status --json',
      'oc-studio analyze',
      'oc-studio timeline get',
      'oc-studio timeline set',
      'oc-studio motion',
      'oc-studio upload',
      'oc-studio extract-frame',
      'keepVideoAudio',
      'HyperFrames',
      'Apache 2.0',
      'AGPL',
      'Remotion',
    ]) {
      assert.ok(skillMd.includes(token), `media-studio-editing/SKILL.md missing ${token}`)
    }

    const skillScan = scanSkillArtifact({
      name: 'media-studio-editing',
      description: 'Post-production fine editing and motion graphics via oc-studio',
      tags: ['media-studio-editing'],
      body: skillMd,
    })
    assert.equal(
      skillScan.blocked,
      false,
      `scanner blocked media-studio-editing/SKILL.md: ${JSON.stringify(skillScan.flags)}`,
    )
    assert.deepEqual(
      skillScan.flags,
      [],
      'media-studio-editing/SKILL.md must produce zero scanner risk flags',
    )

    const refFiles = [
      'editing-craft.md',
      'audio-mix.md',
      'hyperframes-motion.md',
      'timeline-and-qa.md',
    ] as const
    for (const refName of refFiles) {
      assert.ok(
        skillMd.includes(`references/${refName}`),
        `media-studio-editing/SKILL.md must reference references/${refName}`,
      )
      const refPath = join(editingDir, 'references', refName)
      assert.ok(existsSync(refPath), `media-studio-editing missing references/${refName}`)
      const refBody = readFileSync(refPath, 'utf8')
      assert.ok(refBody.trim().length > 800, `references/${refName} must be substantive`)
      assert.doesNotMatch(refBody, /\/internal\/v3\//)
      const refScan = scanSkillArtifact({
        name: 'media-studio-editing',
        description: `media-studio-editing reference ${refName}`,
        tags: ['media-studio-editing'],
        body: refBody,
      })
      assert.equal(
        refScan.blocked,
        false,
        `scanner blocked media-studio-editing/references/${refName}: ${JSON.stringify(refScan.flags)}`,
      )
      assert.deepEqual(
        refScan.flags,
        [],
        `media-studio-editing/references/${refName} must produce zero scanner risk flags`,
      )
    }

    const craftRef = readFileSync(join(editingDir, 'references', 'editing-craft.md'), 'utf8')
    for (const key of ['J-Cut', 'L-Cut', 'fadeInSec', 'fadeOutSec', 'keepVideoAudio', 'peakTimestampsSec']) {
      assert.ok(craftRef.includes(key), `editing-craft.md missing ${key}`)
    }

    const motionRef = readFileSync(join(editingDir, 'references', 'hyperframes-motion.md'), 'utf8')
    for (const key of ['oc-studio motion preflight', 'title_card', 'callout_card', 'highlight_caption', 'data_card', 'hyperframes lint', 'check --snapshots', 'Apache-2.0', 'AGPL-3.0', 'Remotion']) {
      assert.ok(motionRef.includes(key), `hyperframes-motion.md missing ${key}`)
    }

    const timelineRef = readFileSync(join(editingDir, 'references', 'timeline-and-qa.md'), 'utf8')
    for (const key of ['WorkflowTimeline', 'TimelineClip', 'TimelineAudioTrack', 'oc-studio analyze', 'oc-studio timeline get', 'oc-studio timeline set', 'oc-studio extract-frame']) {
      assert.ok(timelineRef.includes(key), `timeline-and-qa.md missing ${key}`)
    }
  })
})
