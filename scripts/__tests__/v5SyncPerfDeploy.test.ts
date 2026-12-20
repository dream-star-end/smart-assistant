import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readDeployV5SourceSync } from '../lib/deployV5Source.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const deploySh = path.join(root, 'scripts/deploy-v5.sh')
const artifactsSh = path.join(root, 'scripts/lib/v5-release-artifacts.sh')
const gateCachePy = path.join(root, 'scripts/lib/v5-commercial-local-gate-cache.py')
const gateCacheSh = path.join(root, 'scripts/lib/v5-commercial-gate-cache.sh')
const preflightSh = path.join(root, 'scripts/v5-deploy-preflight.sh')

function runGit(repo: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function initGateCacheFixtureRepo(repo: string): string {
  mkdirSync(repo, { recursive: true })
  runGit(repo, 'init', '-b', 'main')
  writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'openclaude',
      workspaces: [
        'packages/protocol',
        'packages/storage',
        'packages/gateway',
        'packages/commercial',
        'packages/web-react',
        'packages/cli',
      ],
    }),
  )
  writeFileSync(path.join(repo, 'package-lock.json'), '{"name":"openclaude","lockfileVersion":3}\n')
  writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{}}\n')
  for (const [pkg, deps] of [
    ['protocol', {}],
    ['storage', { '@openclaude/protocol': '*' }],
    ['gateway', { '@openclaude/protocol': '*', '@openclaude/storage': '*' }],
    ['commercial', { '@openclaude/protocol': '*', '@openclaude/storage': '*', '@openclaude/gateway': '*' }],
    ['web-react', { '@openclaude/protocol': '*' }],
    ['cli', { '@openclaude/gateway': '*' }],
  ] as const) {
    const pdir = path.join(repo, 'packages', pkg)
    mkdirSync(pdir, { recursive: true })
    writeFileSync(path.join(pdir, 'package.json'), JSON.stringify({ name: `@openclaude/${pkg}`, version: '1.0.0', dependencies: deps }))
    writeFileSync(path.join(pdir, 'index.ts'), `export const pkg = '${pkg}';\n`)
  }
  mkdirSync(path.join(repo, 'packages/commercial/agent-sandbox'), { recursive: true })
  writeFileSync(path.join(repo, 'packages/commercial/agent-sandbox/prompt.md'), 'v1\n')
  mkdirSync(path.join(repo, 'packages/web-react/src/lib/chat'), { recursive: true })
  writeFileSync(path.join(repo, 'packages/web-react/src/lib/chat/extraTool.ts'), 'export const e = 1\n')
  mkdirSync(path.join(repo, 'packages/web-react/src/components/tool'), { recursive: true })
  writeFileSync(path.join(repo, 'packages/web-react/src/components/tool/format.ts'), 'export const f = 1\n')
  writeFileSync(path.join(repo, 'packages/web-react/src/App.tsx'), 'export const App = () => 1\n')
  mkdirSync(path.join(repo, 'scripts/lib'), { recursive: true })
  mkdirSync(path.join(repo, 'scripts/__tests__'), { recursive: true })
  writeFileSync(
    path.join(repo, 'scripts/deploy-v5.sh'),
    `#!/usr/bin/env bash
echo v1
  _run_lane_remote_proofs() {
    echo remote-v1
  }
  _run_lane_local_nodb() {
    echo local-v1
  }
  _run_box_prep() {
    echo prep-v1
  }
  _run_lane_box_nodb() {
    echo box-v1
  }
  _run_lane_db_serial() {
    echo db-v1
  }
`,
  )
  writeFileSync(path.join(repo, 'scripts/v5-deploy-preflight.sh'), '#!/usr/bin/env bash\necho v1\n')
  writeFileSync(path.join(repo, 'scripts/v5-release-queue.sh'), '#!/usr/bin/env bash\necho v1\n')
  writeFileSync(path.join(repo, 'scripts/v5-e2e-journey-canary.mjs'), 'export const c = 1\n')
  writeFileSync(path.join(repo, 'scripts/oc-sync-preflight.ts'), 'export const p = 1\n')
  writeFileSync(path.join(repo, 'scripts/__tests__/sample.test.ts'), 'export const t = 1\n')
  writeFileSync(path.join(repo, 'scripts/lib/journey-browser.mjs'), 'export const jb = 1\n')
  writeFileSync(path.join(repo, 'scripts/lib/gateTestDb.mjs'), 'export const db = 1\n')
  writeFileSync(path.join(repo, 'scripts/lib/test-train-priority.sh'), '#!/usr/bin/env bash\necho prio-v1\n')
  writeFileSync(path.join(repo, 'scripts/check-v5-master-incident-proofs.ts'), 'export const m = 1\n')
  runGit(repo, 'add', '-A')
  runGit(repo, 'commit', '-m', 'init')
  return runGit(repo, 'rev-parse', 'HEAD')
}

describe('P0-1: zero-fork process_state_start & FIFO supervisor loops', () => {
  test('process_state_start parses live/stopped/special-comm /proc/<pid>/stat with zero external cat calls', async () => {
    const child = spawn(
      'python3',
      [
        '-c',
        'import ctypes,os,sys; ctypes.CDLL(None).prctl(15, b"dep)\\nprobe", 0, 0, 0); print(os.getpid(), flush=True); sys.stdin.read()',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let out = ''
    child.stdout.on('data', (d) => { out += String(d) })
    const deadline = Date.now() + 3000
    while (!out.includes('\n') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const pid = Number(out.trim())
    assert.ok(pid > 1)
    try {
      const statParts = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')
      const expectedStart = statParts[19]
      const r = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `
          export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1
          source '${deploySh}'
          cat() { echo "FORBIDDEN_CAT_CALLED" >&2; return 99; }
          state=stale; start=stale
          process_state_start ${pid} state start
          printf 'DIRECT=%s:%s\\n' "$state" "$start"
          same_live_process ${pid} "$start"
          same_supervised_process ${pid} "$start"
          same_process_identity ${pid} "$start"
          if process_state_start 2147483647 state start; then exit 77; fi
          printf 'CLEARED=%s:%s\\n' "$state" "$start"
          kill -STOP ${pid}
          for _ in $(seq 1 100); do
            process_state_start ${pid} state start
            [[ "$state" == T ]] && break
            sleep 0.01
          done
          same_live_process ${pid} "$start"
          if same_supervised_process ${pid} "$start"; then exit 78; fi
          kill -CONT ${pid}
          printf 'OK_STOPPED\\n'
          `,
        ],
        { cwd: root, encoding: 'utf8', timeout: 10_000 },
      )
      assert.equal(r.status, 0, r.stderr + r.stdout)
      assert.doesNotMatch(r.stderr, /FORBIDDEN_CAT_CALLED/)
      assert.match(r.stdout, new RegExp(`DIRECT=S:${expectedStart}`))
      assert.match(r.stdout, /CLEARED=:/)
      assert.match(r.stdout, /OK_STOPPED/)
    } finally {
      try { process.kill(pid, 'SIGCONT') } catch {}
      child.stdin.end()
      child.kill('SIGKILL')
    }
  })

  test('run_mutation_lane_supervised uses persistent FIFO timed reads instead of high-frequency sleep 0.02/0.05 in steady loops', () => {
    const src = readDeployV5SourceSync(root)
    const startIdx = src.indexOf('\nrun_mutation_lane_supervised() {')
    const body = src.slice(startIdx, startIdx + 12000)
    assert.match(body, /mkfifo -m 600 "\$anchor_wait" "\$watch_wait" "\$parent_wait"/)
    assert.match(body, /exec 7<>"\$watch_wait"/)
    assert.match(body, /read -r -t 0\.1 -u 7 _/)
    assert.match(body, /exec \{parent_wait_fd\}<>"\$parent_wait"/)
    assert.match(body, /read -r -t 0\.1 -u "\$parent_wait_fd" _/)
  })
})

describe('P0-2: narrowed gate cache + partial-failure persistence + bottom summary', () => {
  test('orchestration/test edits keep narrowed gates hot while deploy-v5.sh invalidates only explicit dependents + full', () => {
    const tmpParent = process.getuid?.() === 0 && existsSync('/root') ? '/root' : tmpdir()
    const dir = mkdtempSync(path.join(tmpParent, 'oc-sync-perf-cache-'))
    chmodSync(dir, 0o700)
    try {
      const repo = path.join(dir, 'repo')
      const cache = path.join(dir, 'cache')
      const planFile = path.join(dir, 'plan.json')
      const sha1 = initGateCacheFixtureRepo(repo)

      const runPlan = (sha: string) => {
        const r = spawnSync(
          'python3',
          [
            gateCachePy, 'plan', cache, repo, sha, planFile,
            'v20.20.2', 'v20.20.2', '10.8.2', 'Python 3.12.3',
            'img:1', 'sha256:aaa', '/usr/bin/bun:1.3.14', '/usr/bin/bun:1.3.14', '0',
          ],
          { encoding: 'utf8' },
        )
        assert.equal(r.status, 0, r.stderr)
        return JSON.parse(readFileSync(planFile, 'utf8'))
      }
      const recordAll = (sha: string, plan: { gates: Record<string, unknown> }) => {
        for (const gid of Object.keys(plan.gates)) {
          const r = spawnSync('python3', [gateCachePy, 'record', planFile, sha, gid], { encoding: 'utf8' })
          assert.equal(r.status, 0, r.stderr)
        }
      }

      const p1 = runPlan(sha1)
      recordAll(sha1, p1)

      // 1) Editing orchestration + unit tests + journey helper preserves ALL 21 narrowed gates.
      writeFileSync(path.join(repo, 'scripts/v5-deploy-preflight.sh'), '#!/usr/bin/env bash\necho v2\n')
      writeFileSync(path.join(repo, 'scripts/v5-release-queue.sh'), '#!/usr/bin/env bash\necho v2\n')
      writeFileSync(path.join(repo, 'scripts/oc-sync-preflight.ts'), 'export const p = 2\n')
      writeFileSync(path.join(repo, 'scripts/__tests__/sample.test.ts'), 'export const t = 2\n')
      writeFileSync(path.join(repo, 'scripts/lib/journey-browser.mjs'), 'export const jb = 2\n')
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'tweak orchestration and tests')
      const sha2 = runGit(repo, 'rev-parse', 'HEAD')
      const p2 = runPlan(sha2)
      assert.equal(p2.hits, 21, `expected 21/25 hits on orchestration/test edit, got ${p2.hits}/${p2.total}`)
      assert.equal(p2.gates['grok-cli-compatibility'].hit, true)
      assert.equal(p2.gates['box-longtask'].hit, true)
      assert.equal(p2.gates['queued-consumer'].hit, true)
      assert.equal(p2.gates['taskboard-commercial-gate'].hit, false)

      // 2) Editing non-lane orchestration inside scripts/deploy-v5.sh MUST invalidate the 4 gates
      // that read/source it + 4 full gates, while preserving the remaining 17 unrelated gates!
      const deployOrig = readFileSync(path.join(repo, 'scripts/deploy-v5.sh'), 'utf8')
      writeFileSync(path.join(repo, 'scripts/deploy-v5.sh'), deployOrig.replace('echo v1', 'echo v2'))
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'tweak non-lane code in deploy-v5.sh')
      const sha3 = runGit(repo, 'rev-parse', 'HEAD')
      const p3 = runPlan(sha3)
      assert.equal(p3.hits, 17, `expected 17/25 hits on non-lane deploy-v5.sh edit, got ${p3.hits}/${p3.total}`)
      for (const depGate of [
        'grok-cli-compatibility',
        'cursor-sand-inference',
        'delegate-billing-requestid',
        'ccb-mcp-availability',
      ]) {
        assert.equal(p3.gates[depGate].hit, false, `${depGate} MUST miss when deploy-v5.sh changes`)
      }
      assert.equal(p3.gates['box-longtask'].hit, true)
      assert.equal(p3.gates['box-incident-proofs'].hit, true)
      assert.equal(p3.gates['queued-consumer'].hit, true)
      assert.equal(p3.gates['master-incident-proofs'].hit, true)

      // 2b) Editing a gate launch command inside _run_lane_local_nodb MUST invalidate ALL 25 gates!
      writeFileSync(path.join(repo, 'scripts/deploy-v5.sh'), deployOrig.replace('echo local-v1', 'echo local-v2'))
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'tweak _run_lane_local_nodb command in deploy-v5.sh')
      const sha3b = runGit(repo, 'rev-parse', 'HEAD')
      const p3b = runPlan(sha3b)
      assert.equal(p3b.hits, 0, 'editing gate launch command in _run_lane_* must invalidate all 25 gates')
      recordAll(sha3b, p3b)

      // 2b2) Real scripts/deploy-v5.sh in this repo must match ALL 5 lane functions (never silently fall back to full-file hash!)
      const realDeploySrc = readDeployV5SourceSync(root)
      for (const fn of ['_run_lane_remote_proofs', '_run_lane_local_nodb', '_run_box_prep', '_run_lane_box_nodb', '_run_lane_db_serial']) {
        const mStart = new RegExp(`^([ \\t]*)${fn}\\(\\)\\s*\\{`, 'm').exec(realDeploySrc)
        assert.ok(mStart, `real deploy-v5.sh must define ${fn}()`)
        const rest = realDeploySrc.slice(mStart.index + mStart[0].length)
        assert.ok(new RegExp(`^${mStart[1]}\\}`, 'm').test(rest), `real deploy-v5.sh ${fn}() must have matching closing brace`)
      }

      // 2c) Editing a shell helper in scripts/lib/ (test-train-priority.sh) MUST invalidate ALL 25 gates!
      writeFileSync(path.join(repo, 'scripts/lib/test-train-priority.sh'), '#!/usr/bin/env bash\necho prio-v2\n')
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'tweak test-train-priority.sh')
      const sha3c = runGit(repo, 'rev-parse', 'HEAD')
      const p3c = runPlan(sha3c)
      assert.equal(p3c.hits, 0, 'scripts/lib/test-train-priority.sh edit must invalidate all 25 gates')
      recordAll(sha3c, p3c)

      // 3) Editing a real shared lib (scripts/lib/gateTestDb.mjs) MUST invalidate ALL 25 gates.
      writeFileSync(path.join(repo, 'scripts/lib/gateTestDb.mjs'), 'export const db = 2\n')
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'tweak shared gateTestDb')
      const sha4 = runGit(repo, 'rev-parse', 'HEAD')
      const p4 = runPlan(sha4)
      assert.equal(p4.hits, 0, 'shared scripts/lib/*.mjs edit must invalidate all 25 gates')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('build_release persists passed gate receipts on partial failure and prints bottom failure summary', () => {
    const tmpParent = process.getuid?.() === 0 && existsSync('/root') ? '/root' : tmpdir()
    const dir = mkdtempSync(path.join(tmpParent, 'oc-sync-perf-partial-'))
    chmodSync(dir, 0o700)
    try {
      const repo = path.join(dir, 'repo')
      const cache = path.join(dir, 'cache')
      const releases = path.join(dir, 'releases')
      const curRel = path.join(releases, 'rel-prev')
      const stubBin = path.join(dir, 'bin')
      mkdirSync(stubBin, { recursive: true })
      mkdirSync(path.join(curRel, 'packages/web-react/dist'), { recursive: true })
      initGateCacheFixtureRepo(repo)
      writeFileSync(path.join(repo, 'scripts/check-v5-codex-late-stop-proof.sh'), '#!/usr/bin/env bash\nexit 0\n')
      chmodSync(path.join(repo, 'scripts/check-v5-codex-late-stop-proof.sh'), 0o755)
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'add codex stub')
      const sha = runGit(repo, 'rev-parse', 'HEAD')

      const linkWs = (base: string) => {
        const scope = path.join(base, 'node_modules/@openclaude')
        mkdirSync(scope, { recursive: true })
        for (const pkg of ['protocol', 'storage', 'gateway', 'commercial', 'web-react', 'cli']) {
          spawnSync('ln', ['-sfn', `../../packages/${pkg}`, path.join(scope, pkg)])
        }
        mkdirSync(path.join(base, 'node_modules/tsx/dist'), { recursive: true })
        writeFileSync(path.join(base, 'node_modules/tsx/dist/loader.mjs'), 'export {};\n')
        mkdirSync(path.join(base, 'node_modules/better-sqlite3'), { recursive: true })
        writeFileSync(path.join(base, 'node_modules/better-sqlite3/package.json'), '{"name":"better-sqlite3","main":"index.js"}\n')
        writeFileSync(path.join(base, 'node_modules/better-sqlite3/index.js'), 'module.exports = {};\n')
      }
      linkWs(repo)
      linkWs(curRel)
      writeFileSync(path.join(curRel, 'package-lock.json'), readFileSync(path.join(repo, 'package-lock.json'), 'utf8'))
      writeFileSync(path.join(curRel, 'packages/web-react/dist/index.html'), '<meta name="oc-build" content="abcdef123456">')

      writeFileSync(
        path.join(stubBin, 'npx'),
        `#!/usr/bin/env bash
if [[ "$*" == *"check-v5-visible-orphan-liveness.ts"* ]]; then
  echo "AssertionError: synthetic visible-orphan failure sentinel" >&2
  exit 1
fi
if [[ "$*" == *"check-v5-box-continuation.ts"* ]]; then
  for i in $(seq 1 120); do echo "ok $i - noisy tap line"; done
fi
exit 0
`,
      )
      chmodSync(path.join(stubBin, 'npx'), 0o755)
      writeFileSync(
        path.join(stubBin, 'npm'),
        `#!/usr/bin/env bash
if [[ "$*" == *"--version"* ]]; then echo "10.8.2"; exit 0; fi
if [[ "$*" == *"run build --workspace packages/web-react"* ]]; then
  mkdir -p packages/web-react/dist
  printf '<meta name="oc-build" content="deadbeef1234">\\n' > packages/web-react/dist/index.html
fi
exit 0
`,
      )
      chmodSync(path.join(stubBin, 'npm'), 0o755)
      writeFileSync(path.join(stubBin, 'bun'), '#!/usr/bin/env bash\necho 1.3.14\n')
      chmodSync(path.join(stubBin, 'bun'), 0o755)
      const realNode = process.execPath
      writeFileSync(
        path.join(stubBin, 'node'),
        `#!/usr/bin/env bash
if [[ "\${1:-}" == "-e" ]]; then exec "${realNode}" "$@"; fi
if [[ "\${1:-}" == "--version" ]]; then echo "v20.20.2"; exit 0; fi
exit 0
`,
      )
      chmodSync(path.join(stubBin, 'node'), 0o755)
      const waiver = path.join(dir, 'waiver.sh')
      writeFileSync(waiver, '#!/usr/bin/env bash\nexit 0\n')
      chmodSync(waiver, 0o755)

      const src = readDeployV5SourceSync(root)
      const mBr = src.match(/^build_release\(\) \{[\s\S]*?^\}/m)
      assert.ok(mBr, 'must extract build_release')
      const frozenBox = src.match(/^prepare_frozen_box_tree\(\) \{[\s\S]*?^\}/m)
      assert.ok(frozenBox, 'must exercise the shared archive/install helper')

      const harness = path.join(dir, 'run.sh')
      writeFileSync(
        harness,
        `#!/usr/bin/env bash
set -Eeuo pipefail
export PATH="${stubBin}:$PATH"
unset OC_BUN_BIN BUN_BIN
source "${gateCacheSh}"
REPO_ROOT="${repo}"
RELEASES_ROOT="${releases}"
KL_HOST="local-stub"
DRY=0
WITH_DIST=1
RUNTIME_IMAGE_REF="openclaude/runtime:test"
RUNTIME_IMAGE_ID="sha256:test123"
OC_V5_COMMERCIAL_GATE_CACHE_DIR="${cache}"
OC_V5_TSC_CACHE_DIR="${releases}/.tsc-cache"
OC_V5_PROOF_TEST_DATABASE_URL="postgres://test:test@127.0.0.1:55432/openclaude_test"
TURN_WAIVER_SQL_GATE="${waiver}"
CAPTURED_RELEASE_PREDECESSOR="${curRel}"
BUILD_RELEASE_ACTIVE_TMPDIR=""
BUILD_RELEASE_ACTIVE_BOX_CAND=""
BUILD_RELEASE_ACTIVE_PIDS=()
resolve_release_source_commit() { printf '%s' "${sha}"; }
assert_ci_green_process_local() { return 0; }
bg_current_release() { printf '%s' "${curRel}"; }
assert_clean_source_tree() { return 0; }
write_flavor_manifest() { printf '{"flavor":"commercial"}\\n' > "$1/flavor.manifest.json"; }
scp() { cp "$2" "\${3#*:}"; }
try_reuse_web_dist() { return 1; }
write_version() { printf '%s\\n' "$2" > "$1/VERSION"; }
harden_release_baseline() { return 0; }
write_release_baseline_manifest() { return 0; }
publish_strong_release() { mv -T "$1" "$2"; : > "$2/.complete"; }
record_dist_reuse_in_complete() { return 0; }
ssh() {
  if [[ "$1" == -C ]]; then
    [[ "\${2-} \${3-} \${4-} \${5-}" == "-o ControlMaster=no -o ControlPath=none" ]] || return 97
    shift 5
  fi
  [[ "$1" == local-stub ]] || return 97
  shift
  if [[ "$1" == "bash" || "$1" == "python3" ]]; then "$@"
  else bash -c "$1"
  fi
}
${frozenBox[0]}
${mBr[0]}
build_release
`,
      )
      chmodSync(harness, 0o755)
      const r = spawnSync('bash', [harness], { encoding: 'utf8', timeout: 60_000 })
      assert.notEqual(r.status, 0, 'build_release must fail when visible-orphan-liveness fails')
      const receipts = existsSync(cache) ? readdirSync(cache).filter((f) => f.endsWith('.json')) : []
      assert.ok(receipts.length >= 10, `expected passed gate receipts to be persisted, got ${receipts.length}`)
      assert.equal(
        receipts.some((f) => f.startsWith('visible-orphan-liveness--')),
        false,
        'failed gate MUST NOT have a receipt recorded',
      )
      assert.equal(
        receipts.some((f) => f.startsWith('queued-consumer--')),
        true,
        'passed gate queued-consumer MUST be persisted',
      )
      const tailLines = r.stderr.trim().split('\n').slice(-20).join('\n')
      assert.match(tailLines, /发布门失败汇总/)
      assert.match(tailLines, /\[FAILED GATE\] visible-orphan-liveness/)
      assert.match(tailLines, /synthetic visible-orphan failure sentinel/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P0-3: single-SQL exact-match assert_required_migrations', () => {
  test('assert_required_migrations executes exactly one SQL set-diff query for 20 migrations and stays fail-closed', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-mig-'))
    try {
      const bin = path.join(dir, 'bin')
      mkdirSync(bin, { recursive: true })
      const envFile = path.join(dir, 'v5.env')
      writeFileSync(envFile, 'DATABASE_URL=postgres://u:p@127.0.0.1:5432/v5\n')
      const migs = Array.from({ length: 20 }, (_, i) => `${String(i + 1).padStart(4, '0')}_mig_${i + 1}`)
      const metaFile = path.join(dir, 'release-metadata.json')
      writeFileSync(metaFile, JSON.stringify({ requiredMigrations: migs }))
      const psqlCount = path.join(dir, 'psql.count')
      const psqlTable = path.join(dir, 'psql.table')
      writeFileSync(psqlTable, migs.join('\n') + '\n')

      // Fake psql that evaluates the exact SQL `VALUES ('id1'),('id2')` set-diff against psqlTable!
      writeFileSync(
        path.join(bin, 'psql'),
        `#!/usr/bin/env bash
printf '1\\n' >> '${psqlCount}'
[[ "\${FAKE_PSQL_FAIL:-0}" == 1 ]] && { echo "connection refused" >&2; exit 2; }
sql="\${@: -1}"
python3 - '${psqlTable}' "$sql" <<'PY'
import re, sys
table_rows = [line for line in open(sys.argv[1], 'r', encoding='utf-8').read().splitlines() if line != '']
sql = sys.argv[2]
assert 'LEFT JOIN schema_migrations' in sql and 'WHERE cnt <> 1' in sql, f'unexpected SQL: {sql}'
req = re.findall(r"\\('([^']+)'\\)", sql)
assert len(req) > 0, f'no VALUES in SQL: {sql}'
counts = {}
for r in table_rows:
    counts[r] = counts.get(r, 0) + 1
for m in sorted(set(req)):
    if counts.get(m, 0) != 1:
        print(m)
PY
`,
      )
      chmodSync(path.join(bin, 'psql'), 0o755)

      const runMig = (extraEnv: NodeJS.ProcessEnv = {}, csv = migs.join(',')) =>
        spawnSync(
          'bash',
          [
            '-euo',
            'pipefail',
            '-c',
            `
            export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1
            source '${deploySh}'
            DRY=0
            KL_HOST=fake
            V5_ENV='${envFile}'
            required_migrations_csv() { printf '%s' '${csv}'; }
            ssh() { shift; "$@"; }
            assert_required_migrations '/fake/deploy/v5/release-metadata.json' local
            `,
          ],
          { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extraEnv } },
        )

      // 1) All 20 applied -> rc=0 and psql called EXACTLY ONCE.
      const ok = runMig()
      assert.equal(ok.status, 0, ok.stderr + ok.stdout)
      assert.equal(readFileSync(psqlCount, 'utf8').trim().split('\n').length, 1, 'must invoke psql exactly once')

      // 2) Trailing-space spoofed row or duplicate row -> fail-closed!
      writeFileSync(psqlTable, [...migs.slice(0, 19), `${migs[19]} `].join('\n') + '\n')
      const spoofed = runMig()
      assert.notEqual(spoofed.status, 0, 'trailing-space spoofed version must fail closed')
      assert.match(spoofed.stderr, /0020_mig_20/)

      writeFileSync(psqlTable, [...migs, migs[0]].join('\n') + '\n')
      const dup = runMig()
      assert.notEqual(dup.status, 0, 'duplicate migration row (cnt=2) must fail closed')
      assert.match(dup.stderr, /0001_mig_1/)

      // 3) psql error -> fail-closed.
      writeFileSync(psqlTable, migs.join('\n') + '\n')
      const dbErr = runMig({ FAKE_PSQL_FAIL: '1' })
      assert.notEqual(dbErr.status, 0)

      // A lone missing Contract is never sufficient for a launch. This
      // invocation has no protected source, queue pin or release evidence.
      const contract = '20261215095530_desktop_fleet_contract'
      const unsigned = runMig({}, [...migs, contract].join(','))
      assert.notEqual(unsigned.status, 0)
      assert.match(unsigned.stderr, /status=47/)
      const incomplete = runMig({}, [...migs, '20261215070000_desktop_fleet_expand', contract].join(','))
      assert.notEqual(incomplete.status, 0)
      assert.match(incomplete.stderr, /not applied.*desktop_fleet_expand/)
      assert.doesNotMatch(incomplete.stderr, /status=47/)

      // 4) Invalid migration id -> fail-closed BEFORE calling psql.
      rmSync(psqlCount, { force: true })
      const bad = runMig({}, '0001_ok,bad;DROP TABLE')
      assert.notEqual(bad.status, 0)
      assert.equal(existsSync(psqlCount), false, 'invalid migration id must fail before calling psql')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P0-4: verified multi-donor node_modules reuse & browser-tests-only web-dist exclusions', () => {
  test('build_release verifies historical donor via full release_marker_probe before hardlinking, and rejects tampered donor', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-nm-'))
    try {
      const releases = path.join(dir, 'releases')
      const cur = path.join(releases, 'rel-cur-old')
      const unsealed = path.join(releases, 'rel-newer-unsealed')
      const good = path.join(releases, 'rel-good-donor')
      const staging = path.join(releases, '.staging-new')
      for (const d of [cur, unsealed, good, staging]) mkdirSync(d, { recursive: true })
      const lockNew = '{"name":"oc","version":"2.0.0"}\n'
      const lockOld = '{"name":"oc","version":"1.0.0"}\n'
      writeFileSync(path.join(cur, 'package-lock.json'), lockOld)
      mkdirSync(path.join(cur, 'node_modules'))
      writeFileSync(path.join(staging, 'package-lock.json'), lockNew)

      // Good donor sealed with REAL release_artifact_digest + VERSION + deploy/v5/release-metadata.json
      const commitSha = 'a'.repeat(40)
      const shortSha = commitSha.slice(0, 9)
      const builtAt = '2026-12-08T00:00:00Z'
      writeFileSync(path.join(good, 'package-lock.json'), lockNew)
      mkdirSync(path.join(good, 'node_modules'))
      const goodFile = path.join(good, 'node_modules/sentinel.txt')
      writeFileSync(goodFile, 'from-good-donor\n')
      mkdirSync(path.join(good, 'deploy/v5'), { recursive: true })
      const metaContent = '{"requiredMigrations":[]}\n'
      writeFileSync(path.join(good, 'deploy/v5/release-metadata.json'), metaContent)
      writeFileSync(path.join(good, 'VERSION'), JSON.stringify({ commit: shortSha, builtAt }) + '\n')
      const metaSha = createHash('sha256').update(metaContent).digest('hex')
      const digRes = spawnSync('bash', ['-euo', 'pipefail', '-c', `source '${artifactsSh}'; release_artifact_digest '${good}'`], {
        encoding: 'utf8',
      })
      assert.equal(digRes.status, 0, digRes.stderr)
      const artSha = digRes.stdout.trim()
      writeFileSync(
        path.join(good, '.complete'),
        JSON.stringify({
          schemaVersion: 2,
          sourceCommit: commitSha,
          shortCommit: shortSha,
          builtAt,
          artifactSha256: artSha,
          metadataSha256: metaSha,
        }),
      )
      chmodSync(good, 0o755)
      chmodSync(path.join(good, '.complete'), 0o644)

      // Unsealed newer dir (must be skipped!)
      writeFileSync(path.join(unsealed, 'package-lock.json'), lockNew)
      mkdirSync(path.join(unsealed, 'node_modules'))
      writeFileSync(path.join(unsealed, 'node_modules/sentinel.txt'), 'from-unsealed\n')

      const bin = path.join(dir, 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(path.join(bin, 'npm'), '#!/usr/bin/env bash\nmkdir -p node_modules && echo from-npm-ci > node_modules/sentinel.txt\n')
      chmodSync(path.join(bin, 'npm'), 0o755)

      const src = readDeployV5SourceSync(root)
      const mStart = src.indexOf('  local nm_ready=0 nm_cands=""')
      const mEnd = src.indexOf('  # OCV5-121 / OCV5-380 / OCV5-376 / OCV5-763 / Box / Remote staging gates', mStart)
      assert.ok(mStart > 0 && mEnd > mStart, 'must extract node_modules reuse block from deploy-v5.sh')
      const nmBlock = src.slice(mStart, mEnd)
      const uid = String(process.getuid?.() ?? 0)
      const gid = String(process.getgid?.() ?? 0)

      const runNmBlock = (stageDir: string) =>
        spawnSync(
          'bash',
          [
            '-euo',
            'pipefail',
            '-c',
            `
            export PATH='${bin}':"$PATH"
            source '${artifactsSh}'
            KL_HOST=local-stub
            RELEASES_ROOT='${releases}'
            RELEASE_COMPLETE_SCHEMA_VERSION=2
            OC_V5_NM_DONOR_TRUST_UID='${uid}'
            OC_V5_NM_DONOR_TRUST_GID='${gid}'
            ssh() { shift; if [[ "\${1:-}" == "bash" ]]; then "$@"; else bash -c "$1"; fi; }
            release_marker_probe() {
              local d="$1" art meta_s
              [[ -f "$d/.complete" && -f "$d/VERSION" && -f "$d/deploy/v5/release-metadata.json" ]] || return 1
              art="$(release_artifact_digest "$d")" || return 1
              meta_s="$(sha256sum -- "$d/deploy/v5/release-metadata.json" | cut -d' ' -f1)"
              jq -e --arg a "$art" --arg m "$meta_s" '.schemaVersion==2 and .artifactSha256==$a and .metadataSha256==$m' "$d/.complete" >/dev/null || return 1
              printf 'strong\\t%s\\t%s\\t%s\\t%s\\n' "${commitSha}" "${shortSha}" "${builtAt}" "$art"
            }
            staging='${stageDir}'
            cur='${cur}'
            run_it() {
${nmBlock}
            }
            run_it
            `,
          ],
          { cwd: root, encoding: 'utf8' },
        )

      // 1) Genuine cryptographically verified donor -> hardlinked!
      const rOk = runNmBlock(staging)
      assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout)
      assert.match(rOk.stderr, /命中已全树验签的历史强封签 release \(rel-good-donor\)/)
      assert.equal(readFileSync(path.join(staging, 'node_modules/sentinel.txt'), 'utf8'), 'from-good-donor\n')
      assert.equal(statSync(path.join(staging, 'node_modules/sentinel.txt')).ino, statSync(goodFile).ino)

      // 2) Tamper a single byte inside donor node_modules -> release_marker_probe MUST reject & fall back to npm ci!
      writeFileSync(goodFile, 'TAMPERED-PAYLOAD\n')
      const staging2 = path.join(releases, '.staging-tampered')
      mkdirSync(staging2, { recursive: true })
      writeFileSync(path.join(staging2, 'package-lock.json'), lockNew)
      const rTampered = runNmBlock(staging2)
      assert.equal(rTampered.status, 0, rTampered.stderr + rTampered.stdout)
      assert.match(rTampered.stderr, /全树 artifactSha256 验签失败，拒绝复用/)
      assert.match(rTampered.stderr, /npm ci/)
      assert.equal(readFileSync(path.join(staging2, 'node_modules/sentinel.txt'), 'utf8'), 'from-npm-ci\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolve_web_dist_reuse_paths excludes only browser-tests and keeps src tests + source in dist invalidation scope', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-webdist-'))
    try {
      runGit(dir, 'init', '-b', 'main')
      writeFileSync(path.join(dir, 'package.json'), '{"name":"oc","workspaces":["packages/web-react","packages/protocol"]}\n')
      writeFileSync(path.join(dir, 'package-lock.json'), '{}\n')
      writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n')
      writeFileSync(path.join(dir, 'tsconfig.base.json'), '{}\n')
      mkdirSync(path.join(dir, 'packages/protocol/src'), { recursive: true })
      writeFileSync(path.join(dir, 'packages/protocol/package.json'), '{"name":"@openclaude/protocol"}\n')
      writeFileSync(path.join(dir, 'packages/protocol/src/index.ts'), 'export const p = 1\n')
      mkdirSync(path.join(dir, 'packages/web-react/src/components'), { recursive: true })
      mkdirSync(path.join(dir, 'packages/web-react/browser-tests'), { recursive: true })
      writeFileSync(path.join(dir, 'packages/web-react/package.json'), '{"name":"@openclaude/web-react","dependencies":{"@openclaude/protocol":"*"}}\n')
      writeFileSync(path.join(dir, 'packages/web-react/vite.config.ts'), 'export default {}\n')
      writeFileSync(path.join(dir, 'packages/web-react/tsconfig.json'), '{}\n')
      writeFileSync(path.join(dir, 'packages/web-react/src/App.tsx'), 'export const App = () => 1\n')
      writeFileSync(path.join(dir, 'packages/web-react/src/components/InboxDialog.test.tsx'), 'test("a", () => {})\n')
      writeFileSync(path.join(dir, 'packages/web-react/browser-tests/smoke.spec.ts'), 'test("b", () => {})\n')
      runGit(dir, 'add', '-A')
      runGit(dir, 'commit', '-m', 'base')
      const baseSha = runGit(dir, 'rev-parse', 'HEAD')

      writeFileSync(path.join(dir, 'packages/web-react/browser-tests/smoke.spec.ts'), 'test("b2", () => {})\n')
      runGit(dir, 'add', '-A')
      runGit(dir, 'commit', '-m', 'browser-tests-only tweak')
      const browserTestOnlySha = runGit(dir, 'rev-parse', 'HEAD')

      writeFileSync(path.join(dir, 'packages/web-react/src/components/InboxDialog.test.tsx'), 'test("a2", () => {})\n')
      runGit(dir, 'add', '-A')
      runGit(dir, 'commit', '-m', 'src unit test change (covered by tsconfig.json include:src)')
      const srcTestSha = runGit(dir, 'rev-parse', 'HEAD')

      writeFileSync(path.join(dir, 'packages/web-react/src/App.tsx'), 'export const App = () => 2\n')
      runGit(dir, 'add', '-A')
      runGit(dir, 'commit', '-m', 'real ui change')
      const realChangeSha = runGit(dir, 'rev-parse', 'HEAD')

      const checkDiff = (oldSha: string, newSha: string) =>
        spawnSync(
          'bash',
          [
            '-euo',
            'pipefail',
            '-c',
            `
            export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1
            source '${deploySh}'
            REPO_ROOT='${dir}'
            paths="$(resolve_web_dist_reuse_paths '${newSha}')"
            mapfile -t specs <<<"$paths"
            if git -C '${dir}' diff-tree --quiet -r '${oldSha}' '${newSha}' -- "\${specs[@]}"; then
              echo REUSE_OK
            else
              echo REUSE_DIFF
            fi
            `,
          ],
          { cwd: root, encoding: 'utf8' },
        )

      const rBrowserOnly = checkDiff(baseSha, browserTestOnlySha)
      assert.equal(rBrowserOnly.status, 0, rBrowserOnly.stderr)
      assert.match(rBrowserOnly.stdout, /REUSE_OK/, 'browser-tests edits must NOT invalidate web-dist reuse')

      const rSrcTest = checkDiff(browserTestOnlySha, srcTestSha)
      assert.equal(rSrcTest.status, 0, rSrcTest.stderr)
      assert.match(rSrcTest.stdout, /REUSE_DIFF/, 'src/*.test.tsx is part of tsconfig.json include:[src] and MUST invalidate')

      const rReal = checkDiff(srcTestSha, realChangeSha)
      assert.equal(rReal.status, 0, rReal.stderr)
      assert.match(rReal.stdout, /REUSE_DIFF/, 'real web-react source edit MUST invalidate web-dist reuse')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P1-1 & P1-2: Squash PR & rerun --failed CI reuse, preflight left-shift, crash fast-fail', () => {
  test('same-tree CI gate accepts Squash PR head.sha + rerun --failed (art_attempt <= attempt) and rejects > attempt or tree mismatch', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-ci-'))
    try {
      const repo = path.join(dir, 'repo')
      mkdirSync(repo)
      runGit(repo, 'init', '-b', 'feat/v5-aurora-rewrite')
      writeFileSync(path.join(repo, 'a.txt'), 'hello\n')
      runGit(repo, 'add', '-A')
      runGit(repo, 'commit', '-m', 'squash merge commit')
      const squashSha = runGit(repo, 'rev-parse', 'HEAD')
      const targetTree = runGit(repo, 'rev-parse', `${squashSha}^{tree}`)
      // Remote PR head SHA that does NOT exist in local git objects!
      const prHeadSha = '9'.repeat(40)

      const runCase = (
        artTree: string,
        artAttempt: string,
        runAttempt: number,
        coverage = 'full',
        runJobs: Array<{ name: string; status: string; conclusion: string; run_attempt?: number }> | null = [
          { name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1 },
          { name: 'unit-core', status: 'completed', conclusion: 'success', run_attempt: 1 },
          { name: 'web-react', status: 'completed', conclusion: 'success', run_attempt: 2 },
        ],
      ) => {
        const fx = mkdtempSync(path.join(dir, 'case-'))
        const bin = path.join(fx, 'bin')
        mkdirSync(bin)
        const required = ['unit-core', 'web-react']
        const responses: Record<string, unknown> = {
          'repos/{owner}/{repo}/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks': {
            contexts: required,
          },
          [`repos/{owner}/{repo}/commits/${squashSha}/check-runs`]: {
            check_runs: required.map((name) => ({ name, status: 'completed', conclusion: 'skipped' })),
          },
          [`repos/{owner}/{repo}/commits/${squashSha}/pulls`]: [
            { merged_at: '2026-12-08T00:05:00Z', merge_commit_sha: squashSha, head: { sha: prHeadSha } },
          ],
          [`repos/{owner}/{repo}/actions/workflows/v5-ci.yml/runs?head_sha=${prHeadSha}&event=pull_request&per_page=50`]: {
            workflow_runs: [{ id: 777, status: 'completed', conclusion: 'success', run_attempt: runAttempt, created_at: '2026-12-08T00:00:00Z' }],
          },
          [`repos/{owner}/{repo}/actions/runs/777/attempts/${runAttempt}/jobs`]: {
            jobs: required.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
          },
          ...(runJobs ? { 'repos/{owner}/{repo}/actions/runs/777/jobs?per_page=100': { jobs: runJobs } } : {}),
        }
        writeFileSync(path.join(fx, 'responses.json'), JSON.stringify(responses))
        writeFileSync(
          path.join(fx, 'artifact.json'),
          JSON.stringify({ tree: artTree, coverage, run_id: '777', run_attempt: artAttempt }),
        )
        writeFileSync(
          path.join(bin, 'gh'),
          `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == run && "$2" == download ]]; then
  dest=""; shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; *) shift;; esac; done
  mkdir -p "$dest"
  jq -r '.tree' '${fx}/artifact.json' > "$dest/tree"
  jq -r '.coverage' '${fx}/artifact.json' > "$dest/coverage"
  jq -r '.run_id' '${fx}/artifact.json' > "$dest/run_id"
  jq -r '.run_attempt' '${fx}/artifact.json' > "$dest/run_attempt"
  exit 0
fi
[[ "$1" == api ]] || exit 1
shift
url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in --paginate) shift;; --jq) jqexpr="$2"; shift 2;; *) url="$1"; shift;; esac
done
body="$(jq -c --arg u "$url" '.[$u] // empty' '${fx}/responses.json')"
[[ -n "$body" ]] || exit 1
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
        )
        chmodSync(path.join(bin, 'gh'), 0o755)
        return spawnSync(
          'bash',
          [
            '-euo',
            'pipefail',
            '-c',
            `
            export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1
            source '${deploySh}'
            REPO_ROOT='${repo}'
            CI_PROTECTED_BRANCH='feat/v5-aurora-rewrite'
            OC_V5_CI_GREEN_POLL_SECONDS=0
            OC_V5_CI_GH_RETRIES=1
            ALLOW_UNVERIFIED_CI=0
            clear_gate_waiver() { return 0; }
            assert_ci_green_for_source_commit '${squashSha}'
            `,
          ],
          { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
        )
      }

      // Squash PR + rerun --failed (art_attempt=1 <= attempt=2, tested-tree stayed at run_attempt=1) -> ACCEPT
      const accepted = runCase(targetTree, '1', 2, 'full')
      assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout)
      assert.match(accepted.stdout, /same-tree 复用 CI 证据/)

      // Stale artifact when tested-tree actually re-ran at run_attempt=2 -> REJECT
      const staleRerunTestedTree = runCase(targetTree, '1', 2, 'full', [
        { name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2 },
        { name: 'unit-core', status: 'completed', conclusion: 'success', run_attempt: 2 },
        { name: 'web-react', status: 'completed', conclusion: 'success', run_attempt: 2 },
      ])
      assert.notEqual(staleRerunTestedTree.status, 0, 'stale attempt-1 artifact must reject when tested-tree re-ran on attempt 2')

      // Missing runs/777/jobs proof when art_attempt < attempt -> REJECT (fail-closed)
      const missingJobsProof = runCase(targetTree, '1', 2, 'full', null)
      assert.notEqual(missingJobsProof.status, 0, 'unverified art_attempt < attempt must fail closed')

      // art_attempt > attempt -> REJECT
      const futureAttempt = runCase(targetTree, '3', 2, 'full')
      assert.notEqual(futureAttempt.status, 0)

      // Tree mismatch -> REJECT
      const wrongTree = runCase('0'.repeat(40), '1', 2, 'full')
      assert.notEqual(wrongTree.status, 0)

      // Filtered coverage -> REJECT
      const filtered = runCase(targetTree, '1', 2, 'filtered')
      assert.notEqual(filtered.status, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('hotcfg_core_smoke_cmd ignores single transient restart, fast-fails on failed x2 or NRestarts+2, and redacts secrets', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-smoke-'))
    try {
      const logFile = path.join(dir, 'v5-b.log')
      const lines = Array.from({ length: 25 }, (_, i) =>
        i === 23
          ? 'log-line-24 DATABASE_URL=postgres://admin:supersecret@10.0.0.1:5432/prod Bearer eyJhbGciOi.secret sk-liveSecretKey123456 {"token":"jsonSecretTok99","password":"jsonPass88"}'
          : `log-line-${i + 1}${i === 24 ? ' Error: Unsafe system action state directory' : ''}`,
      )
      writeFileSync(logFile, lines.join('\n') + '\n')
      writeFileSync(path.join(dir, 'clock'), '0')
      writeFileSync(path.join(dir, 'calls'), '0')

      const r = spawnSync(
        'bash',
        [
          '-c',
          `
          set -eu
          export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1
          source '${deploySh}'
          ACTIVE_PORT=18796
          ACTIVE_UNIT=openclaude-v5-b.service
          OC_V5_CORE_SMOKE_LOG='${logFile}'
          cmd="$(hotcfg_core_smoke_cmd)"
          date() { cat '${dir}/clock'; }
          sleep() { printf '%s' "$(( $(cat '${dir}/clock') + 2 ))" >'${dir}/clock'; }
          curl() {
            n=$(( $(cat '${dir}/calls') + 1 )); printf '%s' "$n" >'${dir}/calls'
            printf '\\n000'
            return 7
          }
          systemctl() {
            if [[ "$*" == *"LoadState"* ]]; then
              printf 'LoadState=loaded\\nNRestarts=0\\n'
            else
              c="$(cat '${dir}/calls')"
              if (( c <= 2 )); then
                printf 'ActiveState=activating\\nSubState=auto-restart\\nResult=exit-code\\nNRestarts=1\\n'
              else
                printf 'ActiveState=activating\\nSubState=auto-restart\\nResult=exit-code\\nNRestarts=2\\n'
              fi
            fi
          }
          set +e
          eval "$cmd"
          rc=$?
          printf 'RC=%s CALLS=%s CLOCK=%s\\n' "$rc" "$(cat '${dir}/calls')" "$(cat '${dir}/clock')"
          exit 0
          `,
        ],
        { cwd: root, encoding: 'utf8', timeout: 10_000 },
      )
      assert.equal(r.status, 0, r.stderr + r.stdout)
      assert.match(r.stdout, /RC=1 CALLS=3 CLOCK=4/, `expected fast-fail only on 2nd distinct restart (call 3), got: ${r.stdout}`)
      assert.match(r.stderr, /fast-failed \(systemd crash confirmed x2\)/)
      assert.match(r.stderr, /Error: Unsafe system action state directory/)
      assert.match(r.stderr, /postgres:\/\/\[REDACTED\]/)
      assert.match(r.stderr, /Bearer \[REDACTED\]/)
      assert.match(r.stderr, /sk-\[REDACTED\]/)
      assert.doesNotMatch(r.stderr, /supersecret|eyJhbGciOi|liveSecretKey123456|jsonSecretTok99|jsonPass88/, 'secrets must be redacted from log tail')
      assert.match(r.stderr, /log-line-11/)
      assert.doesNotMatch(r.stderr, /log-line-10\b/, 'should print only last 15 lines')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v5-deploy-preflight.sh blocks unsafe system-action state dir and red CI with no same-tree evidence', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-sync-perf-pf-'))
    try {
      const bin = path.join(dir, 'bin')
      const stateDir = path.join(dir, 'state')
      const serving = path.join(dir, 'releases/rel-serving')
      mkdirSync(bin, { recursive: true })
      mkdirSync(stateDir, { recursive: true })
      const baselineRel = 'packages/commercial/agent-sandbox/ccb-baseline'
      mkdirSync(path.join(serving, path.dirname(baselineRel)), { recursive: true })
      cpSync(path.join(root, baselineRel), path.join(serving, baselineRel), { recursive: true })
      const head = runGit(root, 'rev-parse', 'HEAD')
      const envFile = path.join(dir, 'commercial-v5.env')
      writeFileSync(envFile, `OC_SYSTEM_ACTIONS_STATE_PARENT=${stateDir}\n`)

      // Fake ssh answering egress, deploy_state, readlink, baseline, and state-dir check
      writeFileSync(
        path.join(bin, 'ssh'),
        `#!/usr/bin/env bash
case "$*" in
  *"bash -s -- active"*) printf '%s\\n' 'openclaude-v5-egress@A.service 4242 /opt/openclaude/openclaude-v5-releases/rel-egress' ;;
  *sourceCommit*) printf '%s\\n' '${head}' ;;
  *psql*) cat >/dev/null; printf '%s\\n' "7|stable|A||${serving}||A|A|0||0||5|${serving}" ;;
  *"readlink -f"*) printf '%s\\n' '${serving}' ;;
  *"bash -s -- check-structure-release"*) shift; eval "$*" ;;
  *"bash -s -- ${envFile}"*) shift; "$@" ;;
  *) exit 97 ;;
esac
`,
      )
      chmodSync(path.join(bin, 'ssh'), 0o755)
      writeFileSync(path.join(bin, 'fake-proof.mjs'), 'process.stdout.write("ok\\tfake\\n");\n')
      writeFileSync(
        path.join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api ]] || exit 1
shift
url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in --paginate) shift;; --jq) jqexpr="$2"; shift 2;; *) url="$1"; shift;; esac
done
case "$url" in
  *required_status_checks*) body='{"contexts":["web-react"]}' ;;
  *check-runs*) body='{"check_runs":[{"name":"web-react","status":"completed","conclusion":"'"\${FAKE_CI_CONCL:-success}"'","html_url":"https://github.com/o/r/runs/1"}]}' ;;
  *pulls*) body='[]' ;;
  *) exit 1 ;;
esac
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
      )
      chmodSync(path.join(bin, 'gh'), 0o755)

      const qEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ALLOW_ANY_BRANCH: '1',
        KL_HOST: 'kl-test',
        OC_V5_PREFLIGHT_ENV_FILE: envFile,
        OC_V5_PREFLIGHT_NIGHTLY: '0',
        OC_V5_PREFLIGHT_CI_CHECK: '1',
        OC_V5_PREFLIGHT_STATE_UID: String(process.getuid?.() ?? 0),
        OC_V5_PREFLIGHT_PROOF_PROBE: path.join(bin, 'fake-proof.mjs'),
        OC_V5_PROOF_TEST_DATABASE_URL: 'postgres://t@127.0.0.1:55432/x_test',
        OC_V5_RELEASE_QUEUE_DB: path.join(dir, 'queue.db'),
        OC_V5_RELEASE_QUEUE_LOCK: path.join(dir, 'queue.lock'),
        OC_V5_RELEASE_QUEUE_REPO_ROOT: root,
        OC_V5_RELEASE_QUEUE_RUN_DIR: path.join(dir, 'run'),
      }
      const q = (args: string[]) => spawnSync(path.join(root, 'scripts/v5-release-queue.sh'), args, { cwd: root, encoding: 'utf8', env: qEnv })
      const qid = q(['submit', '--task', 'pf', '--branch', 'feat/x', '--sha', head, '--actor', 't']).stdout.trim()
      assert.equal(q(['acquire', '--id', qid, '--owner', 't']).status, 0)
      const pin = q([
        'pin', '--id', qid, '--sha', head, '--actor', 't',
        '--defer-notes', '隔离 CI 预检，不发布公告',
      ])
      assert.equal(pin.status, 0, pin.stderr)
      assert.equal(pin.stdout.trim(), head)

      // 1) Unsafe stateDir mode=755 -> MUST fail preflight
      chmodSync(stateDir, 0o755)
      const rBadDir = spawnSync(preflightSh, ['--', '--with-dist'], {
        cwd: root, encoding: 'utf8', env: { ...qEnv, OC_V5_RELEASE_QUEUE_ID: qid, FAKE_CI_CONCL: 'success' }, timeout: 30_000,
      })
      assert.notEqual(rBadDir.status, 0)
      assert.match(rBadDir.stderr, /system-action-dir.*mode=755/)

      // 2) Safe stateDir mode=700 + red CI -> MUST fail preflight
      chmodSync(stateDir, 0o700)
      const rRedCi = spawnSync(preflightSh, ['--', '--with-dist'], {
        cwd: root, encoding: 'utf8', env: { ...qEnv, OC_V5_RELEASE_QUEUE_ID: qid, FAKE_CI_CONCL: 'failure' }, timeout: 30_000,
      })
      assert.notEqual(rRedCi.status, 0)
      assert.match(rRedCi.stderr, /ci-preflight.*明确红灯/)

      // 3) Safe stateDir mode=700 + green CI -> MUST pass preflight
      const rOk = spawnSync(preflightSh, ['--', '--with-dist'], {
        cwd: root, encoding: 'utf8', env: { ...qEnv, OC_V5_RELEASE_QUEUE_ID: qid, FAKE_CI_CONCL: 'success' }, timeout: 30_000,
      })
      assert.equal(rOk.status, 0, rOk.stderr)
      assert.match(rOk.stderr, /✓ preflight system-action-dir:/)
      assert.match(rOk.stderr, /✓ preflight ci-preflight:/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
