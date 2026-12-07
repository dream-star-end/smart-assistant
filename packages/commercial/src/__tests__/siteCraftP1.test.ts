import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PLATFORM_BUNDLE_MAX_FILE_BYTES } from '../agent-sandbox/platformBundle.js'
import { scanScriptContent } from '../marketplace/bundle.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const CRAFT_DIR = join(REPO_ROOT, 'packages/commercial/agent-sandbox/ccb-baseline/skills/site-design-craft')
const SCRIPTS_DIR = join(CRAFT_DIR, 'scripts')
const SUBSET_SCRIPT = join(SCRIPTS_DIR, 'subset_cn_font.py')
const SCAFFOLD_SCRIPT = join(SCRIPTS_DIR, 'scaffold_site.py')
const OC_SITE_PY = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-site.py')
const GOLDEN_NODE_MODULES = existsSync(join(REPO_ROOT, 'node_modules/vite'))
  ? join(REPO_ROOT, 'node_modules')
  : '/opt/openclaude/node_modules'
const HAS_FONTTOOLS_AND_NOTO =
  spawnSync(
    'python3',
    ['-c', 'import fontTools, os; assert os.path.isfile("/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc")'],
    { stdio: 'ignore' },
  ).status === 0

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    fn()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:p1-test',
        OC_SITE_GOLDEN_NODE_MODULES: GOLDEN_NODE_MODULES,
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      stdout += d
    })
    child.stderr.on('data', (d: string) => {
      stderr += d
    })
    child.on('error', rejectCmd)
    child.on('close', (status) => resolveCmd({ status, stdout, stderr }))
  })
}

function dirTotalBytes(dir: string): number {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += dirTotalBytes(full)
    } else if (entry.isFile()) {
      total += statSync(full).size
    }
  }
  return total
}

describe('site-design-craft P1 scripts, CN font subsetting, and golden scaffold/retrofit', () => {
  it('satisfies platform bundle size (<= 1 MB) and script safety gates for all Python scripts', () => {
    const pyFiles = readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.py'))
    assert.ok(pyFiles.includes('subset_cn_font.py'))
    assert.ok(pyFiles.includes('scaffold_site.py'))
    assert.ok(pyFiles.includes('_scaffold_blocks.py'))

    for (const file of pyFiles) {
      const fullPath = join(SCRIPTS_DIR, file)
      const size = statSync(fullPath).size
      assert.ok(
        size <= PLATFORM_BUNDLE_MAX_FILE_BYTES,
        `${file} exceeds ${PLATFORM_BUNDLE_MAX_FILE_BYTES} bytes (${size})`,
      )
      const content = readFileSync(fullPath, 'utf8')
      const findings = scanScriptContent(`scripts/${file}`, content)
      assert.equal(findings.length, 0, `${file} triggered scanScriptContent: ${JSON.stringify(findings)}`)
    }
  })

  it('subsets Noto Serif CJK SC to WOFF2 (SIL OFL compliant), injects HTML idempotently, and handles wenkai fallback vs --strict-font', async (t) => {
    const listRes = await runCmd('python3', [SUBSET_SCRIPT, 'list', '--json'])
    assert.equal(listRes.status, 0, listRes.stderr)
    const listJson = JSON.parse(listRes.stdout) as {
      ok: boolean
      presets: Array<{ id: string; status: string }>
    }
    assert.equal(listJson.ok, true)

    // Missing wenkai with --strict-font must fail even without fontTools/Noto installed
    const fallbackDir = makeTempDir('oc-p1-wenkai-')
    writeFileSync(join(fallbackDir, 'index.html'), '<!doctype html><html><head><title>测试</title></head><body><h1>文楷回退</h1></body></html>')
    const strictRes = await runCmd('python3', [
      SUBSET_SCRIPT,
      'build',
      fallbackDir,
      '--preset',
      'wenkai',
      '--weights',
      'regular',
      '--strict-font',
      '--json',
    ], {
      env: { OC_SITE_FONTS_DIR: join(fallbackDir, 'empty-fonts') },
    })
    assert.notEqual(strictRes.status, 0, '--strict-font must fail when wenkai master is missing')

    if (!HAS_FONTTOOLS_AND_NOTO) {
      if (process.env.CI === 'true') {
        assert.fail('fontTools or NotoSerifCJK-Regular.ttc not installed in CI — cannot skip')
      }
      t.skip('fontTools or NotoSerifCJK-Regular.ttc not installed on this runner')
      return
    }

    const serifPreset = listJson.presets.find((p) => p.id === 'serif-sc')
    assert.ok(serifPreset && serifPreset.status === 'available', 'serif-sc must be available')

    const siteDir = makeTempDir('oc-p1-font-')
    const htmlPath = join(siteDir, 'index.html')
    writeFileSync(
      htmlPath,
      `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>巷口慢焙 · 手冲咖啡馆</title>
</head>
<body>
  <header><h1>巷口慢焙</h1><nav><a href="#beans">招牌豆子</a></nav></header>
  <main><p>每日新鲜烘焙耶加雪菲与瑰夏，欢迎预约手冲体验。</p></main>
</body>
</html>`,
    )

    const build1 = await runCmd('python3', [
      SUBSET_SCRIPT,
      'build',
      siteDir,
      '--preset',
      'serif-sc',
      '--weights',
      'regular',
      '--inject',
      '--apply-selectors',
      'display',
      '--json',
    ])
    assert.equal(build1.status, 0, build1.stderr)
    const json1 = JSON.parse(build1.stdout) as {
      ok: boolean
      format: string
      fallbackUsed: boolean
      outputTotalBytes: number
      sourceTotalBytes: number
      files: Array<{ filename: string; path: string; glyphCount: number; sizeBytes: number }>
    }
    assert.equal(json1.ok, true)
    assert.equal(json1.fallbackUsed, false)
    assert.ok(json1.files.length >= 1)
    assert.equal(json1.format, 'woff2')
    assert.ok(json1.outputTotalBytes < json1.sourceTotalBytes * 0.05, 'subset must be much smaller than source TTC')

    const woff2Path = json1.files[0]!.path
    const woff2Buf = readFileSync(woff2Path)
    assert.equal(woff2Buf.subarray(0, 4).toString('ascii'), 'wOF2', 'must start with wOF2 magic bytes')
    assert.ok(existsSync(join(siteDir, 'fonts', 'LICENSE-FONTS.txt')), 'LICENSE-FONTS.txt must be written')

    // Verify TTFont name table has no Noto / Source Han reserved names
    const inspectPy = `
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import subset_cn_font
subset_cn_font.ensure_brotli_backend()
from fontTools.ttLib import TTFont
tt = TTFont(${JSON.stringify(woff2Path)})
names = [r.toUnicode() for r in tt["name"].names]
print(json.dumps({"names": names, "hasDSIG": "DSIG" in tt}))
`
    const ttRes = await runCmd('python3', ['-c', inspectPy])
    assert.equal(ttRes.status, 0, ttRes.stderr)
    const ttInfo = JSON.parse(ttRes.stdout) as { names: string[]; hasDSIG: boolean }
    assert.equal(ttInfo.hasDSIG, false, 'DSIG table must be stripped')
    for (const n of ttInfo.names) {
      assert.equal(/noto|source\s*han/i.test(n), false, `reserved font name leaked in name table: ${n}`)
    }

    // Idempotent second run
    const build2 = await runCmd('python3', [
      SUBSET_SCRIPT,
      'build',
      siteDir,
      '--preset',
      'serif-sc',
      '--weights',
      'regular',
      '--inject',
      '--apply-selectors',
      'display',
      '--json',
    ])
    assert.equal(build2.status, 0, build2.stderr)
    const htmlAfter2 = readFileSync(htmlPath, 'utf8')
    assert.equal((htmlAfter2.match(/oc-cn-font:start/g) ?? []).length, 1, 'must inject exactly one oc-cn-font block')

    // Add more Chinese copy and rebuild -> glyph count must grow
    writeFileSync(
      htmlPath,
      htmlAfter2.replace('</body>', '<section><h2>秋日限定单品豆单：哥伦比亚水洗、肯尼亚AA、危地马拉花神</h2></section></body>'),
    )
    const build3 = await runCmd('python3', [
      SUBSET_SCRIPT,
      'build',
      siteDir,
      '--preset',
      'serif-sc',
      '--weights',
      'regular',
      '--inject',
      '--apply-selectors',
      'display',
      '--json',
    ])
    assert.equal(build3.status, 0, build3.stderr)
    const json3 = JSON.parse(build3.stdout) as typeof json1
    assert.ok(json3.files[0]!.glyphCount > json1.files[0]!.glyphCount, 'glyphCount must grow when new CJK copy is added')

    // Missing wenkai: graceful fallback by default
    const fbRes = await runCmd('python3', [
      SUBSET_SCRIPT,
      'build',
      fallbackDir,
      '--preset',
      'wenkai',
      '--weights',
      'regular',
      '--json',
    ], {
      env: { OC_SITE_FONTS_DIR: join(fallbackDir, 'empty-fonts') },
    })
    assert.equal(fbRes.status, 0, fbRes.stderr)
    const fbJson = JSON.parse(fbRes.stdout) as typeof json1
    assert.equal(fbJson.fallbackUsed, true)
  })

  it('scaffolds a fullstack cafe site with serif-sc subset, builds dist/ < 1MB, and passes oc-site audit with 0 errors', async () => {
    const workDir = makeTempDir('oc-p1-new-cafe-')
    const siteDir = join(workDir, 'alley-cafe')
    const fontPreset = HAS_FONTTOOLS_AND_NOTO ? 'serif-sc' : 'none'

    const newRes = await runCmd('python3', [
      SCAFFOLD_SCRIPT,
      'new',
      siteDir,
      '--prompt',
      '给我开的社区手冲咖啡馆「巷口慢焙」做个官网，能看招牌豆子和预约手冲体验',
      '--fullstack',
      '--font-subset',
      fontPreset,
      '--json',
    ])
    assert.equal(newRes.status, 0, newRes.stderr)
    const newJson = JSON.parse(newRes.stdout) as { ok: boolean; blueprint: string; fullstack: boolean }
    assert.equal(newJson.ok, true)
    assert.equal(newJson.blueprint, 'cafe')
    assert.equal(newJson.fullstack, true)
    assert.ok(existsSync(join(siteDir, 'server/api.ts')))
    assert.ok(existsSync(join(siteDir, 'DESIGN.md')))

    const viteBin = join(siteDir, 'node_modules/.bin/vite')
    const buildRes = await runCmd(viteBin, ['build'], { cwd: siteDir })
    assert.equal(buildRes.status, 0, buildRes.stderr)

    const distDir = join(siteDir, 'dist')
    assert.ok(existsSync(join(distDir, 'index.html')))
    if (HAS_FONTTOOLS_AND_NOTO) {
      const distFonts = existsSync(join(distDir, 'fonts')) ? readdirSync(join(distDir, 'fonts')) : []
      assert.ok(distFonts.some((f) => f.endsWith('.woff2')), `expected dist/fonts/*.woff2, got ${distFonts.join(',')}`)
    }
    const distSize = dirTotalBytes(distDir)
    assert.ok(distSize < 1024 * 1024, `expected dist/ < 1 MB, got ${distSize} bytes`)

    const auditRes = await runCmd('python3', [OC_SITE_PY, 'audit', distDir, '--api', join(siteDir, 'server/api.ts'), '--json'])
    assert.equal(auditRes.status, 0, auditRes.stderr)
    const auditJson = JSON.parse(auditRes.stdout) as { ok: boolean; counts: { error: number; warn: number } }
    assert.equal(auditJson.ok, true)
    assert.equal(auditJson.counts.error, 0)
  })

  it('inspects and retrofits in-place on both static HTML and existing Vite+React sites without clobbering protected assets', async () => {
    // 1) Static HTML site with Google Fonts, server/api.mjs, .oc-site-state.json, and local image
    const staticRoot = makeTempDir('oc-p1-static-retrofit-')
    const staticSite = join(staticRoot, 'legacy-static')
    mkdirSync(join(staticSite, 'server'), { recursive: true })
    mkdirSync(join(staticSite, 'images'), { recursive: true })

    const apiMjsContent = 'export default async function(ctx) { return ctx.json({ ok: true, from: "legacy" }); }\n'
    const stateContent = JSON.stringify({ slug: 'legacy-cafe', siteId: 'site-123', edgeRevision: 7, contentSha256: 'a'.repeat(64) })
    writeFileSync(join(staticSite, 'server/api.mjs'), apiMjsContent)
    writeFileSync(join(staticSite, '.oc-site-state.json'), stateContent)
    writeFileSync(join(staticSite, 'images/hero.png'), Buffer.from(TINY_PNG_BASE64, 'base64'))
    writeFileSync(
      join(staticSite, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>旧版社区咖啡</title>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC&display=swap" rel="stylesheet">
</head>
<body>
  <header><h1>旧版社区咖啡</h1></header>
  <main><img src="./images/hero.png" alt="咖啡"><p>欢迎来喝一杯手冲咖啡。</p></main>
</body>
</html>`,
    )

    const inspectRes = await runCmd('python3', [SCAFFOLD_SCRIPT, 'inspect', staticSite, '--json'])
    assert.equal(inspectRes.status, 0, inspectRes.stderr)
    const inspectJson = JSON.parse(inspectRes.stdout) as { ok: boolean; kind: string; protectedAssets: string[] }
    assert.equal(inspectJson.ok, true)
    assert.equal(inspectJson.kind, 'static-html')
    assert.ok(inspectJson.protectedAssets.some((p) => p.includes('server/api.mjs')))

    const fontPreset = HAS_FONTTOOLS_AND_NOTO ? 'serif-sc' : 'none'
    const retrofitArgs = [
      SCAFFOLD_SCRIPT,
      'retrofit',
      staticSite,
      '--strategy',
      'in-place',
      '--strip-external-fonts',
      '--font-subset',
      fontPreset,
      '--json',
    ]
    const ret1 = await runCmd('python3', retrofitArgs)
    assert.equal(ret1.status, 0, ret1.stderr)
    const ret1Json = JSON.parse(ret1.stdout) as { ok: boolean; backupDir: string }
    assert.equal(ret1Json.ok, true)
    assert.ok(ret1Json.backupDir && !ret1Json.backupDir.startsWith(staticSite + '/'), 'backupDir must be outside site root')
    assert.equal(readFileSync(join(staticSite, 'server/api.mjs'), 'utf8'), apiMjsContent)
    assert.equal(readFileSync(join(staticSite, '.oc-site-state.json'), 'utf8'), stateContent)
    assert.ok(existsSync(join(staticSite, 'images/hero.png')))
    assert.ok(existsSync(join(staticSite, 'styles/oc-craft-upgrade.css')))

    const htmlRetro1 = readFileSync(join(staticSite, 'index.html'), 'utf8')
    assert.equal(/fonts\.googleapis\.com/i.test(htmlRetro1), false, 'Google Fonts link must be stripped')
    assert.match(htmlRetro1, /oc-craft-upgrade:start/)
    if (HAS_FONTTOOLS_AND_NOTO) {
      assert.match(htmlRetro1, /oc-cn-font:start/)
    }

    // Second run must be idempotent
    const ret2 = await runCmd('python3', retrofitArgs)
    assert.equal(ret2.status, 0, ret2.stderr)
    const htmlRetro2 = readFileSync(join(staticSite, 'index.html'), 'utf8')
    assert.equal((htmlRetro2.match(/oc-craft-upgrade:start/g) ?? []).length, 1)
    if (HAS_FONTTOOLS_AND_NOTO) {
      assert.equal((htmlRetro2.match(/oc-cn-font:start/g) ?? []).length, 1)
    }

    const auditStatic = await runCmd('python3', [OC_SITE_PY, 'audit', staticSite, '--json'])
    assert.equal(auditStatic.status, 0, auditStatic.stderr)
    const auditStaticJson = JSON.parse(auditStatic.stdout) as { ok: boolean; counts: { error: number } }
    assert.equal(auditStaticJson.ok, true)
    assert.equal(auditStaticJson.counts.error, 0)

    // 2) Existing Vite+React project with custom Button.tsx must not be overwritten
    const viteRoot = makeTempDir('oc-p1-vite-retrofit-')
    const viteSite = join(viteRoot, 'existing-vite')
    mkdirSync(join(viteSite, 'src/components/ui'), { recursive: true })
    const customBtn = 'export function Button() { return <button data-custom="keep-me">Custom</button> }\n'
    writeFileSync(join(viteSite, 'src/components/ui/Button.tsx'), customBtn)
    writeFileSync(join(viteSite, 'package.json'), JSON.stringify({ name: 'existing-vite', dependencies: { react: '^19.0.0' } }))
    writeFileSync(
      join(viteSite, 'index.html'),
      '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>已有工程</title></head><body><div id="root"></div></body></html>',
    )

    const viteRet = await runCmd('python3', [
      SCAFFOLD_SCRIPT,
      'retrofit',
      viteSite,
      '--strategy',
      'in-place',
      '--font-subset',
      'none',
      '--json',
    ])
    assert.equal(viteRet.status, 0, viteRet.stderr)
    const viteRetJson = JSON.parse(viteRet.stdout) as { ok: boolean; skippedExisting: string[] }
    assert.equal(viteRetJson.ok, true)
    assert.ok(viteRetJson.skippedExisting.some((p) => p.includes('Button.tsx')))
    assert.equal(readFileSync(join(viteSite, 'src/components/ui/Button.tsx'), 'utf8'), customBtn)
  })

  it('migrates a legacy static site to golden scaffold (--strategy migrate), preserves images/API, writes RETROFIT_PLAN.md, builds and passes audit', async () => {
    const workDir = makeTempDir('oc-p1-migrate-')
    const srcSite = join(workDir, 'old-site')
    const outSite = join(workDir, 'new-site-v2')
    mkdirSync(join(srcSite, 'server'), { recursive: true })
    mkdirSync(join(srcSite, 'images'), { recursive: true })

    const apiMjs = 'export default async function(ctx) { if (ctx.req.pathname === "/api/beans") return ctx.json({ ok: true }); return ctx.json({ ok: false }, 404); }\n'
    writeFileSync(join(srcSite, 'server/api.mjs'), apiMjs)
    writeFileSync(
      join(srcSite, '.oc-site-state.json'),
      JSON.stringify({ slug: 'old-roastery', siteId: 'site-999', edgeRevision: 12, contentSha256: 'b'.repeat(64) }),
    )
    const imgBuf = Buffer.from(TINY_PNG_BASE64, 'base64')
    writeFileSync(join(srcSite, 'images/roastery.png'), imgBuf)
    writeFileSync(
      join(srcSite, 'index.html'),
      '<!doctype html><html><head><title>老烘焙坊</title></head><body><h1>老烘焙坊</h1><img src="./images/roastery.png" alt="烘焙坊"></body></html>',
    )

    const migRes = await runCmd('python3', [
      SCAFFOLD_SCRIPT,
      'retrofit',
      srcSite,
      '--strategy',
      'migrate',
      '--out',
      outSite,
      '--font-subset',
      HAS_FONTTOOLS_AND_NOTO ? 'serif-sc' : 'none',
      '--json',
    ])
    assert.equal(migRes.status, 0, migRes.stderr)
    const migJson = JSON.parse(migRes.stdout) as { ok: boolean }
    assert.equal(migJson.ok, true)

    assert.equal(readFileSync(join(outSite, 'server/api.mjs'), 'utf8'), apiMjs)
    assert.equal(existsSync(join(outSite, 'server/api.ts')), false, 'must not generate conflicting api.ts when api.mjs was migrated')
    assert.deepEqual(readFileSync(join(outSite, 'public/images/roastery.png')), imgBuf)

    const plan = readFileSync(join(outSite, 'RETROFIT_PLAN.md'), 'utf8')
    assert.match(plan, /old-roastery/)
    assert.match(plan, /12/)
    assert.match(plan, /\/api\/beans/)

    const viteBin = join(outSite, 'node_modules/.bin/vite')
    const buildRes = await runCmd(viteBin, ['build'], { cwd: outSite })
    assert.equal(buildRes.status, 0, buildRes.stderr)

    const auditRes = await runCmd('python3', [OC_SITE_PY, 'audit', join(outSite, 'dist'), '--api', join(outSite, 'server/api.mjs'), '--json'])
    assert.equal(auditRes.status, 0, auditRes.stderr)
    const auditJson = JSON.parse(auditRes.stdout) as { ok: boolean; counts: { error: number } }
    assert.equal(auditJson.ok, true)
    assert.equal(auditJson.counts.error, 0)
  })
})
