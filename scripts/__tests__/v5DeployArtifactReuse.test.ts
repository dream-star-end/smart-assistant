import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const DEPLOY_SH = join(ROOT, 'scripts/deploy-v5.sh')
const RUNTIME_LIB = join(ROOT, 'scripts/v5-runtime-release-lib.sh')
const CACHE_LIB = join(ROOT, 'scripts/lib/v5-commercial-gate-cache.sh')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

function writeRel(rootDir: string, rel: string, body: string): void {
  const full = join(rootDir, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, body, 'utf8')
}

function setMtime(target: string, epochSec: number): void {
  utimesSync(target, epochSec, epochSec)
}

function initWebRepo(t: { after: (fn: () => void) => void }): {
  tmp: string
  repo: string
  shaWebA: string
  shaWebB: string
  shaWebAPlusBackend: string
  shaWebBPlusBackend: string
} {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-artifact-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-b', 'main')
  writeRel(
    repo,
    'package.json',
    JSON.stringify({ name: 'openclaude', workspaces: ['packages/protocol', 'packages/web-react'] }),
  )
  writeRel(repo, 'package-lock.json', '{"lockfileVersion":3}\n')
  writeRel(repo, 'tsconfig.json', '{}\n')
  writeRel(repo, 'tsconfig.base.json', '{}\n')
  writeRel(repo, 'packages/protocol/package.json', JSON.stringify({ name: '@openclaude/protocol' }))
  writeRel(repo, 'packages/protocol/src/index.ts', 'export const p = 1\n')
  writeRel(
    repo,
    'packages/web-react/package.json',
    JSON.stringify({ name: '@openclaude/web-react', dependencies: { '@openclaude/protocol': '*' } }),
  )
  writeRel(repo, 'packages/web-react/vite.config.ts', 'export default {}\n')
  writeRel(repo, 'packages/web-react/tsconfig.json', '{}\n')
  writeRel(repo, 'packages/web-react/src/App.tsx', 'export const App = "A"\n')
  writeRel(repo, 'packages/commercial/src/server.ts', 'export const s = 1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'web A')
  const shaWebA = git(repo, 'rev-parse', 'HEAD')

  writeRel(repo, 'packages/web-react/src/App.tsx', 'export const App = "B"\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'web B')
  const shaWebB = git(repo, 'rev-parse', 'HEAD')

  writeRel(repo, 'packages/commercial/src/server.ts', 'export const s = 2\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'web B + backend')
  const shaWebBPlusBackend = git(repo, 'rev-parse', 'HEAD')

  // Revert web-react back to A, change only backend -> matches shaWebA web inputs, not shaWebB!
  writeRel(repo, 'packages/web-react/src/App.tsx', 'export const App = "A"\n')
  writeRel(repo, 'packages/commercial/src/server.ts', 'export const s = 3\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'web A + backend change')
  const shaWebAPlusBackend = git(repo, 'rev-parse', 'HEAD')

  return { tmp, repo, shaWebA, shaWebB, shaWebAPlusBackend, shaWebBPlusBackend }
}

function makeWebRelease(
  releasesRoot: string,
  name: string,
  hostSourceCommit: string,
  mtimeSec: number,
  opts: {
    complete?: boolean
    recordProvenanceFor?: string | null
    markerHtml?: string
    chunkBody?: string
  } = {},
): string {
  const dir = join(releasesRoot, name)
  mkdirSync(join(dir, 'packages/web-react/dist/assets'), { recursive: true })
  writeFileSync(
    join(dir, 'packages/web-react/dist/index.html'),
    opts.markerHtml ?? `<meta name="oc-build" content="${name}">\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'packages/web-react/dist/assets/chunk-lazy.js'),
    opts.chunkBody ?? `console.log("${name}");\n`,
    'utf8',
  )
  const provSha = opts.recordProvenanceFor === undefined ? hostSourceCommit : opts.recordProvenanceFor
  if (provSha !== null) {
    const rec = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `source '${CACHE_LIB}'; KL_HOST=local-stub; ssh() { shift; "$@"; }; commercial_record_web_dist_provenance '${dir}' '${provSha}' built`,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(rec.status, 0, rec.stderr)
  }
  if (opts.complete !== false) {
    writeFileSync(join(dir, '.complete'), `${JSON.stringify({ sourceCommit: hostSourceCommit })}\n`, 'utf8')
  }
  setMtime(dir, mtimeSec)
  return dir
}

test('try_reuse_web_dist verifies full-tree digest, skips missing chunk & legacy unproven donors, and hits healthy #4 (OCV5-962 B4)', (t) => {
  const { tmp, repo, shaWebA, shaWebB, shaWebAPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  // Active release has shaWebB (misses against shaWebAPlusBackend)
  const cur = makeWebRelease(releasesRoot, 'rel-active', shaWebB, 1700000100)
  // Donor #1: lacks .complete -> skipped
  makeWebRelease(releasesRoot, 'rel-incomplete', shaWebA, 1700000095, { complete: false })
  // Donor #2: has valid provenance + intact index.html, EXCEPT lazy chunk deleted afterwards -> MUST reject!
  const missingChunk = makeWebRelease(releasesRoot, 'rel-missing-chunk', shaWebA, 1700000090, {
    markerHtml: '<meta name="oc-build" content="missing-chunk">',
  })
  unlinkSync(join(missingChunk, 'packages/web-react/dist/assets/chunk-lazy.js'))
  setMtime(missingChunk, 1700000090)
  // Donor #3: legacy release with .complete.sourceCommit=shaWebA but NO .web-dist-provenance.json -> MUST reject!
  makeWebRelease(releasesRoot, 'rel-legacy-unproven', shaWebA, 1700000080, {
    recordProvenanceFor: null,
    markerHtml: '<meta name="oc-build" content="legacy">',
  })
  // Donor #4: complete + valid provenance + intact full tree -> HIT!
  const donor4 = makeWebRelease(releasesRoot, 'rel-hist-4', shaWebA, 1700000060, {
    markerHtml: '<meta name="oc-build" content="donor4">',
  })

  const res = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
REPO_ROOT='${repo}'
RELEASES_ROOT='${releasesRoot}'
RELEASES_KEEP=6
KL_HOST=local-stub
ssh() { shift; if [[ $# == 1 ]]; then bash -c "$1"; else "$@"; fi; }
try_reuse_web_dist '${staging}' '${cur}' '${shaWebAPlusBackend}'
printf 'FROM=%s\\nOLD=%s\\n' "$DIST_REUSE_FROM" "$DIST_REUSE_OLD_SHA"
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
  )
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, new RegExp(`FROM=${donor4.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(res.stdout, new RegExp(`OLD=${shaWebA}`))
  assert.equal(
    readFileSync(join(staging, 'packages/web-react/dist/index.html'), 'utf8'),
    '<meta name="oc-build" content="donor4">',
  )
  const stagingProv = JSON.parse(
    readFileSync(join(staging, 'packages/web-react/.web-dist-provenance.json'), 'utf8'),
  ) as { webDistSourceCommit: string; origin: string }
  assert.equal(stagingProv.webDistSourceCommit, shaWebA)
  assert.equal(stagingProv.origin, 'reused')
})

test('try_reuse_web_dist rejects "source B / inherited dist A" donor when target needs web B (OCV5-962 B4)', (t) => {
  const { tmp, repo, shaWebA, shaWebB, shaWebBPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  // Release 1 built dist from shaWebA
  const rel1 = makeWebRelease(releasesRoot, 'rel-built-A', shaWebA, 1700000050)
  // Release 2 deployed shaWebB WITHOUT --with-dist: .complete.sourceCommit=shaWebB, but inherited dist A!
  const rel2 = join(releasesRoot, 'rel-sourceB-distA')
  mkdirSync(join(rel2, 'packages/web-react'), { recursive: true })
  const prop = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
source '${CACHE_LIB}'
KL_HOST=local-stub
ssh() { shift; "$@"; }
cp -al '${rel1}/packages/web-react/dist' '${rel2}/packages/web-react/dist'
commercial_propagate_inherited_web_dist_provenance '${rel1}' '${rel2}'
`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(prop.status, 0, prop.stderr)
  writeFileSync(join(rel2, '.complete'), `${JSON.stringify({ sourceCommit: shaWebB })}\n`, 'utf8')
  setMtime(rel2, 1700000090)

  // Verify propagated provenance preserved shaWebA (NEVER substituted shaWebB!)
  const rel2Prov = JSON.parse(
    readFileSync(join(rel2, 'packages/web-react/.web-dist-provenance.json'), 'utf8'),
  ) as { webDistSourceCommit: string; origin: string }
  assert.equal(rel2Prov.webDistSourceCommit, shaWebA)
  assert.equal(rel2Prov.origin, 'inherited')

  // Active release has shaWebA; deploying shaWebBPlusBackend (needs web B!) MUST NOT falsely reuse rel2!
  const res = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
REPO_ROOT='${repo}'
RELEASES_ROOT='${releasesRoot}'
RELEASES_KEEP=6
KL_HOST=local-stub
ssh() { shift; if [[ $# == 1 ]]; then bash -c "$1"; else "$@"; fi; }
try_reuse_web_dist '${staging}' '${rel1}' '${shaWebBPlusBackend}'
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
  )
  assert.notEqual(res.status, 0, 'source B / inherited dist A must NEVER satisfy a web B build target')
})

test('try_reuse_web_dist does not scan beyond RELEASES_KEEP (6) complete historical donors', (t) => {
  const { tmp, repo, shaWebA, shaWebB, shaWebAPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  const cur = makeWebRelease(releasesRoot, 'rel-active', shaWebB, 1700000200)
  for (let i = 1; i <= 6; i += 1) {
    makeWebRelease(releasesRoot, `rel-miss-${i}`, shaWebB, 1700000190 - i * 10)
  }
  makeWebRelease(releasesRoot, 'rel-too-old-7', shaWebA, 1700000050)

  const res = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
REPO_ROOT='${repo}'
RELEASES_ROOT='${releasesRoot}'
RELEASES_KEEP=6
KL_HOST=local-stub
ssh() { shift; if [[ $# == 1 ]]; then bash -c "$1"; else "$@"; fi; }
try_reuse_web_dist '${staging}' '${cur}' '${shaWebAPlusBackend}'
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
  )
  assert.notEqual(res.status, 0, '7th historical donor must not be reused beyond RELEASES_KEEP=6')
})

test('try_reuse_runtime_release runs real full manifest+mode+MCP+CC5 verification and binds host Bun version (OCV5-962 B5/B6)', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-runtime-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const hotcfgRoot = join(tmp, 'runtime-releases')
  mkdirSync(hotcfgRoot, { recursive: true })

  const baseDigestWant = '1'.repeat(64)
  const baseDigestOther = '2'.repeat(64)
  const fakeSha = 'a'.repeat(40)
  const fakeImg = `sha256:${'f'.repeat(64)}`

  const makeStubBun = (ver: string): string => {
    const bunPath = join(tmp, `bun-${ver}`)
    writeFileSync(bunPath, `#!/usr/bin/env bash\necho "${ver}"\n`, 'utf8')
    chmodSync(bunPath, 0o755)
    return bunPath
  }
  const bun1314 = makeStubBun('1.3.14')
  const bun1315 = makeStubBun('1.3.15')

  const makeRealRuntimeRelease = (
    name: string,
    opts: {
      baseDigest: string
      bunVer: string
      mtimeSec: number
      legacyV3Only?: boolean
      omitMcpCjs?: boolean
      breakCc5?: boolean
    },
  ): string => {
    const dir = join(hotcfgRoot, name)
    mkdirSync(join(dir, 'packages/mcp-memory/dist'), { recursive: true })
    mkdirSync(join(dir, 'packages/gateway/src'), { recursive: true })
    mkdirSync(join(dir, 'packages/gateway/dist'), { recursive: true })
    mkdirSync(join(dir, 'bin'), { recursive: true })
    if (!opts.omitMcpCjs) {
      writeFileSync(join(dir, 'packages/mcp-memory/dist/oc-memory-mcp.cjs'), 'module.exports = { ok: 1 };\n', 'utf8')
      writeFileSync(join(dir, 'packages/mcp-memory/dist/oc-memory.cjs'), 'module.exports = { cli: 1 };\n', 'utf8')
    }
    writeFileSync(join(dir, 'packages/gateway/src/cc5StdioBridge.ts'), 'export function runCc5StdioBridge() {}\n', 'utf8')
    writeFileSync(
      join(dir, 'packages/gateway/dist/cc5StdioBridge.js'),
      opts.breakCc5
        ? 'export const broken = true;\n'
        : 'export function runCc5StdioBridge() { return true; }\n',
      'utf8',
    )
    const helperBin = join(dir, 'bin/helper.sh')
    writeFileSync(helperBin, '#!/usr/bin/env bash\necho hi\n', 'utf8')
    chmodSync(helperBin, 0o755)

    // Build REAL MANIFEST.json with real oc_hotcfg_build_manifest + record_runtime_input_digest
    const build = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
source '${RUNTIME_LIB}'
source '${CACHE_LIB}'
KL_HOST=local-stub
ssh() { shift; "$@"; }
oc_hotcfg_build_manifest '${dir}' 1 '${fakeSha}' '${opts.bunVer}' 'deps1' 'ccb1' 'model_authority_v1' >/dev/null
if [[ '${opts.legacyV3Only ? '1' : '0'}' == 1 ]]; then
  tmp='${dir}/MANIFEST.json.tmp'
  jq --arg d '${opts.baseDigest}' '.inputDigest = $d' '${dir}/MANIFEST.json' > "$tmp"
  mv -f "$tmp" '${dir}/MANIFEST.json'
else
  commercial_record_runtime_input_digest '${dir}' '${opts.baseDigest}' '${fakeImg}' '${fakeSha}' '${opts.bunVer}'
fi
`,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(build.status, 0, build.stderr)
    setMtime(dir, opts.mtimeSec)
    return dir
  }

  // Active prev: different baseDigest (misses)
  const prev = makeRealRuntimeRelease('rel-active', {
    baseDigest: baseDigestOther,
    bunVer: '1.3.14',
    mtimeSec: 1700000200,
  })
  // Donor #1: matching digest + Bun 1.3.14 + SAME file count, EXCEPT 1-byte content corruption in oc-memory-mcp.cjs -> MUST fail real full manifest check!
  const corruptByte = makeRealRuntimeRelease('rel-corrupt-byte', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000190,
  })
  writeFileSync(join(corruptByte, 'packages/mcp-memory/dist/oc-memory-mcp.cjs'), 'module.exports = { ok: 9 };\n', 'utf8')
  setMtime(corruptByte, 1700000190)

  // Donor #2: matching digest + Bun + content, EXCEPT executable bit stripped on bin/helper.sh -> MUST fail real full manifest mode check!
  const badMode = makeRealRuntimeRelease('rel-bad-mode', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000180,
  })
  chmodSync(join(badMode, 'bin/helper.sh'), 0o644)
  setMtime(badMode, 1700000180)

  // Donor #3: valid full manifest, EXCEPT missing MCP CJS -> MUST fail real oc_hotcfg_assert_runtime_mcp_cjs!
  makeRealRuntimeRelease('rel-missing-mcp', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000170,
    omitMcpCjs: true,
  })

  // Donor #4: valid full manifest + MCP, EXCEPT broken CC5 bridge export -> MUST fail real oc_hotcfg_assert_runtime_cc5_bridge!
  makeRealRuntimeRelease('rel-bad-cc5', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000160,
    breakCc5: true,
  })

  // Donor #5: legacy v3 schema (no inputDigestAlg v4) -> MUST miss!
  makeRealRuntimeRelease('rel-legacy-v3', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000150,
    legacyV3Only: true,
  })

  // Donor #6: healthy, intact manifest + mode + MCP + CC5 + Bun 1.3.14 -> HIT!
  const healthy6 = makeRealRuntimeRelease('rel-healthy-6', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000140,
  })

  const runRuntimeReuse = (bunBinPath: string) =>
    spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
source '${RUNTIME_LIB}'
OC_HOTCFG_RELEASES_ROOT='${hotcfgRoot}'
RELEASES_KEEP=6
OC_BUN_BIN='${bunBinPath}'
KL_HOST=local-stub
ssh() { shift; if [[ $# == 1 ]]; then bash -c "$1"; else "$@"; fi; }
compute_runtime_input_digest() { printf '%s' '${baseDigestWant}'; }
hotcfg_rmt() { "$@"; }
try_reuse_runtime_release '${fakeSha}' '${fakeImg}' '${prev}'
printf 'BUILT=%s\\n' "$BUILT_RUNTIME_RELEASE"
`,
      ],
      { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
    )

  // With host Bun 1.3.14 -> skips donors #1..#5 and reuses healthy donor #6!
  const hit = runRuntimeReuse(bun1314)
  assert.equal(hit.status, 0, hit.stderr)
  assert.match(hit.stdout, new RegExp(`BUILT=${healthy6.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  // B6: Same source + same image, host Bun upgraded to 1.3.15 -> MUST NOT reuse Bun 1.3.14 donor!
  const bunMismatch = runRuntimeReuse(bun1315)
  assert.notEqual(
    bunMismatch.status,
    0,
    'upgraded host Bun 1.3.15 must NEVER reuse a runtime release built with Bun 1.3.14',
  )

  // Missing / unresolvable host Bun -> MUST fail closed (miss -> rebuild)!
  const missingBun = runRuntimeReuse(join(tmp, 'nonexistent-bun'))
  assert.notEqual(missingBun.status, 0, 'unresolvable host Bun must fail closed')
})
