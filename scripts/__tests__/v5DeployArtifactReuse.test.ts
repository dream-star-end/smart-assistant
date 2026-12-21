import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
const ARTIFACTS_LIB = join(ROOT, 'scripts/lib/v5-release-artifacts.sh')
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

/**
 * On non-root runners (e.g. GitHub Actions uid=1001 or container uid=1000),
 * release_marker_probe/write_strong_release_marker_local require uid=0/gid=0.
 * This shim maps ONLY the current non-root user's uid/gid to 0:0 in `stat`
 * (preserving real file modes) and makes `chown 0:0` a no-op; on root it is unused.
 */
function makeNonRootChownStatShim(tmp: string): string {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return ''
  const bin = join(tmp, 'nonroot-shim-bin')
  mkdirSync(bin, { recursive: true })
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
  const gid = typeof process.getgid === 'function' ? process.getgid() : 1000
  writeFileSync(join(bin, 'chown'), '#!/usr/bin/env bash\nexit 0\n', 'utf8')
  chmodSync(join(bin, 'chown'), 0o755)
  writeFileSync(
    join(bin, 'stat'),
    `#!/usr/bin/env bash
out="$(/usr/bin/stat "$@")" || exit $?
printf '%s\\n' "$out" | sed -E 's/^${uid} ${gid} /0 0 /'
`,
    'utf8',
  )
  chmodSync(join(bin, 'stat'), 0o755)
  return bin
}

function withShimPath(shimBin: string, basePath = process.env.PATH ?? '/usr/bin:/bin'): string {
  return shimBin ? `${shimBin}:${basePath}` : basePath
}

function initWebRepo(t: { after: (fn: () => void) => void }): {
  tmp: string
  repo: string
  shimBin: string
  shaWebA: string
  shaWebB: string
  shaWebAPlusBackend: string
  shaWebBPlusBackend: string
} {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-artifact-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const shimBin = makeNonRootChownStatShim(tmp)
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
  writeRel(repo, 'deploy/v5/release-metadata.json', JSON.stringify({ capabilities: ['dual-master-v1'] }))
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

  return { tmp, repo, shimBin, shaWebA, shaWebB, shaWebAPlusBackend, shaWebBPlusBackend }
}

function populateReleaseSkeleton(dir: string, shortSha: string): void {
  mkdirSync(join(dir, 'deploy/v5'), { recursive: true })
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"openclaude"}\n', 'utf8')
  writeFileSync(join(dir, 'node_modules/dep.js'), 'module.exports = 1;\n', 'utf8')
  writeFileSync(join(dir, 'VERSION.json'), `${JSON.stringify({ commit: shortSha })}\n`, 'utf8')
  writeFileSync(
    join(dir, 'deploy/v5/release-metadata.json'),
    JSON.stringify({ capabilities: ['dual-master-v1'] }),
    'utf8',
  )
}

function makeWebRelease(
  releasesRoot: string,
  shimBin: string,
  builtAt: string,
  hostSourceCommit: string,
  mtimeSec: number,
  opts: {
    seal?: 'strong' | 'plain' | 'none'
    recordProvenanceFor?: string | null
    markerHtml?: string
    chunkBody?: string
  } = {},
): string {
  const shortSha = hostSourceCommit.slice(0, 9)
  const dir = join(releasesRoot, `rel-${shortSha}-${builtAt}`)
  populateReleaseSkeleton(dir, shortSha)
  mkdirSync(join(dir, 'packages/web-react/dist/assets'), { recursive: true })
  writeFileSync(
    join(dir, 'packages/web-react/dist/index.html'),
    opts.markerHtml ?? `<meta name="oc-build" content="${builtAt}">\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'packages/web-react/dist/assets/chunk-lazy.js'),
    opts.chunkBody ?? `console.log("${builtAt}");\n`,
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
        `source '${CACHE_LIB}'; KL_HOST=local-stub; ssh() { shift; bash -c "$*"; }; commercial_record_web_dist_provenance '${dir}' '${provSha}' built`,
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: withShimPath(shimBin) } },
    )
    assert.equal(rec.status, 0, rec.stderr)
  }
  const seal = opts.seal ?? 'strong'
  if (seal === 'strong') {
    const sealed = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `source '${ARTIFACTS_LIB}'; write_strong_release_marker_local '${dir}' '${hostSourceCommit}' '${shortSha}' '${builtAt}' 2`,
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: withShimPath(shimBin) } },
    )
    assert.equal(sealed.status, 0, sealed.stderr)
  } else if (seal === 'plain') {
    writeFileSync(join(dir, '.complete'), `${JSON.stringify({ sourceCommit: hostSourceCommit })}\n`, 'utf8')
  }
  setMtime(dir, mtimeSec)
  return dir
}

test('try_reuse_web_dist enforces strong .complete seal, rejects tampered sidecar/plain marker/missing chunk, and survives OpenSSH record_dist_reuse_in_complete (OCV5-962 B4)', (t) => {
  const { tmp, repo, shimBin, shaWebA, shaWebB, shaWebAPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(releasesRoot, '.staging-target')
  const shortTarget = shaWebAPlusBackend.slice(0, 9)
  const targetBuiltAt = '20261201-020000'
  const finalRel = join(releasesRoot, `rel-${shortTarget}-${targetBuiltAt}`)
  mkdirSync(releasesRoot, { recursive: true })
  populateReleaseSkeleton(staging, shortTarget)

  // Active release: strong-sealed shaWebB (misses against shaWebAPlusBackend)
  const cur = makeWebRelease(releasesRoot, shimBin, '20261201-010010', shaWebB, 1700000100)
  // Donor #1: lacks .complete -> skipped
  makeWebRelease(releasesRoot, shimBin, '20261201-010009', shaWebA, 1700000095, { seal: 'none' })
  // Donor #2: plain .complete (no strong schema/artifactSha256) + valid sidecar -> MUST MISS!
  makeWebRelease(releasesRoot, shimBin, '20261201-010008', shaWebA, 1700000092, {
    seal: 'plain',
    markerHtml: '<meta name="oc-build" content="plain-unsealed">',
  })
  // Donor #3: strong-sealed for shaWebB, then ONLY sidecar webDistSourceCommit drifted to shaWebA
  //           while dist bytes & webDistTreeSha256 remain consistent -> strong .complete.artifactSha256 MUST CATCH!
  const driftedSidecar = makeWebRelease(releasesRoot, shimBin, '20261201-010007', shaWebB, 1700000090, {
    markerHtml: '<meta name="oc-build" content="drifted-sidecar">',
  })
  const driftedProvPath = join(driftedSidecar, 'packages/web-react/.web-dist-provenance.json')
  const driftedDoc = JSON.parse(readFileSync(driftedProvPath, 'utf8')) as Record<string, unknown>
  driftedDoc.webDistSourceCommit = shaWebA
  writeFileSync(driftedProvPath, `${JSON.stringify(driftedDoc)}\n`, 'utf8')
  setMtime(driftedSidecar, 1700000090)

  // Donor #4: strong-sealed for shaWebA, then lazy chunk deleted afterwards -> MUST MISS!
  const missingChunk = makeWebRelease(releasesRoot, shimBin, '20261201-010006', shaWebA, 1700000085, {
    markerHtml: '<meta name="oc-build" content="missing-chunk">',
  })
  unlinkSync(join(missingChunk, 'packages/web-react/dist/assets/chunk-lazy.js'))
  setMtime(missingChunk, 1700000085)

  // Donor #5: strong-sealed for shaWebA but NO .web-dist-provenance.json -> MUST MISS!
  makeWebRelease(releasesRoot, shimBin, '20261201-010005', shaWebA, 1700000080, {
    recordProvenanceFor: null,
    markerHtml: '<meta name="oc-build" content="no-sidecar">',
  })

  // Donor #6: genuinely strong-sealed donor for shaWebA -> HIT!
  const donor6 = makeWebRelease(releasesRoot, shimBin, '20261201-010004', shaWebA, 1700000060, {
    markerHtml: '<meta name="oc-build" content="donor6-strong">',
  })

  // Execute full positive chain under REAL OpenSSH remote command-string semantics (`bash -c "$*"`)!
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
ssh() { shift; bash -c "$*"; }
try_reuse_web_dist '${staging}' '${cur}' '${shaWebAPlusBackend}'
publish_strong_release '${staging}' '${finalRel}' '${shaWebAPlusBackend}' '${shortTarget}' '${targetBuiltAt}'
record_dist_reuse_in_complete '${finalRel}'
probe="$(release_marker_probe '${finalRel}')"
printf 'FROM=%s\\nOLD=%s\\nPROBE=%s\\n' "$DIST_REUSE_FROM" "$DIST_REUSE_OLD_SHA" "$probe"
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1', PATH: withShimPath(shimBin) } },
  )
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, new RegExp(`FROM=${donor6.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(res.stdout, new RegExp(`OLD=${shaWebA}`))
  assert.match(res.stdout, /^PROBE=strong\t/m)
  assert.equal(
    readFileSync(join(finalRel, 'packages/web-react/dist/index.html'), 'utf8'),
    '<meta name="oc-build" content="donor6-strong">',
  )
  const finalComplete = JSON.parse(readFileSync(join(finalRel, '.complete'), 'utf8')) as {
    schemaVersion: number
    distReuse: { fromRelease: string; fromSourceCommit: string; comparedPaths: string[] }
  }
  assert.equal(finalComplete.schemaVersion, 2)
  assert.equal(finalComplete.distReuse.fromRelease, donor6)
  assert.equal(finalComplete.distReuse.fromSourceCommit, shaWebA)
  assert.ok(finalComplete.distReuse.comparedPaths.includes('packages/web-react'))
  assert.ok(finalComplete.distReuse.comparedPaths.includes('packages/protocol'))
  assert.ok(finalComplete.distReuse.comparedPaths.includes('package-lock.json'))
})

test('try_reuse_web_dist rejects "source B / inherited dist A" and refuses to propagate provenance from unsealed donor (OCV5-962 B4)', (t) => {
  const { tmp, repo, shimBin, shaWebA, shaWebB, shaWebBPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  // Release 1: genuinely strong-sealed dist from shaWebA
  const rel1 = makeWebRelease(releasesRoot, shimBin, '20261201-010001', shaWebA, 1700000050)
  // Release 2: deployed shaWebB WITHOUT --with-dist (inherits dist A from strong-sealed rel1)
  const shortB = shaWebB.slice(0, 9)
  const rel2BuiltAt = '20261201-010002'
  const rel2 = join(releasesRoot, `rel-${shortB}-${rel2BuiltAt}`)
  populateReleaseSkeleton(rel2, shortB)
  mkdirSync(join(rel2, 'packages/web-react'), { recursive: true })
  const prop = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
source '${ARTIFACTS_LIB}'
source '${CACHE_LIB}'
RELEASES_ROOT='${releasesRoot}'
RELEASE_COMPLETE_SCHEMA_VERSION=2
KL_HOST=local-stub
ssh() { shift; bash -c "$*"; }
cp -al '${rel1}/packages/web-react/dist' '${rel2}/packages/web-react/dist'
commercial_propagate_inherited_web_dist_provenance '${rel1}' '${rel2}'
write_strong_release_marker_local '${rel2}' '${shaWebB}' '${shortB}' '${rel2BuiltAt}' 2
`,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: withShimPath(shimBin) } },
  )
  assert.equal(prop.status, 0, prop.stderr)
  setMtime(rel2, 1700000090)

  const rel2Prov = JSON.parse(
    readFileSync(join(rel2, 'packages/web-react/.web-dist-provenance.json'), 'utf8'),
  ) as { webDistSourceCommit: string; origin: string }
  assert.equal(rel2Prov.webDistSourceCommit, shaWebA)
  assert.equal(rel2Prov.origin, 'inherited')

  // Unsealed donor must NEVER propagate provenance during inheritance
  const unsealed = makeWebRelease(releasesRoot, shimBin, '20261201-010003', shaWebA, 1700000095, { seal: 'plain' })
  const inheritedFromUnsealed = join(tmp, 'staging-unsealed-inherit')
  mkdirSync(join(inheritedFromUnsealed, 'packages/web-react'), { recursive: true })
  const propUnsealed = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
source '${ARTIFACTS_LIB}'
source '${CACHE_LIB}'
RELEASES_ROOT='${releasesRoot}'
RELEASE_COMPLETE_SCHEMA_VERSION=2
KL_HOST=local-stub
ssh() { shift; bash -c "$*"; }
cp -al '${unsealed}/packages/web-react/dist' '${inheritedFromUnsealed}/packages/web-react/dist'
commercial_propagate_inherited_web_dist_provenance '${unsealed}' '${inheritedFromUnsealed}'
`,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: withShimPath(shimBin) } },
  )
  assert.equal(propUnsealed.status, 0, propUnsealed.stderr)
  assert.equal(
    existsSync(join(inheritedFromUnsealed, 'packages/web-react/.web-dist-provenance.json')),
    false,
    'unsealed donor must NOT propagate .web-dist-provenance.json',
  )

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
ssh() { shift; bash -c "$*"; }
try_reuse_web_dist '${staging}' '${rel1}' '${shaWebBPlusBackend}'
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1', PATH: withShimPath(shimBin) } },
  )
  assert.notEqual(res.status, 0, 'source B / inherited dist A must NEVER satisfy a web B build target')
})

test('try_reuse_web_dist does not scan beyond RELEASES_KEEP (6) strong-sealed historical donors', (t) => {
  const { tmp, repo, shimBin, shaWebA, shaWebB, shaWebAPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  const cur = makeWebRelease(releasesRoot, shimBin, '20261201-010020', shaWebB, 1700000200)
  for (let i = 1; i <= 6; i += 1) {
    makeWebRelease(releasesRoot, shimBin, `20261201-01001${i}`, shaWebB, 1700000190 - i * 10)
  }
  makeWebRelease(releasesRoot, shimBin, '20261201-010001', shaWebA, 1700000050)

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
ssh() { shift; bash -c "$*"; }
try_reuse_web_dist '${staging}' '${cur}' '${shaWebAPlusBackend}'
`,
    ],
    { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1', PATH: withShimPath(shimBin) } },
  )
  assert.notEqual(res.status, 0, '7th historical donor must not be reused beyond RELEASES_KEEP=6')
})

test('try_reuse_runtime_release probes remote Bun via shared hotcfg_rmt over OpenSSH strings and ignores controller OC_BUN_BIN (OCV5-962 B5/B6)', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-runtime-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const hotcfgRoot = join(tmp, 'runtime-releases')
  const remoteHome = join(tmp, 'remote-home')
  const remoteBin1314 = join(tmp, 'remote-bin-1314')
  const remoteBin1315 = join(tmp, 'remote-bin-1315')
  const remoteBinNoBun = join(tmp, 'remote-bin-nobun')
  const controllerBun = join(tmp, 'controller-fake-bun')
  for (const d of [hotcfgRoot, remoteHome, remoteBin1314, remoteBin1315, remoteBinNoBun]) {
    mkdirSync(d, { recursive: true })
  }
  // Populate remoteBinNoBun with ONLY basic shell utilities (explicitly no bun binary anywhere on PATH)
  const seedNoBun = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `for cmd in bash sh env cat chmod mkdir dirname tr rm mv cp; do
         p="$(command -v "$cmd" || true)"
         [[ -n "$p" ]] && ln -sf "$p" '${remoteBinNoBun}/'"$cmd"
       done`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(seedNoBun.status, 0, seedNoBun.stderr)

  writeFileSync(join(remoteBin1314, 'bun'), '#!/usr/bin/env bash\necho "1.3.14"\n', 'utf8')
  chmodSync(join(remoteBin1314, 'bun'), 0o755)
  writeFileSync(join(remoteBin1315, 'bun'), '#!/usr/bin/env bash\necho "1.3.15"\n', 'utf8')
  chmodSync(join(remoteBin1315, 'bun'), 0o755)
  writeFileSync(controllerBun, '#!/usr/bin/env bash\necho "9.9.9"\n', 'utf8')
  chmodSync(controllerBun, 0o755)

  const baseDigestWant = '1'.repeat(64)
  const baseDigestOther = '2'.repeat(64)
  const fakeSha = 'a'.repeat(40)
  const fakeImg = `sha256:${'f'.repeat(64)}`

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
ssh() { shift; bash -c "$*"; }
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

  const prev = makeRealRuntimeRelease('rel-active', {
    baseDigest: baseDigestOther,
    bunVer: '1.3.14',
    mtimeSec: 1700000200,
  })
  const corruptByte = makeRealRuntimeRelease('rel-corrupt-byte', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000190,
  })
  writeFileSync(join(corruptByte, 'packages/mcp-memory/dist/oc-memory-mcp.cjs'), 'module.exports = { ok: 9 };\n', 'utf8')
  setMtime(corruptByte, 1700000190)

  const badMode = makeRealRuntimeRelease('rel-bad-mode', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000180,
  })
  chmodSync(join(badMode, 'bin/helper.sh'), 0o644)
  setMtime(badMode, 1700000180)

  makeRealRuntimeRelease('rel-missing-mcp', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000170,
    omitMcpCjs: true,
  })
  makeRealRuntimeRelease('rel-bad-cc5', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000160,
    breakCc5: true,
  })
  makeRealRuntimeRelease('rel-legacy-v3', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000150,
    legacyV3Only: true,
  })
  const healthy6 = makeRealRuntimeRelease('rel-healthy-6', {
    baseDigest: baseDigestWant,
    bunVer: '1.3.14',
    mtimeSec: 1700000140,
  })

  // Real hotcfg_rmt over OpenSSH command-string mock! Notice controller OC_BUN_BIN=9.9.9
  // is stripped when crossing ssh (just like real SSH to kl-mirror) so remote uses its OWN PATH.
  const runRuntimeReuse = (remotePath: string, controllerOcBun: string) =>
    spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
OC_HOTCFG_RELEASES_ROOT='${hotcfgRoot}'
HOTCFG_REMOTE_LIB='${tmp}/shipped-runtime-lib.sh'
RELEASES_KEEP=6
KL_HOST=local-stub
export OC_BUN_BIN='${controllerOcBun}'
ssh() {
  shift
  env -u OC_BUN_BIN HOME='${remoteHome}' PATH='${remotePath}' bash -c "$*"
}
compute_runtime_input_digest() { printf '%s' '${baseDigestWant}'; }
try_reuse_runtime_release '${fakeSha}' '${fakeImg}' '${prev}'
printf 'BUILT=%s\\n' "$BUILT_RUNTIME_RELEASE"
`,
      ],
      { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
    )

  const sysPath = '/usr/local/bin:/usr/bin:/bin'
  // Positive 1 (B6): NO OC_BUN_BIN set anywhere, Bun 1.3.14 only on remote PATH -> succeeds via OpenSSH string!
  const hitDefault = runRuntimeReuse(`${remoteBin1314}:${sysPath}`, '')
  assert.equal(hitDefault.status, 0, hitDefault.stderr)
  assert.match(hitDefault.stdout, new RegExp(`BUILT=${healthy6.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  // Positive 2 (B6): Controller OC_BUN_BIN=9.9.9 differs from remote default 1.3.14 -> MUST follow remote 1.3.14!
  const hitControllerOverrideIgnored = runRuntimeReuse(`${remoteBin1314}:${sysPath}`, controllerBun)
  assert.equal(hitControllerOverrideIgnored.status, 0, hitControllerOverrideIgnored.stderr)
  assert.match(
    hitControllerOverrideIgnored.stdout,
    new RegExp(`BUILT=${healthy6.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  )

  // Negative 1 (B6): Remote host upgraded to Bun 1.3.15 -> MUST NOT reuse Bun 1.3.14 donor!
  const bunMismatch = runRuntimeReuse(`${remoteBin1315}:${sysPath}`, '')
  assert.notEqual(
    bunMismatch.status,
    0,
    'upgraded remote host Bun 1.3.15 must NEVER reuse a runtime release built with Bun 1.3.14',
  )

  // Negative 2 (B6): Remote host has no Bun in ~/.bun/bin/bun or PATH -> MUST fail closed!
  const noBun = runRuntimeReuse(remoteBinNoBun, controllerBun)
  assert.notEqual(noBun.status, 0, 'missing remote Bun must fail closed even when controller OC_BUN_BIN is set')
})

test('B5 end-to-end: corrupted prev (chmod loss & node_modules byte corruption) with NO healthy donor never hardlinks prev or returns corrupt target', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-runtime-e2e-b5-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const shimBin = makeNonRootChownStatShim(tmp)
  const remoteHome = join(tmp, 'remote-home')
  const remoteBin = join(tmp, 'remote-bin')
  mkdirSync(remoteHome, { recursive: true })
  mkdirSync(remoteBin, { recursive: true })
  writeFileSync(join(remoteBin, 'bun'), '#!/usr/bin/env bash\necho "1.3.14"\n', 'utf8')
  chmodSync(join(remoteBin, 'bun'), 0o755)

  const fakeSha = 'b'.repeat(40)
  const fakeImg = `sha256:${'e'.repeat(64)}`
  const baseDigest = '3'.repeat(64)

  const runScenario = (mode: 'chmod-loss' | 'dep-byte-corrupt') => {
    const scenDir = join(tmp, mode)
    const hotcfgRoot = join(scenDir, 'releases')
    mkdirSync(hotcfgRoot, { recursive: true })

    // Helper script that populates a clean runtime staging dir with minimal builders
    const prepareStagingScript = `
prepare_clean_staging() {
  local stg="$1"
  mkdir -p "$stg/packages/cli/scripts" "$stg/packages/cli/dist" \\
           "$stg/packages/mcp-memory/scripts" "$stg/packages/mcp-memory/dist" \\
           "$stg/packages/gateway/src" "$stg/packages/gateway/dist" \\
           "$stg/claude-code-best/dist" "$stg/bin"
  printf '{"name":"openclaude","version":"1.0.0"}\\n' > "$stg/package.json"
  printf '{"lockfileVersion":3}\\n' > "$stg/package-lock.json"
  printf '{"flavor":"commercial"}\\n' > "$stg/flavor.manifest.json"
  printf 'export function runCc5StdioBridge() { return true; }\\n' > "$stg/packages/gateway/src/cc5StdioBridge.ts"
  printf 'console.log("ccb");\\n' > "$stg/claude-code-best/dist/cli.js"
  printf '#!/usr/bin/env bash\\necho ok\\n' > "$stg/bin/helper.sh"
  chmod 0755 "$stg/bin/helper.sh"
  cat > "$stg/packages/cli/scripts/build-container-gateway.sh" <<'EOF'
#!/usr/bin/env bash
set -e
mkdir -p packages/cli/dist packages/gateway/dist
printf 'export const cli = 1;\\n' > packages/cli/dist/index.js
: > packages/cli/dist/.precompiled-ok
printf 'export function runCc5StdioBridge() { return true; }\\n' > packages/gateway/dist/cc5StdioBridge.js
EOF
  cat > "$stg/packages/mcp-memory/scripts/build-oc-memory-cli.sh" <<'EOF'
#!/usr/bin/env bash
set -e
mkdir -p packages/mcp-memory/dist
printf 'module.exports = { cli: 1 };\\n' > packages/mcp-memory/dist/oc-memory.cjs
EOF
  cat > "$stg/packages/mcp-memory/scripts/build-oc-memory-mcp.sh" <<'EOF'
#!/usr/bin/env bash
set -e
mkdir -p packages/mcp-memory/dist
printf 'module.exports = { mcp: 1 };\\n' > packages/mcp-memory/dist/oc-memory-mcp.cjs
EOF
  chmod 0755 "$stg/packages/cli/scripts/build-container-gateway.sh" \\
             "$stg/packages/mcp-memory/scripts/build-oc-memory-cli.sh" \\
             "$stg/packages/mcp-memory/scripts/build-oc-memory-mcp.sh"
}
`

    const script = `
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
source '${RUNTIME_LIB}'
OC_HOTCFG_RELEASES_ROOT='${hotcfgRoot}'
HOTCFG_REMOTE_LIB='${scenDir}/shipped-runtime-lib.sh'
RELEASES_KEEP=6
KL_HOST=local-stub
${prepareStagingScript}

# Override only the heavy docker/bun external builders so finalize runs hermetic & deterministic
oc_hotcfg_install_deps_in_image() {
  local stg="$1"
  mkdir -p "$stg/node_modules/pkg"
  printf 'module.exports = { clean: true };\\n' > "$stg/node_modules/pkg/index.js"
  chmod 0644 "$stg/node_modules/pkg/index.js"
  printf 'INSTALLED\\n' >> '${scenDir}/install.log'
}
oc_hotcfg_build_ccb_dist() {
  local stg="$1"
  local bun ver
  bun="$(oc_hotcfg_resolve_bun_bin)" || return 1
  ver="$("$bun" --version | tr -d '\\r\\n')"
  mkdir -p "$stg/claude-code-best/dist"
  printf 'console.log("ccb");\\n' > "$stg/claude-code-best/dist/cli.js"
  printf '%s\\t%s\\n' "$ver" 'ccb-key-1'
}

# 1. Build initial clean runtime release rel-<digest>
stg1='${hotcfgRoot}/.staging-1'
prepare_clean_staging "$stg1"
rel1="$(OC_HOTCFG_RELEASES_ROOT='${hotcfgRoot}' oc_hotcfg_finalize_release "$stg1" '${fakeImg}' '${fakeSha}' '' 'model_authority_v1')"
ssh() {
  shift
  env -u OC_BUN_BIN HOME='${remoteHome}' PATH='${withShimPath(shimBin, `${remoteBin}:/usr/local/bin:/usr/bin:/bin`)}' bash -c "$*"
}
commercial_record_runtime_input_digest "$rel1" '${baseDigest}' '${fakeImg}' '${fakeSha}' '1.3.14'
rm -f '${scenDir}/install.log'

# 2. Corrupt rel1 in-place (NO other healthy donor exists!)
if [[ '${mode}' == 'chmod-loss' ]]; then
  chmod 0644 "$rel1/bin/helper.sh"
else
  printf 'module.exports = { clean: XXXX };\\n' > "$rel1/node_modules/pkg/index.js"
fi

# 3. Run try_reuse_runtime_release -> MUST reject rel1 and set RUNTIME_REUSE_PREV_CORRUPT=1
compute_runtime_input_digest() { printf '%s' '${baseDigest}'; }
if try_reuse_runtime_release '${fakeSha}' '${fakeImg}' "$rel1"; then
  echo "FATAL: corrupted prev must never be reused" >&2
  exit 99
fi
[[ "$RUNTIME_REUSE_PREV_CORRUPT" == 1 ]] || { echo "FATAL: expected RUNTIME_REUSE_PREV_CORRUPT=1" >&2; exit 98; }

# 4. Run fallback finalize EVEN IF corrupted rel1 is passed as prev (tests BOTH deploy clear AND finalize defense-in-depth):
#    - must NOT hardlink corrupted node_modules from rel1 (must run fresh install)
#    - must detect existing target rel-<digest> is corrupt via FULL manifest+mode check
#    - must quarantine corrupt target and atomically install clean staging at rel-<digest>
stg2='${hotcfgRoot}/.staging-2'
prepare_clean_staging "$stg2"
rel2="$(OC_HOTCFG_RELEASES_ROOT='${hotcfgRoot}' oc_hotcfg_finalize_release "$stg2" '${fakeImg}' '${fakeSha}' "$rel1" 'model_authority_v1')"
oc_hotcfg_verify_manifest_full "$rel2"
printf 'REL1=%s\\nREL2=%s\\n' "$rel1" "$rel2"
`

    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ALLOW_ANY_BRANCH: '1',
        HOME: remoteHome,
        PATH: withShimPath(shimBin, `${remoteBin}:${process.env.PATH ?? '/usr/bin:/bin'}`),
      },
    })
    assert.equal(res.status, 0, `${mode} failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)

    const rel1Match = /^REL1=(.+)$/m.exec(res.stdout)
    const rel2Match = /^REL2=(.+)$/m.exec(res.stdout)
    assert.ok(rel1Match && rel2Match, res.stdout)
    const finalRel = rel2Match[1]!
    // Clean install MUST have run (corrupted prev node_modules was NOT hardlinked!)
    assert.equal(existsSync(join(scenDir, 'install.log')), true, `${mode}: must run fresh install, never hardlink corrupt prev`)
    // Corrupted target MUST have been quarantined
    const entries = readdirSync(hotcfgRoot)
    assert.ok(
      entries.some((e) => e.includes('.corrupt.')),
      `${mode}: expected quarantined .corrupt.* directory in ${entries.join(', ')}`,
    )
    // Delivered final release MUST have intact bytes AND intact executable bit!
    assert.equal(
      readFileSync(join(finalRel, 'node_modules/pkg/index.js'), 'utf8'),
      'module.exports = { clean: true };\n',
      `${mode}: delivered node_modules file must be clean`,
    )
    assert.equal(
      statSync(join(finalRel, 'bin/helper.sh')).mode & 0o777,
      0o755,
      `${mode}: delivered helper.sh must retain 0755 executable mode`,
    )
  }

  runScenario('chmod-loss')
  runScenario('dep-byte-corrupt')
})

test('commercial_reuse_donor_node_modules rejects missing nested workspace deps and hardlinks complete donors', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-commercial-nm-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0

  const lockJson = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'openclaude' },
      'packages/web-react': { name: '@openclaude/web-react', dependencies: { '@openuidev/react-lang': '1.3.1' } },
      'packages/web-react/node_modules/@openuidev/react-lang': { version: '1.3.1' },
      'packages/gateway': { name: '@openclaude/gateway', dependencies: { protobufjs: '8.8.0' } },
      'packages/gateway/node_modules/protobufjs': { version: '8.8.0' },
    },
  })

  const incompleteDonor = join(tmp, 'donor-incomplete')
  writeRel(incompleteDonor, 'package-lock.json', lockJson)
  writeRel(incompleteDonor, 'node_modules/root-pkg/package.json', '{"name":"root-pkg","version":"1.0.0"}\n')

  const completeDonor = join(tmp, 'donor-complete')
  writeRel(completeDonor, 'package-lock.json', lockJson)
  writeRel(completeDonor, 'node_modules/root-pkg/package.json', '{"name":"root-pkg","version":"1.0.0"}\n')
  writeRel(
    completeDonor,
    'packages/web-react/node_modules/@openuidev/react-lang/package.json',
    '{"name":"@openuidev/react-lang","version":"1.3.1"}\n',
  )
  writeRel(
    completeDonor,
    'packages/gateway/node_modules/protobufjs/package.json',
    '{"name":"protobufjs","version":"8.8.0"}\n',
  )

  const staging = join(tmp, 'staging')
  writeRel(staging, 'package-lock.json', lockJson)
  mkdirSync(join(staging, 'packages/web-react'), { recursive: true })
  mkdirSync(join(staging, 'packages/gateway'), { recursive: true })

  const deploySrc = readFileSync(DEPLOY_SH, 'utf8')
  const fnStart = deploySrc.indexOf('  _commercial_reuse_donor_node_modules() {')
  const fnEnd = deploySrc.indexOf('\n  if [[ -n "$cur" ]] && _commercial_reuse_donor_node_modules', fnStart)
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'must extract _commercial_reuse_donor_node_modules from deploy-v5.sh')
  const helperSrc = deploySrc.slice(fnStart, fnEnd)
  const script = `
set -Eeuo pipefail
KL_HOST=local-mock
ssh() {
  shift
  "$@"
}
${helperSrc}

if _commercial_reuse_donor_node_modules '${incompleteDonor}' '${staging}' '${uid}' '${gid}' 'bad-donor'; then
  echo 'UNEXPECTED_INCOMPLETE_ACCEPT' >&2
  exit 99
fi
[[ ! -e '${staging}/node_modules' ]] || { echo 'LEFTOVER_ROOT_NM' >&2; exit 98; }

_commercial_reuse_donor_node_modules '${completeDonor}' '${staging}' '${uid}' '${gid}' 'ok-donor'
`

  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' })
  assert.equal(res.status, 0, `STDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)
  assert.match(res.stderr, /donor 缺少可信嵌套依赖目录 packages\/gateway\/node_modules|donor 缺少可信嵌套依赖目录 packages\/web-react\/node_modules/)
  assert.match(res.stderr, /ok-donor/)
  assert.equal(existsSync(join(staging, 'node_modules/root-pkg/package.json')), true)
  assert.equal(
    existsSync(join(staging, 'packages/web-react/node_modules/@openuidev/react-lang/package.json')),
    true,
  )
  assert.equal(
    existsSync(join(staging, 'packages/gateway/node_modules/protobufjs/package.json')),
    true,
  )
  // Verify real hardlink (same inode) for nested workspace file
  assert.equal(
    statSync(join(staging, 'packages/web-react/node_modules/@openuidev/react-lang/package.json')).ino,
    statSync(join(completeDonor, 'packages/web-react/node_modules/@openuidev/react-lang/package.json')).ino,
  )
})
