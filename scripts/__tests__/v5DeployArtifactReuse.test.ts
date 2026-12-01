import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const DEPLOY_SH = join(ROOT, 'scripts/deploy-v5.sh')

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

  // Revert web-react back to A, change only backend -> matches shaWebA web inputs, not shaWebB!
  writeRel(repo, 'packages/web-react/src/App.tsx', 'export const App = "A"\n')
  writeRel(repo, 'packages/commercial/src/server.ts', 'export const s = 2\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'web A + backend change')
  const shaWebAPlusBackend = git(repo, 'rev-parse', 'HEAD')

  return { tmp, repo, shaWebA, shaWebB, shaWebAPlusBackend }
}

function makeWebRelease(
  releasesRoot: string,
  name: string,
  sourceCommit: string,
  mtimeSec: number,
  opts: { complete?: boolean; markerHtml?: string } = {},
): string {
  const dir = join(releasesRoot, name)
  mkdirSync(join(dir, 'packages/web-react/dist'), { recursive: true })
  writeFileSync(
    join(dir, 'packages/web-react/dist/index.html'),
    opts.markerHtml ?? `<meta name="oc-build" content="${name}">\n`,
    'utf8',
  )
  if (opts.complete !== false) {
    writeFileSync(join(dir, '.complete'), `${JSON.stringify({ sourceCommit })}\n`, 'utf8')
  }
  setMtime(dir, mtimeSec)
  return dir
}

test('try_reuse_web_dist falls back from active miss to recent historical donor #2..#6 and skips incomplete releases', (t) => {
  const { tmp, repo, shaWebA, shaWebB, shaWebAPlusBackend } = initWebRepo(t)
  const releasesRoot = join(tmp, 'releases')
  const staging = join(tmp, 'staging')
  mkdirSync(releasesRoot, { recursive: true })
  mkdirSync(staging, { recursive: true })

  // Active release has shaWebB (will miss against shaWebAPlusBackend)
  const cur = makeWebRelease(releasesRoot, 'rel-active', shaWebB, 1700000100)
  // Newer historical release #1 matches shaWebA EXCEPT it lacks .complete -> MUST be skipped!
  makeWebRelease(releasesRoot, 'rel-incomplete', shaWebA, 1700000090, {
    complete: false,
    markerHtml: '<meta name="oc-build" content="incomplete">',
  })
  // Historical complete releases #2 and #3 have shaWebB (miss)
  makeWebRelease(releasesRoot, 'rel-hist-2', shaWebB, 1700000080)
  makeWebRelease(releasesRoot, 'rel-hist-3', shaWebB, 1700000070)
  // Historical complete release #4 has shaWebA (HIT!)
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
  // 7th historical complete release matches shaWebA but is beyond the 6-donor window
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

test('try_reuse_runtime_release falls back to recent historical donor #2..#6, skips corrupt/incomplete, and respects limit 6', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-v5-runtime-reuse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const hotcfgRoot = join(tmp, 'runtime-releases')
  mkdirSync(hotcfgRoot, { recursive: true })

  const wantDigest = '1'.repeat(64)
  const otherDigest = '2'.repeat(64)
  const fakeSha = 'a'.repeat(40)
  const fakeImg = `sha256:${'f'.repeat(64)}`

  const makeRt = (name: string, digest: string | null, mtimeSec: number): string => {
    const dir = join(hotcfgRoot, name)
    mkdirSync(dir, { recursive: true })
    if (digest !== null) {
      writeFileSync(join(dir, 'MANIFEST.json'), `${JSON.stringify({ inputDigest: digest })}\n`, 'utf8')
    }
    setMtime(dir, mtimeSec)
    return dir
  }

  const prev = makeRt('rel-active', otherDigest, 1700000200)
  // Missing MANIFEST.json -> skipped
  makeRt('rel-incomplete', null, 1700000190)
  // Matching digest #1 but fails oc_hotcfg_verify_manifest_sampled -> skipped
  const badSample = makeRt('rel-bad-sample', wantDigest, 1700000180)
  // Non-matching #2..#4
  makeRt('rel-miss-2', otherDigest, 1700000170)
  makeRt('rel-miss-3', otherDigest, 1700000160)
  makeRt('rel-miss-4', otherDigest, 1700000150)
  // Matching & healthy #5 (within top 6 complete historical releases) -> HIT!
  const good5 = makeRt('rel-good-5', wantDigest, 1700000140)

  const runRuntimeReuse = (prevRel: string) =>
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
RELEASES_KEEP=6
KL_HOST=local-stub
ssh() { shift; if [[ $# == 1 ]]; then bash -c "$1"; else "$@"; fi; }
compute_runtime_input_digest() { printf '%s' '${wantDigest}'; }
hotcfg_rmt() {
  local fn="$1" target="$2"
  [[ "$fn" == "oc_hotcfg_verify_manifest_sampled" ]] || return 1
  [[ "$target" != '${badSample}' ]]
}
try_reuse_runtime_release '${fakeSha}' '${fakeImg}' '${prevRel}'
printf 'BUILT=%s\\n' "$BUILT_RUNTIME_RELEASE"
`,
      ],
      { encoding: 'utf8', env: { ...process.env, ALLOW_ANY_BRANCH: '1' } },
    )

  const hit = runRuntimeReuse(prev)
  assert.equal(hit.status, 0, hit.stderr)
  assert.match(hit.stdout, new RegExp(`BUILT=${good5.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  // Now push good5 past window of 6 by adding 2 newer non-matching releases -> must miss
  makeRt('rel-miss-new-1', otherDigest, 1700000195)
  makeRt('rel-miss-new-2', otherDigest, 1700000194)
  const miss = runRuntimeReuse(prev)
  assert.notEqual(miss.status, 0, 'matching release outside top 6 must not be reused')
})
