import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readMasterReleaseLibSourceSync } from '../lib/masterReleaseLibSource.ts'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const MASTER_LIB = readMasterReleaseLibSourceSync(ROOT)
const P0_WEB_LIB = readFileSync(join(ROOT, 'scripts/v5-selfhost-p0-web-lib.sh'), 'utf8')
const TRAIN_GUARDS = join(ROOT, 'scripts/lib/v5-selfhost-train-guards.sh')
const LANE_POLICY = join(ROOT, 'scripts/lib/v5-selfhost-lane-policy.sh')
const DEPLOY_SH = readFileSync(join(ROOT, 'scripts/deploy-v5-selfhost.sh'), 'utf8')
const TIMER_CJS = join(ROOT, 'scripts/lib/v5-selfhost-tsc-timer.cjs')
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0

const q = (s: string) => `'${String(s).replaceAll("'", "'\\''")}'`

function extractFn(src: string, name: string): string {
  const m = src.match(new RegExp(`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?^\\}(?=\\n(?:\\n|$))`, 'm'))
  assert.ok(m, `function not found: ${name}`)
  return m[0]!
}

function extractFrontendJob(): string {
  const bmr = extractFn(MASTER_LIB, 'build_master_release')
  const start = bmr.indexOf('  master_job_frontend() {')
  const end = bmr.indexOf('  local job ', start)
  assert.ok(start >= 0 && end > start, 'master_job_frontend slice not found')
  return bmr.slice(start, end)
}

function safeTempDir(t: { after(fn: () => void): void }, prefix: string): string {
  const parent = asRoot && existsSync('/root') ? '/root' : tmpdir()
  const dir = mkdtempSync(join(parent, prefix))
  chmodSync(dir, 0o700)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runBash(script: string, env: Record<string, string | undefined> = {}, cwd?: string) {
  return spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', script], {
    env: {
      PATH: process.env.PATH,
      HOME: cwd ?? tmpdir(),
      LC_ALL: 'C.UTF-8',
      // OCV5-1165: default required CI is now v5-ci.yml; these referee fixtures model the legacy three-workflow set.
      OC_V5_CI_REQUIRED_WORKFLOWS: 'V5 selfhost gates,V5 selfhost release gates,V5 selfhost commercial',
      ...env,
    },
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

describe('Direction #4: frontend parallel build, CI-green tsc skip & p0web tsbuildinfo cache', () => {
  test('master_job_frontend runs tsc -b || vite build in parallel, saves buildinfo, and fails closed on either error', (t) => {
    const dir = safeTempDir(t, 'oc-web-par-')
    const cacheDir = join(dir, 'tsc-cache')
    const frontendFn = extractFrontendJob()
    const seedFn = extractFn(MASTER_LIB, 'master_seed_frontend_buildinfo')
    const saveFn = extractFn(MASTER_LIB, 'master_save_frontend_buildinfo')
    const sha = 'a'.repeat(40)

    const mkStaging = (
      name: string,
      opts: {
        tscRc?: number
        viteRc?: number
        tscSleepMs?: number
        viteSleepMs?: number
        infoText?: string
      },
    ) => {
      const st = join(dir, name)
      mkdirSync(join(st, 'packages/web-react/src'), { recursive: true })
      mkdirSync(join(st, 'node_modules/.bin'), { recursive: true })
      const tscLog = join(dir, `${name}-tsc.log`)
      const viteLog = join(dir, `${name}-vite.log`)
      writeFileSync(
        join(st, 'node_modules/.bin/tsc'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const t0 = Date.now();
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${opts.tscSleepMs ?? 400});
const t1 = Date.now();
fs.writeFileSync(${JSON.stringify(tscLog)}, JSON.stringify({ t0, t1 }));
if (${opts.tscRc ?? 0} === 0) {
  fs.writeFileSync('tsconfig.tsbuildinfo', ${JSON.stringify(opts.infoText ?? 'fresh-parallel-buildinfo\n')});
}
if (process.env.OC_V5_SELFHOST_TSC_TIMER_FILE) {
  fs.writeFileSync(process.env.OC_V5_SELFHOST_TSC_TIMER_FILE, '0.400\\n');
}
process.exit(${opts.tscRc ?? 0});
`,
      )
      chmodSync(join(st, 'node_modules/.bin/tsc'), 0o755)
      writeFileSync(
        join(st, 'node_modules/.bin/vite'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const t0 = Date.now();
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${opts.viteSleepMs ?? 400});
const t1 = Date.now();
fs.writeFileSync(${JSON.stringify(viteLog)}, JSON.stringify({ t0, t1 }));
if (${opts.viteRc ?? 0} === 0) {
  fs.mkdirSync('dist', { recursive: true });
  fs.writeFileSync('dist/index.html', '<meta name="oc-build" content="0123456789abcdef">');
}
process.exit(${opts.viteRc ?? 0});
`,
      )
      chmodSync(join(st, 'node_modules/.bin/vite'), 0o755)
      return { st, tscLog, viteLog }
    }

    const invoke = (st: string, tmp: string, extra = '') => {
      mkdirSync(tmp, { recursive: true })
      const scriptDir = join(dir, 'scripts')
      mkdirSync(join(scriptDir, 'lib'), { recursive: true })
      writeFileSync(join(scriptDir, 'lib/v5-selfhost-tsc-timer.cjs'), readFileSync(TIMER_CJS))
      return runBash(
        `
SCRIPT_DIR=${q(scriptDir)}
staging=${q(st)}
MASTER_GATE_TMPDIR=${q(tmp)}
OC_V5_TSC_CACHE_DIR=${q(cacheDir)}
full_sha=${q(sha)}
donor=""
WEB_DIST_REUSE_RECORD=.web-dist-reuse.json
mlog() { echo "$*" >&2; }
master_web_dist_key() { :; }
write_web_dist_reuse_record() { :; }
${seedFn}
${saveFn}
${frontendFn}
${extra}
master_job_frontend
`,
        {},
        dir,
      )
    }

    // 1) Parallel happy path: both overlap in time and save tsbuildinfo.
    const s1 = mkStaging('st-ok', { tscSleepMs: 450, viteSleepMs: 450, infoText: 'par-info-1\n' })
    const r1 = invoke(s1.st, join(dir, 'tmp-1'))
    assert.equal(r1.status, 0, r1.stdout + r1.stderr)
    const tscT = JSON.parse(readFileSync(s1.tscLog, 'utf8'))
    const viteT = JSON.parse(readFileSync(s1.viteLog, 'utf8'))
    assert.ok(
      Math.max(tscT.t0, viteT.t0) < Math.min(tscT.t1, viteT.t1),
      `tsc (${JSON.stringify(tscT)}) and vite (${JSON.stringify(viteT)}) must overlap in parallel`,
    )
    assert.equal(readFileSync(join(cacheDir, 'web-react.tsbuildinfo'), 'utf8'), 'par-info-1\n')

    // 2) tsc fails while vite succeeds -> fail-closed, cache untouched.
    const s2 = mkStaging('st-tsc-fail', { tscRc: 2, viteRc: 0, tscSleepMs: 50, viteSleepMs: 50 })
    const r2 = invoke(s2.st, join(dir, 'tmp-2'))
    assert.notEqual(r2.status, 0, 'tsc failure must fail master_job_frontend')
    assert.match(r2.stderr, /tsc=2 vite=0/)
    assert.equal(readFileSync(join(cacheDir, 'web-react.tsbuildinfo'), 'utf8'), 'par-info-1\n')

    // 3) vite fails while tsc succeeds -> waits for tsc, saves fresh tsbuildinfo, still fails closed.
    const s3 = mkStaging('st-vite-fail', {
      tscRc: 0,
      viteRc: 3,
      tscSleepMs: 150,
      viteSleepMs: 20,
      infoText: 'par-info-after-vite-fail\n',
    })
    const r3 = invoke(s3.st, join(dir, 'tmp-3'))
    assert.notEqual(r3.status, 0, 'vite failure must fail master_job_frontend')
    assert.match(r3.stderr, /tsc=0 vite=3/)
    assert.equal(
      readFileSync(join(cacheDir, 'web-react.tsbuildinfo'), 'utf8'),
      'par-info-after-vite-fail\n',
    )
  })

  test('master_job_frontend skips local tsc -b ONLY on Full Lane with same-SHA OC_V5_CI_GREEN_SHA', (t) => {
    const dir = safeTempDir(t, 'oc-web-ciskip-')
    const frontendFn = extractFrontendJob()
    const seedFn = extractFn(MASTER_LIB, 'master_seed_frontend_buildinfo')
    const saveFn = extractFn(MASTER_LIB, 'master_save_frontend_buildinfo')
    const sha = 'b'.repeat(40)
    const otherSha = 'c'.repeat(40)

    const runCase = (name: string, envBlock: string) => {
      const st = join(dir, name)
      const tmp = join(dir, `tmp-${name}`)
      const tscMarker = join(dir, `${name}-tsc-ran`)
      mkdirSync(join(st, 'packages/web-react'), { recursive: true })
      mkdirSync(join(st, 'node_modules/.bin'), { recursive: true })
      mkdirSync(tmp, { recursive: true })
      writeFileSync(
        join(st, 'node_modules/.bin/tsc'),
        `#!/usr/bin/env bash\ntouch ${q(tscMarker)}\necho '0.123' >"\${OC_V5_SELFHOST_TSC_TIMER_FILE:-/dev/null}"\n`,
      )
      chmodSync(join(st, 'node_modules/.bin/tsc'), 0o755)
      writeFileSync(
        join(st, 'node_modules/.bin/vite'),
        `#!/usr/bin/env bash\nmkdir -p dist\necho '<meta name="oc-build" content="0123456789abcdef">' >dist/index.html\n`,
      )
      chmodSync(join(st, 'node_modules/.bin/vite'), 0o755)
      const r = runBash(
        `
SCRIPT_DIR=${q(join(ROOT, 'scripts'))}
staging=${q(st)}
MASTER_GATE_TMPDIR=${q(tmp)}
full_sha=${q(sha)}
donor=""
WEB_DIST_REUSE_RECORD=.web-dist-reuse.json
mlog() { echo "$*" >&2; }
master_web_dist_key() { :; }
write_web_dist_reuse_record() { :; }
${seedFn}
${saveFn}
${frontendFn}
${envBlock}
master_job_frontend
`,
        {},
        dir,
      )
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return {
        tscRan: existsSync(tscMarker),
        stderr: r.stderr,
        result: readFileSync(join(tmp, 'frontend.result'), 'utf8').trim(),
      }
    }

    // Full Lane + matching OC_V5_CI_GREEN_SHA -> skips local tsc -b
    const fullMatch = runCase(
      'full-match',
      `SELFHOST_EFFECTIVE_LANE=full\nOC_V5_CI_GREEN_SHA=${q(sha)}`,
    )
    assert.equal(fullMatch.tscRan, false, 'Full Lane + same SHA CI green must skip local tsc -b')
    assert.match(fullMatch.stderr, /跳过本地重复 tsc -b/)
    assert.equal(fullMatch.result.split(' ')[2], '0')

    // Full Lane + OC_V5_FORCE_LOCAL_WEB_TSC=1 -> runs local tsc -b
    const fullForced = runCase(
      'full-forced',
      `SELFHOST_EFFECTIVE_LANE=full\nOC_V5_CI_GREEN_SHA=${q(sha)}\nOC_V5_FORCE_LOCAL_WEB_TSC=1`,
    )
    assert.equal(fullForced.tscRan, true, 'OC_V5_FORCE_LOCAL_WEB_TSC=1 must force local tsc -b')

    // Full Lane + mismatched SHA -> runs local tsc -b
    const fullMismatch = runCase(
      'full-mismatch',
      `SELFHOST_EFFECTIVE_LANE=full\nOC_V5_CI_GREEN_SHA=${q(otherSha)}`,
    )
    assert.equal(fullMismatch.tscRan, true, 'Mismatched CI SHA must NOT skip local tsc -b')

    // Fast Lane + matching SHA -> runs local tsc -b
    const fastMatch = runCase(
      'fast-match',
      `SELFHOST_EFFECTIVE_LANE=fast\nOC_V5_CI_GREEN_SHA=${q(sha)}`,
    )
    assert.equal(fastMatch.tscRan, true, 'Fast Lane must NEVER skip local tsc -b')
  })

  test('p0web_build wires master_seed_frontend_buildinfo before tsc and master_save_frontend_buildinfo after tsc succeeds', (t) => {
    const dir = safeTempDir(t, 'oc-p0web-cache-')
    const repo = join(dir, 'repo')
    const live = join(dir, 'live')
    const overlayRoot = join(dir, 'overlay')
    const cacheDir = join(dir, 'tsc-cache')
    mkdirSync(join(repo, 'packages/web-react/src'), { recursive: true })
    mkdirSync(join(live, 'node_modules/.bin'), { recursive: true })
    mkdirSync(overlayRoot, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })

    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      LC_ALL: 'C.UTF-8',
    }
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', repo], { env })
    git('config', 'user.name', 't')
    git('config', 'user.email', 't@example.invalid')
    writeFileSync(join(repo, 'packages/web-react/src/App.tsx'), 'export const x = 1;\n')
    git('add', '.')
    git('commit', '-qm', 'init')
    const sha = git('rev-parse', 'HEAD')

    const cachedFile = join(cacheDir, 'web-react.tsbuildinfo')
    writeFileSync(cachedFile, 'seeded-from-cache\n')
    chmodSync(cachedFile, asRoot ? 0o644 : 0o600)

    const seenSeedFile = join(dir, 'seen-seed.txt')
    writeFileSync(
      join(live, 'node_modules/.bin/tsc'),
      `#!/usr/bin/env bash
set -euo pipefail
cat tsconfig.tsbuildinfo > ${q(seenSeedFile)}
if [[ "\${FAIL_TSC:-0}" == 1 ]]; then exit 1; fi
printf 'saved-by-p0web\\n' > tsconfig.tsbuildinfo
`,
    )
    chmodSync(join(live, 'node_modules/.bin/tsc'), 0o755)
    writeFileSync(
      join(live, 'node_modules/.bin/vite'),
      `#!/usr/bin/env bash
mkdir -p dist
echo '<meta name="oc-build" content="0123456789abcdef">' > dist/index.html
`,
    )
    chmodSync(join(live, 'node_modules/.bin/vite'), 0o755)

    const seedFn = extractFn(MASTER_LIB, 'master_seed_frontend_buildinfo')
    const saveFn = extractFn(MASTER_LIB, 'master_save_frontend_buildinfo')
    const p0BuildFn = extractFn(P0_WEB_LIB, 'p0web_build')

    // Run under permissive umask 0002 to prove tar extraction stays trusted for cache save/seed.
    const r = runBash(
      `
umask 0002
REPO_ROOT=${q(repo)}
WEB_OVERLAY_ROOT=${q(overlayRoot)}
OC_V5_TSC_CACHE_DIR=${q(cacheDir)}
WEB_DIST_KEY_PATHS=(packages/web-react)
log() { echo "$*"; }
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
${seedFn}
${saveFn}
${p0BuildFn}
p0web_build ${q(sha)} ${q(live)}
test -f "$P0WEB_DIST/index.html"
`,
      env,
      dir,
    )
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(
      readFileSync(seenSeedFile, 'utf8'),
      'seeded-from-cache\n',
      'p0web_build must seed .tsbuildinfo before tsc',
    )
    assert.equal(
      readFileSync(cachedFile, 'utf8'),
      'saved-by-p0web\n',
      'p0web_build must save fresh .tsbuildinfo after tsc',
    )

    // When tsc fails, p0web_build must fail closed and NOT overwrite the cache.
    const rFail = runBash(
      `
export FAIL_TSC=1
REPO_ROOT=${q(repo)}
WEB_OVERLAY_ROOT=${q(overlayRoot)}
OC_V5_TSC_CACHE_DIR=${q(cacheDir)}
WEB_DIST_KEY_PATHS=(packages/web-react)
log() { echo "$*"; }
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
${seedFn}
${saveFn}
${p0BuildFn}
p0web_build ${q(sha)} ${q(live)}
`,
      env,
      dir,
    )
    assert.equal(rFail.status, 73)
    assert.equal(readFileSync(cachedFile, 'utf8'), 'saved-by-p0web\n')
  })
})

describe('Direction #4: E1 static gate digest skip, tsx/bundle selfcheck & forward guard memoization', () => {
  test(
    'assert_master_release_static_gate skips redundant full-tree digest ONLY for same-process freshly-sealed release',
    { skip: !asRoot && 'needs root (seal requires 0:0)' },
    (t) => {
      const dir = safeTempDir(t, 'oc-e1-static-')
      const sha = 'd'.repeat(40)
      const rel = join(dir, 'rel-fresh')
      mkdirSync(join(rel, 'node_modules/tsx'), { recursive: true })
      mkdirSync(join(rel, 'packages/web-react/dist'), { recursive: true })
      mkdirSync(join(rel, 'deploy/v5'), { recursive: true })
      writeFileSync(join(rel, 'package.json'), '{}')
      writeFileSync(join(rel, 'deploy/v5/release-metadata.json'), '{}')
      writeFileSync(join(rel, 'VERSION.json'), JSON.stringify({ commit: sha.slice(0, 9) }))
      writeFileSync(
        join(rel, 'packages/web-react/dist/index.html'),
        '<meta name="oc-build" content="0123456789abcdef">',
      )

      const digestFn = extractFn(MASTER_LIB, 'release_artifact_digest')
      const writeMarkerFn = extractFn(MASTER_LIB, 'write_strong_release_marker_local')
      const staticGateFn = extractFn(MASTER_LIB, 'assert_master_release_static_gate')
      const poisonedFn = extractFn(MASTER_LIB, 'release_dir_is_poisoned')

      const basePrelude = `
MASTER_RELEASE_COMPLETE_SCHEMA_VERSION=2
BUILT_MASTER_RELEASE_DIR=""
BUILT_MASTER_RELEASE_ARTIFACT_SHA256=""
DEPLOY_BUILT_RELEASE=""
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
host_log_policy_require_bundle() { return 0; }
model_policy_require_bundle() { return 0; }
host_log_policy_generation() { echo 1; }
model_policy_generation() { echo 1; }
${poisonedFn}
${digestFn}
${writeMarkerFn}
${staticGateFn}
`
      // 1) Same-process freshly sealed: release_artifact_digest must NOT be called during assert_master_release_static_gate.
      const rSkip = runBash(
        `
${basePrelude}
write_strong_release_marker_local ${q(rel)} ${q(sha)} ${q(sha.slice(0, 9))} 20261204-000000 2
DEPLOY_BUILT_RELEASE=${q(rel)}
release_artifact_digest() { echo "UNEXPECTED_DIGEST_RECOMPUTE" >&2; return 99; }
assert_master_release_static_gate ${q(rel)} ${q(sha)}
`,
        {},
        dir,
      )
      assert.equal(rSkip.status, 0, rSkip.stdout + rSkip.stderr)
      assert.match(
        rSkip.stderr,
        /E1: same-process freshly-sealed release verified, skipping redundant full-tree digest/,
      )
      assert.doesNotMatch(rSkip.stderr, /UNEXPECTED_DIGEST_RECOMPUTE/)

      // 2) OC_V5_FORCE_E1_DIGEST=1 forces full recompute even in same process.
      const rForced = runBash(
        `
${basePrelude}
write_strong_release_marker_local ${q(rel)} ${q(sha)} ${q(sha.slice(0, 9))} 20261204-000000 2
DEPLOY_BUILT_RELEASE=${q(rel)}
OC_V5_FORCE_E1_DIGEST=1
release_artifact_digest() { echo "FORCED_DIGEST_CALLED" >&2; return 99; }
assert_master_release_static_gate ${q(rel)} ${q(sha)}
`,
        {},
        dir,
      )
      assert.notEqual(rForced.status, 0)
      assert.match(rForced.stderr, /FORCED_DIGEST_CALLED/)

      // 3) Standalone --cutover (DEPLOY_BUILT_RELEASE unset): MUST recompute full digest.
      const rStandalone = runBash(
        `
${basePrelude}
release_artifact_digest() { echo "STANDALONE_DIGEST_CALLED" >&2; return 99; }
assert_master_release_static_gate ${q(rel)} ${q(sha)}
`,
        {},
        dir,
      )
      assert.notEqual(rStandalone.status, 0)
      assert.match(rStandalone.stderr, /STANDALONE_DIGEST_CALLED/)

      // 4) Same-process seal, but .complete artifactSha256 differs from BUILT_MASTER_RELEASE_ARTIFACT_SHA256 -> MUST recompute and fail.
      const rMismatch = runBash(
        `
${basePrelude}
write_strong_release_marker_local ${q(rel)} ${q(sha)} ${q(sha.slice(0, 9))} 20261204-000000 2
DEPLOY_BUILT_RELEASE=${q(rel)}
BUILT_MASTER_RELEASE_ARTIFACT_SHA256=${q('0'.repeat(64))}
release_artifact_digest() { echo "MISMATCH_DIGEST_CALLED" >&2; return 99; }
assert_master_release_static_gate ${q(rel)} ${q(sha)}
`,
        {},
        dir,
      )
      assert.notEqual(rMismatch.status, 0)
      assert.match(rMismatch.stderr, /MISMATCH_DIGEST_CALLED/)
    },
  )

  test('assert_master_release_tsx_selfcheck uses node --check when dist/*.mjs exist and falls back to tsx otherwise', (t) => {
    const dir = safeTempDir(t, 'oc-e1-selfcheck-')
    const selfcheckFn = extractFn(MASTER_LIB, 'assert_master_release_tsx_selfcheck')

    // 1) All 3 valid dist/*.mjs bundles present -> uses node --check, never invokes npx tsx.
    const relBundles = join(dir, 'rel-bundles')
    mkdirSync(join(relBundles, 'dist'), { recursive: true })
    for (const name of ['master.mjs', 'egress.mjs', 'remote-relay.mjs']) {
      writeFileSync(
        join(relBundles, 'dist', name),
        `export const ok_${name.replace(/[^a-z]/g, '')} = 1;\n`,
      )
    }
    const rOk = runBash(
      `
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
npx() { echo "UNEXPECTED_NPX" >&2; return 99; }
${selfcheckFn}
assert_master_release_tsx_selfcheck ${q(relBundles)}
`,
      {},
      dir,
    )
    assert.equal(rOk.status, 0, rOk.stdout + rOk.stderr)
    assert.match(rOk.stderr, /node --check/)
    assert.doesNotMatch(rOk.stderr, /UNEXPECTED_NPX/)

    // 2) Syntax error in the 3rd bundle (remote-relay.mjs) -> MUST fail closed!
    writeFileSync(join(relBundles, 'dist/remote-relay.mjs'), 'export const broken = ;\n')
    const rBad = runBash(
      `
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
npx() { echo "UNEXPECTED_NPX" >&2; return 99; }
${selfcheckFn}
assert_master_release_tsx_selfcheck ${q(relBundles)}
`,
      {},
      dir,
    )
    assert.equal(rBad.status, 73, 'syntax error in remote-relay.mjs must fail closed')
    assert.match(rBad.stderr, /预编译 bundle 语法自检失败/)

    // 3) No dist/*.mjs -> falls back to original npx tsx path.
    const relLegacy = join(dir, 'rel-legacy')
    mkdirSync(join(relLegacy, 'node_modules/tsx'), { recursive: true })
    const rLegacy = runBash(
      `
mlog() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 73; }
npx() {
  echo "NPX_CALLED" >&2
  case "$*" in *tsx-ok*) echo tsx-ok ;; *) echo transform-ok ;; esac
}
${selfcheckFn}
assert_master_release_tsx_selfcheck ${q(relLegacy)}
`,
      {},
      dir,
    )
    assert.equal(rLegacy.status, 0, rLegacy.stdout + rLegacy.stderr)
    assert.match(rLegacy.stderr, /NPX_CALLED/)
    assert.match(rLegacy.stderr, /tsx 自检通过/)
  })

  test('assert_unit_templates_live_wd accepts both dist/egress.mjs and --import tsx, and P.host-bundles runs before P.seal', (t) => {
    const dir = safeTempDir(t, 'oc-unit-tpl-')
    const unitFn = extractFn(MASTER_LIB, 'assert_unit_templates_live_wd')
    const wdFn = extractFn(MASTER_LIB, 'unit_template_working_directory')

    for (const [label, execStart, expectOk] of [
      ['bundle', '/usr/bin/node dist/egress.mjs', true],
      ['tsx', '/usr/bin/node --import tsx packages/commercial/src/egress/main.ts', true],
      ['npx-forbidden', '/usr/bin/npx tsx packages/commercial/src/egress/main.ts', false],
    ] as const) {
      const udir = join(dir, label)
      mkdirSync(udir, { recursive: true })
      writeFileSync(
        join(udir, 'master.service'),
        'WorkingDirectory=/opt/openclaude/openclaude-v5-selfhost-live\n',
      )
      writeFileSync(
        join(udir, 'egress.service'),
        'WorkingDirectory=/opt/openclaude/openclaude-v5-selfhost-live\n',
      )
      writeFileSync(
        join(udir, 'egress@.service'),
        `WorkingDirectory=/opt/openclaude/openclaude-v5-selfhost-live\nExecStart=${execStart}\n`,
      )
      writeFileSync(join(udir, 'egress@.socket'), '[Socket]\n')
      const r = runBash(
        `
MASTER_LIVE_LINK=/opt/openclaude/openclaude-v5-selfhost-live
V5_UNIT=master.service
V5_EGRESS_UNIT=egress.service
V5_EGRESS_SLOT_SERVICE_TPL=egress@.service
V5_EGRESS_SLOT_SOCKET_TPL=egress@.socket
die() { echo "$*" >&2; exit 73; }
${wdFn}
${unitFn}
assert_unit_templates_live_wd ${q(udir)}
`,
        {},
        dir,
      )
      if (expectOk) assert.equal(r.status, 0, `${label}: ${r.stderr}`)
      else assert.equal(r.status, 73, `${label}: expected rejection`)
    }

    const bmr = extractFn(MASTER_LIB, 'build_master_release')
    const mcpIdx = bmr.indexOf('tsum_mark P.mcp-bundle')
    const bundlesIdx = bmr.indexOf('tsum_mark P.host-bundles')
    const sealIdx = bmr.indexOf('tsum_mark P.seal')
    assert.ok(
      mcpIdx > 0 && bundlesIdx > mcpIdx && sealIdx > bundlesIdx,
      'P.host-bundles must sit between P.mcp-bundle and P.seal',
    )
    assert.match(
      bmr.slice(bundlesIdx, sealIdx),
      /node "\$staging\/scripts\/build-v5-selfhost-bundles\.mjs" "\$staging"/,
    )
    assert.match(
      DEPLOY_SH,
      /^OC_V5_CI_GREEN_SHA=""$/m,
      'deploy-v5-selfhost.sh must clear OC_V5_CI_GREEN_SHA at top level',
    )
  })

  test('v5_selfhost_enforce_forward_cutover_guards memoizes same SHA+lane, exports OC_V5_CI_GREEN_SHA, and re-checks on SHA/lane/expected-head change', (t) => {
    const dir = safeTempDir(t, 'oc-guard-memo-')
    const sha1 = '1'.repeat(40)
    const sha2 = '2'.repeat(40)
    const callsLog = join(dir, 'calls.log')
    const fakeGh = join(dir, 'gh')

    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
echo "gh:$*" >> ${q(callsLog)}
sha=""
if [[ "$*" =~ head_sha=([0-9a-f]{40}) ]]; then sha="\${BASH_REMATCH[1]}"; fi
cat <<JSON
{"total_count":3,"workflow_runs":[
  {"id":1,"name":"V5 selfhost gates","path":".github/workflows/v5-selfhost-gates.yml","head_sha":"\${sha}","event":"push","status":"completed","conclusion":"success","created_at":"2026-12-04T00:00:00Z"},
  {"id":2,"name":"V5 selfhost release gates","path":".github/workflows/v5-selfhost-release-gates.yml","head_sha":"\${sha}","event":"push","status":"completed","conclusion":"success","created_at":"2026-12-04T00:00:00Z"},
  {"id":3,"name":"V5 selfhost commercial","path":".github/workflows/v5-selfhost-commercial.yml","head_sha":"\${sha}","event":"push","status":"completed","conclusion":"success","created_at":"2026-12-04T00:00:00Z"}
]}
JSON
`,
    )
    chmodSync(fakeGh, 0o755)

    const prelude = `
log() { echo "$*"; }
die() { echo "$*" >&2; exit 73; }
tsum_note() { :; }
source ${q(LANE_POLICY)}
source ${q(TRAIN_GUARDS)}
v5_selfhost_wrap_ci_green_for_fast_lane
OC_V5_GH_BIN=${q(fakeGh)}
OC_V5_GH_REPO=owner/repo
OC_V5_RETENTION_ENABLED=0
v5_selfhost_check_governor_mode() { echo "gov-mode:$1" >> ${q(callsLog)}; }
v5_selfhost_check_cost_breaker() { echo "cost" >> ${q(callsLog)}; }
v5_selfhost_check_blast_radius() { echo "blast:$1:$3" >> ${q(callsLog)}; }
`

    // 1) Full lane same SHA called twice -> runs governor/CI once, exports OC_V5_CI_GREEN_SHA=sha1
    //    Then changing lane to fast or SHA to sha2 -> immediately re-runs!
    const r1 = runBash(
      `
${prelude}
SELFHOST_EFFECTIVE_LANE=full
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
echo "CI_GREEN_1=$OC_V5_CI_GREEN_SHA"
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
echo "CI_GREEN_2=$OC_V5_CI_GREEN_SHA"
SELFHOST_EFFECTIVE_LANE=fast
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
SELFHOST_EFFECTIVE_LANE=full
v5_selfhost_enforce_forward_cutover_guards ${q(sha2)} base1 feat/v5-selfhost
echo "CI_GREEN_3=$OC_V5_CI_GREEN_SHA"
`,
      // This case requires real CI evidence. The default async lane must not mint any.
      { OC_V5_SELFHOST_REQUIRE_CI_GREEN: '1' },
      dir,
    )
    assert.equal(r1.status, 0, r1.stdout + r1.stderr)
    assert.match(r1.stdout, new RegExp(`CI_GREEN_1=${sha1}`))
    assert.match(r1.stdout, new RegExp(`CI_GREEN_2=${sha1}`))
    assert.match(r1.stdout, new RegExp(`CI_GREEN_3=${sha2}`))
    assert.match(r1.stdout, /跳过重复 governor\/CI 远端查询/)

    const calls = readFileSync(callsLog, 'utf8').trim().split('\n')
    // Expected: sha1 full (1x gov-mode + 1x gh), sha1 fast (1x gov-mode, 0x gh), sha2 full (1x gov-mode + 1x gh)
    assert.equal(
      calls.filter((l) => l === `gov-mode:${sha1}`).length,
      2,
      `calls=${calls.join(',')}`,
    )
    assert.equal(
      calls.filter((l) => l.startsWith('gh:') && l.includes(sha1)).length,
      1,
      `calls=${calls.join(',')}`,
    )
    assert.equal(
      calls.filter((l) => l === `gov-mode:${sha2}`).length,
      1,
      `calls=${calls.join(',')}`,
    )
    assert.equal(
      calls.filter((l) => l.startsWith('gh:') && l.includes(sha2)).length,
      1,
      `calls=${calls.join(',')}`,
    )

    // 2) OC_V5_EXPECTED_HEAD drift on cached second call MUST fail closed immediately!
    const asyncGuard = runBash(
      `${prelude}
SELFHOST_EFFECTIVE_LANE=full
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
test -z "$OC_V5_CI_GREEN_SHA"
`,
      {},
      dir,
    )
    assert.equal(asyncGuard.status, 0, asyncGuard.stdout + asyncGuard.stderr)
    assert.match(asyncGuard.stdout, /dogfood-async|异步巡检/)

    const rDrift = runBash(
      `
${prelude}
SELFHOST_EFFECTIVE_LANE=full
OC_V5_EXPECTED_HEAD=${q(sha1)}
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
OC_V5_EXPECTED_HEAD=${q(sha2)}
v5_selfhost_enforce_forward_cutover_guards ${q(sha1)} base1 feat/v5-selfhost
`,
      {},
      dir,
    )
    assert.equal(rDrift.status, 73, 'OC_V5_EXPECTED_HEAD drift must fail closed even on cached key')
    assert.match(rDrift.stderr, /\[expected-head\]/)
  })
})

describe('OCV5-1740: build-pool remote web-ts verification in master_job_frontend', () => {
  test('master_job_frontend skips local tsc -b on pool rc=0, falls back on rc=75, fails closed on rc!=0/75, and honors opt-out flags', (t) => {
    const dir = safeTempDir(t, 'oc-web-pool-')
    const frontendFn = extractFrontendJob()
    const seedFn = extractFn(MASTER_LIB, 'master_seed_frontend_buildinfo')
    const saveFn = extractFn(MASTER_LIB, 'master_save_frontend_buildinfo')
    const sha = 'e'.repeat(40)

    const runPoolCase = (
      name: string,
      poolScriptBody: string,
      extraEnv = '',
    ) => {
      const st = join(dir, `st-${name}`)
      const tmp = join(dir, `tmp-${name}`)
      const scriptDir = join(dir, `scripts-${name}`)
      const tscMarker = join(dir, `${name}-tsc-ran`)
      const poolMarker = join(dir, `${name}-pool-ran`)
      mkdirSync(join(st, 'packages/web-react'), { recursive: true })
      mkdirSync(join(st, 'node_modules/.bin'), { recursive: true })
      mkdirSync(join(scriptDir, 'lib'), { recursive: true })
      mkdirSync(tmp, { recursive: true })
      writeFileSync(join(scriptDir, 'lib/v5-selfhost-tsc-timer.cjs'), readFileSync(TIMER_CJS))
      writeFileSync(
        join(scriptDir, 'lib/v5-selfhost-pool-web-ts.py'),
        `import pathlib, sys\npathlib.Path(${JSON.stringify(poolMarker)}).write_text('ran')\n${poolScriptBody}\n`,
      )
      writeFileSync(
        join(st, 'node_modules/.bin/tsc'),
        `#!/usr/bin/env bash\ntouch ${q(tscMarker)}\necho '0.123' >"\${OC_V5_SELFHOST_TSC_TIMER_FILE:-/dev/null}"\n`,
      )
      chmodSync(join(st, 'node_modules/.bin/tsc'), 0o755)
      writeFileSync(
        join(st, 'node_modules/.bin/vite'),
        `#!/usr/bin/env bash\nmkdir -p dist\necho '<meta name="oc-build" content="0123456789abcdef">' >dist/index.html\n`,
      )
      chmodSync(join(st, 'node_modules/.bin/vite'), 0o755)
      const r = runBash(
        `
SCRIPT_DIR=${q(scriptDir)}
REPO_ROOT=${q(st)}
staging=${q(st)}
MASTER_GATE_TMPDIR=${q(tmp)}
full_sha=${q(sha)}
donor=""
WEB_DIST_REUSE_RECORD=.web-dist-reuse.json
LEASE_TRAIN_ACTIVE=1
LEASE_TARGET_SHA=${q(sha)}
LEASE_CAPACITY_OWNER=worker:1234
mlog() { echo "$*" >&2; }
master_web_dist_key() { :; }
write_web_dist_reuse_record() { :; }
${seedFn}
${saveFn}
${frontendFn}
${extraEnv}
master_job_frontend
`,
        {},
        dir,
      )
      return {
        status: r.status,
        stderr: r.stderr,
        tscRan: existsSync(tscMarker),
        poolRan: existsSync(poolMarker),
      }
    }

    // 1) Pool returns 0 -> skips local tsc -b, runs vite build, succeeds.
    const rOk = runPoolCase('ok', 'sys.exit(0)')
    assert.equal(rOk.status, 0, rOk.stderr)
    assert.equal(rOk.poolRan, true)
    assert.equal(rOk.tscRan, false)
    assert.match(rOk.stderr, /构建池远端 KVM 已验证/)

    // 2) Pool returns 75 (UNAVAILABLE) -> seamlessly falls back to local tsc -b.
    const rFallback = runPoolCase('fallback', 'sys.exit(75)')
    assert.equal(rFallback.status, 0, rFallback.stderr)
    assert.equal(rFallback.poolRan, true)
    assert.equal(rFallback.tscRan, true)
    assert.match(rFallback.stderr, /无缝回退本地 tsc -b/)

    // 3) Pool returns 2 (real TS compile error) -> fail-closed, never falls back or ships.
    const rFail = runPoolCase('fail', 'sys.exit(2)')
    assert.notEqual(rFail.status, 0, 'real remote TS failure must abort deploy')
    assert.equal(rFail.poolRan, true)
    assert.equal(rFail.tscRan, false)
    assert.match(rFail.stderr, /构建池远端 typecheck 失败/)

    // 4) Opt-out OC_V5_SELFHOST_POOL_WEB_TS=0 or OC_V5_FORCE_LOCAL_WEB_TSC=1 bypasses pool.
    const rOptOut = runPoolCase('optout', 'sys.exit(0)', 'OC_V5_SELFHOST_POOL_WEB_TS=0')
    assert.equal(rOptOut.status, 0, rOptOut.stderr)
    assert.equal(rOptOut.poolRan, false)
    assert.equal(rOptOut.tscRan, true)
  })

  test('v5-selfhost-pool-web-ts.py verifies exact snapshot over Unix socket and handles 0/2/75/mismatch fail-closed', (t) => {
    const dir = safeTempDir(t, 'oc-web-pool-py-')
    const repo = join(dir, 'repo')
    const staging = join(dir, 'staging')
    mkdirSync(join(repo, 'packages/web-react'), { recursive: true })
    mkdirSync(join(staging, 'node_modules/.bin'), { recursive: true })
    mkdirSync(join(staging, 'node_modules/typescript'), { recursive: true })

    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      LC_ALL: 'C.UTF-8',
    }
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', repo], { env })
    git('config', 'user.name', 't')
    git('config', 'user.email', 't@example.invalid')
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"test","lockfileVersion":3}\n')
    git('add', '.')
    git('commit', '-qm', 'init')
    const sha = git('rev-parse', 'HEAD')

    writeFileSync(join(staging, 'package-lock.json'), '{"name":"test","lockfileVersion":3}\n')
    writeFileSync(join(staging, 'node_modules/.bin/tsc'), '#!/usr/bin/env sh\nexit 0\n')
    chmodSync(join(staging, 'node_modules/.bin/tsc'), 0o755)
    writeFileSync(join(staging, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}\n')

    const pyScript = join(ROOT, 'scripts/lib/v5-selfhost-pool-web-ts.py')
    const r = spawnSync(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        `
import importlib.util, json, os, socket, threading
from pathlib import Path

spec = importlib.util.spec_from_file_location('pool_web_ts', ${JSON.stringify(pyScript)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sock_dir = Path(${JSON.stringify(dir)}) / 'sock'
sock_dir.mkdir(mode=0o700)
sock_path = sock_dir / 'guest.sock'
uid = os.getuid()

def run_with_reply(reply_fn):
    if sock_path.exists():
        sock_path.unlink()
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    os.chmod(sock_path, 0o600)
    srv.listen(1)
    def serve():
        conn, _ = srv.accept()
        with conn:
            line = conn.makefile('rb').readline(4096)
            req = json.loads(line.decode('ascii'))
            conn.sendall(reply_fn(req))
        srv.close()
    th = threading.Thread(target=serve, daemon=True)
    th.start()
    try:
        return mod.verify_web_ts_via_pool(
            ${JSON.stringify(repo)}, ${JSON.stringify(sha)}, ${JSON.stringify(staging)},
            sock_path=sock_path, expected_uid=uid, timeout_sec=5.0
        )
    finally:
        th.join(timeout=2)

# 1) Exact match rc=0
rc, _ = run_with_reply(lambda req: (mod._encode({**req, 'rc': 0}) + '\\n').encode('ascii'))
assert rc == 0, f'expected 0, got {rc}'

# 2) Genuine compile failure rc=2
rc, _ = run_with_reply(lambda req: (mod._encode({**req, 'rc': 2}) + '\\n').encode('ascii'))
assert rc == 2, f'expected 2, got {rc}'

# 3) Genuine guest rc=75 mapped to 2 (never conflated with UNAVAILABLE 75)
rc, _ = run_with_reply(lambda req: (mod._encode({**req, 'rc': 75}) + '\\n').encode('ascii'))
assert rc == 2, f'expected mapped 2, got {rc}'

# 4) Broker UNAVAILABLE -> 75
rc, _ = run_with_reply(lambda req: b'UNAVAILABLE\\n')
assert rc == 75, f'expected 75, got {rc}'

# 5) Nonce mismatch -> raises ValueError
try:
    run_with_reply(lambda req: (mod._encode({**req, 'nonce': '0'*32, 'rc': 0}) + '\\n').encode('ascii'))
    raise AssertionError('nonce mismatch should raise')
except ValueError:
    pass

# 6) Lockfile tampering -> raises ValueError
(Path(${JSON.stringify(staging)}) / 'package-lock.json').write_text('{"tampered":true}\\n')
try:
    mod.build_staging_snapshot(${JSON.stringify(repo)}, ${JSON.stringify(sha)}, ${JSON.stringify(staging)})
    raise AssertionError('lock mismatch should raise')
except ValueError:
    pass
print('ALL_POOL_WEB_TS_CHECKS_OK')
`,
      ],
      { env, encoding: 'utf8', timeout: 30_000 },
    )
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /ALL_POOL_WEB_TS_CHECKS_OK/)
  })
})

