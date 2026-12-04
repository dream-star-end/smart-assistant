/**
 * OCV5-957: Fast / Full dual-lane release pipeline, controlled land tool,
 * lease lane scheduling & debounce, Fast Lane deterministic smoke, and Full Lane
 * gate-receipt consumption tests.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const LANE_POLICY_LIB = join(REPO_ROOT, 'scripts/lib/v5-selfhost-lane-policy.sh')
const LAND_SCRIPT = join(REPO_ROOT, 'scripts/oc-selfhost-land.sh')
const LEASE_CLI = join(REPO_ROOT, 'scripts/oc-lease.sh')
const LEASE_LIB = join(REPO_ROOT, 'scripts/v5-lease-lib.sh')
const LEASE_WORKER = join(REPO_ROOT, 'scripts/v5-lease-worker.sh')
const RECEIPTS_LIB = join(REPO_ROOT, 'scripts/lib/v5-selfhost-gate-receipts.sh')
const DEPLOY_SCRIPT = join(REPO_ROOT, 'scripts/deploy-v5-selfhost.sh')

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

function makeSandbox(t: { after: (fn: () => void) => void }, prefix = 'ocv5-957-fastlane-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C.UTF-8',
  }
  return { dir, env }
}

function runBash(body: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('bash', ['--noprofile', '--norc', '-Eeu', '-o', 'pipefail', '-c', body], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function runBashAsync(
  body: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['--noprofile', '--norc', '-Eeu', '-o', 'pipefail', '-c', body], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function extractBashFn(src: string, name: string): string {
  const m = src.match(new RegExp(`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?^\\}`, 'm'))
  assert.ok(m, `missing bash function ${name}`)
  return m[0]
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Lane Policy Classification Matrix (fast vs full)
// ═════════════════════════════════════════════════════════════════════════════
describe('1. v5-selfhost-lane-policy.sh classification matrix', () => {
  test('classifies full-lane high-risk paths vs fast-lane routine paths accurately', (t) => {
    const sb = makeSandbox(t, 'ocv5-957-policy-')

    const fullPaths = [
      'migrations/001_init.sql',
      'migrations/0361.test.sql',
      'migrations/0361_test.sql',
      'migrations/__tests__/0361.sql',
      'packages/commercial/src/db/migrations/0300_add_index.sql',
      'packages/storage/migrations/002_sessions.sql',
      'packages/protocol/src/frames.ts',
      'packages/protocol/src/bar.ts',
      'packages/protocol/rest-contract-snapshot.json',
      'package-lock.json',
      'bun.lock',
      'claude-code-best/bun.lock',
      'claude-code-best/package.json',
      'runtime-image-pin.json',
      'deploy/v5/runtime-image-pin.json',
      'deploy/v5/selfhost-release-gates.json',
      'deploy/v5/harness/cron-recommended-cadence.yaml',
      'deploy/v5-selfhost/sshgate-insert.sh',
      'deploy/v5-selfhost/openclaude-v5-selfhost.service',
    ]

    for (const p of fullPaths) {
      const r = runBash(
        `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files ${q(p)}`,
        sb.env,
      )
      assert.equal(r.status, 0, `${p}: ${r.stderr}`)
      assert.equal(r.stdout.trim(), 'full', `expected full for high-risk path ${p}`)
    }

    const fastPaths = [
      'packages/web-react/src/App.tsx',
      'packages/commercial/src/ws/handler.ts',
      'packages/gateway/src/router.ts',
      'packages/commercial/src/db/migrationHelper.ts',
      'packages/protocol/src/__tests__/foo.test.ts',
      'packages/protocol/src/agentRemote.test.ts',
      'packages/protocol/src/foo.spec.ts',
      'packages/protocol/README.md',
      'deploy/v5/P0-RUNBOOK.md',
      'deploy/v5/README.md',
      'deploy/v5/guide.mdx',
      'deploy/v5-selfhost/sshgate.test.sh',
      'scripts/oc-selfhost-land.sh',
      'docs/V5_SELFHOST_PLAYBOOK.md',
      'README.md',
    ]

    for (const p of fastPaths) {
      const r = runBash(
        `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files ${q(p)}`,
        sb.env,
      )
      assert.equal(r.status, 0, `${p}: ${r.stderr}`)
      assert.equal(r.stdout.trim(), 'fast', `expected fast for routine path ${p}`)
    }

    // Mixed fast + full -> must escalate to full
    const mixed = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files packages/web-react/src/App.tsx packages/protocol/src/frames.ts`,
      sb.env,
    )
    assert.equal(mixed.status, 0, mixed.stderr)
    assert.equal(mixed.stdout.trim(), 'full')

    // Explicit env override works for fast/full and fails closed on invalid values
    const forceFast = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files deploy/v5/runtime-image-pin.json`,
      { ...sb.env, OC_V5_SELFHOST_LANE: 'fast' },
    )
    assert.equal(forceFast.status, 0, forceFast.stderr)
    assert.equal(forceFast.stdout.trim(), 'fast')

    const forceFull = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files docs/readme.md`,
      { ...sb.env, OC_V5_SELFHOST_LANE: 'full' },
    )
    assert.equal(forceFull.status, 0, forceFull.stderr)
    assert.equal(forceFull.stdout.trim(), 'full')

    const invalid = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_files docs/readme.md`,
      { ...sb.env, OC_V5_SELFHOST_LANE: 'turbo-invalid' },
    )
    assert.equal(invalid.status, 2)

    // Commercial branch detector
    const brCheck = runBash(
      [
        `source ${q(LANE_POLICY_LIB)}`,
        'selfhost_is_commercial_branch feat/v5-aurora-rewrite',
        'selfhost_is_commercial_branch refs/heads/feat/v5-aurora-rewrite',
        '! selfhost_is_commercial_branch feat/v5-selfhost',
      ].join('\n'),
      sb.env,
    )
    assert.equal(brCheck.status, 0, brCheck.stderr)
  })

  test('selfhost_classify_lane_range classifies real git ranges and fails closed on invalid base', (t) => {
    const sb = makeSandbox(t, 'ocv5-957-range-')
    const repo = join(sb.dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env: sb.env, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'feat/v5-selfhost')
    git('config', 'user.name', 'lane-test')
    git('config', 'user.email', 'lane-test@example.invalid')

    writeFileSync(join(repo, 'README.md'), 'init\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    const baseSha = git('rev-parse', 'HEAD')

    mkdirSync(join(repo, 'packages/web-react/src'), { recursive: true })
    writeFileSync(join(repo, 'packages/web-react/src/App.tsx'), 'export const x = 1\n')
    git('add', '.')
    git('commit', '-qm', 'feat(ui): tweak app')
    const uiSha = git('rev-parse', 'HEAD')

    mkdirSync(join(repo, 'packages/commercial/src/db/migrations'), { recursive: true })
    writeFileSync(join(repo, 'packages/commercial/src/db/migrations/0999_test.sql'), 'SELECT 1;\n')
    git('add', '.')
    git('commit', '-qm', 'feat(db): add migration')
    const migSha = git('rev-parse', 'HEAD')

    let r = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_range ${q(repo)} ${q(baseSha)} ${q(uiSha)}`,
      sb.env,
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'fast')

    r = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_range ${q(repo)} ${q(baseSha)} ${q(migSha)}`,
      sb.env,
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'full')

    // Missing/invalid base -> fail-closed full
    r = runBash(
      `source ${q(LANE_POLICY_LIB)}; selfhost_classify_lane_range ${q(repo)} '' ${q(uiSha)}`,
      sb.env,
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'full')
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// 2. oc-selfhost-land.sh (commercial lock, dirty guard, dry-run, ff push + ride)
// ═════════════════════════════════════════════════════════════════════════════
describe('2. oc-selfhost-land.sh controlled land workflow', () => {
  function setupLandFixture(t: { after: (fn: () => void) => void }) {
    const sb = makeSandbox(t, 'ocv5-957-land-')
    const origin = join(sb.dir, 'origin.git')
    const repo = join(sb.dir, 'wt')
    const runDir = join(sb.dir, 'run')
    const db = join(sb.dir, 'lease.db')
    mkdirSync(runDir, { recursive: true })

    execFileSync('git', ['init', '-q', '--bare', origin], { env: sb.env })
    execFileSync('git', ['init', '-q', '-b', 'feat/v5-selfhost', repo], { env: sb.env })
    const g = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env: sb.env, encoding: 'utf8' }).trim()
    g('config', 'user.name', 'land-test')
    g('config', 'user.email', 'land-test@example.invalid')
    g('remote', 'add', 'origin', origin)

    // Minimal repo scaffold with deterministic governance-fast stub & node_modules symlink
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), '{"name":"land-fixture"}\n')
    writeFileSync(
      join(repo, 'scripts/run-governance-fast.ts'),
      'import { writeFileSync } from "node:fs";\n' +
        'if (process.env.STUB_GOV_LOG) writeFileSync(process.env.STUB_GOV_LOG, process.argv.slice(2).join(" ") + "\\n");\n' +
        'if (process.env.STUB_GOV_FAIL === "1") process.exit(1);\n' +
        'process.exit(0);\n',
    )
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(repo, 'node_modules'))
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
    g('add', 'package.json', 'scripts/run-governance-fast.ts', '.gitignore')
    g('commit', '-qm', 'chore: base')
    g('push', '-q', 'origin', 'feat/v5-selfhost')
    const baseSha = g('rev-parse', 'HEAD')

    const landEnv: NodeJS.ProcessEnv = {
      ...sb.env,
      OC_V5_LEASE_DB: db,
      OC_V5_LEASE_LOCK: join(runDir, 'lease-db.lock'),
      OC_V5_LEASE_REPO_ROOT: repo,
      OC_V5_LEASE_BRANCH: 'feat/v5-selfhost',
      OC_V5_LEASE_LIVE_LINK: join(sb.dir, 'no-live'),
      OC_USER_ID: '7',
    }
    return { sb, origin, repo, db, baseSha, g, landEnv }
  }

  test('blocks commercial branch, dirty tree, and non-ff divergence; dry-run auto-classifies fast & full', (t) => {
    const f = setupLandFixture(t)

    // 1) Commercial branch hard lock (even on --dry-run --lane fast!)
    f.g('checkout', '-q', '-b', 'feat/v5-aurora-rewrite')
    let r = spawnSync('bash', [LAND_SCRIPT, '--repo', f.repo, '--lane', 'fast', '--dry-run'], {
      env: f.landEnv,
      encoding: 'utf8',
    })
    assert.equal(r.status, 3)
    assert.match(r.stderr, /商业版分支硬锁/)

    // Target commercial branch lock
    f.g('checkout', '-q', 'feat/v5-selfhost')
    r = spawnSync(
      'bash',
      [LAND_SCRIPT, '--repo', f.repo, '--branch', 'feat/v5-aurora-rewrite', '--dry-run'],
      {
        env: f.landEnv,
        encoding: 'utf8',
      },
    )
    assert.equal(r.status, 3)
    assert.match(r.stderr, /商业版分支硬锁/)

    // 2) Dirty worktree rejected
    writeFileSync(join(f.repo, 'untracked.txt'), 'dirty\n')
    r = spawnSync('bash', [LAND_SCRIPT, '--repo', f.repo, '--dry-run'], {
      env: f.landEnv,
      encoding: 'utf8',
    })
    assert.equal(r.status, 3)
    assert.match(r.stderr, /工作区不干净/)
    rmSync(join(f.repo, 'untracked.txt'))

    // 3) Clean UI commit -> dry-run auto-classifies fast and does NOT push
    f.g('checkout', '-q', '-b', 'feat/ui-tweak')
    mkdirSync(join(f.repo, 'packages/web-react/src'), { recursive: true })
    writeFileSync(join(f.repo, 'packages/web-react/src/Button.tsx'), 'export const B = 1\n')
    f.g('add', 'packages/web-react/src/Button.tsx')
    f.g('commit', '-qm', 'feat(ui): button')
    const uiSha = f.g('rev-parse', 'HEAD')

    r = spawnSync(
      'bash',
      [LAND_SCRIPT, '--repo', f.repo, '--ticket', 'OCV5-957', '--callback', 'none', '--dry-run'],
      { env: f.landEnv, encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /lane=fast \(auto=fast\)/)
    assert.match(r.stdout, /\[dry-run\] 4\) 自动发车登记:.*--lane fast --ticket OCV5-957/)
    // Origin must remain untouched at baseSha
    const remoteTip = execFileSync(
      'git',
      ['--git-dir', f.origin, 'rev-parse', 'refs/heads/feat/v5-selfhost'],
      {
        env: f.sb.env,
        encoding: 'utf8',
      },
    ).trim()
    assert.equal(remoteTip, f.baseSha)
    assert.notEqual(remoteTip, uiSha)

    // 4) High-risk protocol commit -> dry-run auto-classifies full
    mkdirSync(join(f.repo, 'packages/protocol/src'), { recursive: true })
    writeFileSync(join(f.repo, 'packages/protocol/src/frame.ts'), 'export const F = 1\n')
    f.g('add', 'packages/protocol/src/frame.ts')
    f.g('commit', '-qm', 'feat(protocol): new frame')

    r = spawnSync('bash', [LAND_SCRIPT, '--repo', f.repo, '--dry-run'], {
      env: f.landEnv,
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /lane=full \(auto=full\)/)
  })

  test('executes governance-fast + ff push + automatic oc-lease ride registration, and aborts push on gate failure', (t) => {
    const f = setupLandFixture(t)
    const govLog = join(f.sb.dir, 'gov-args.log')

    f.g('checkout', '-q', '-b', 'feat/fast-fix')
    writeFileSync(join(f.repo, 'scripts/hello.sh'), '#!/usr/bin/env bash\necho ok\n')
    f.g('add', 'scripts/hello.sh')
    f.g('commit', '-qm', 'feat: hello script')
    const headSha = f.g('rev-parse', 'HEAD')

    // Failing governance-fast MUST abort push and register nothing
    let r = spawnSync(
      'bash',
      [
        LAND_SCRIPT,
        '--repo',
        f.repo,
        '--ticket',
        'OCV5-957',
        '--callback',
        'none',
        '--owner',
        'dev-land',
      ],
      { env: { ...f.landEnv, STUB_GOV_FAIL: '1' }, encoding: 'utf8' },
    )
    assert.equal(r.status, 3)
    assert.match(r.stderr, /run-governance-fast\.ts 未通过/)
    assert.equal(
      execFileSync('git', ['--git-dir', f.origin, 'rev-parse', 'refs/heads/feat/v5-selfhost'], {
        env: f.sb.env,
        encoding: 'utf8',
      }).trim(),
      f.baseSha,
      'failed governance-fast must NOT push to remote',
    )

    // Passing governance-fast -> pushes ff-only AND registers fast ride lease with ticket
    r = spawnSync(
      'bash',
      [
        LAND_SCRIPT,
        '--repo',
        f.repo,
        '--ticket',
        'OCV5-957',
        '--callback',
        'none',
        '--owner',
        'dev-land',
      ],
      { env: { ...f.landEnv, STUB_GOV_LOG: govLog }, encoding: 'utf8' },
    )
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
    assert.match(readFileSync(govLog, 'utf8'), /--base origin\/feat\/v5-selfhost/)
    assert.equal(
      execFileSync('git', ['--git-dir', f.origin, 'rev-parse', 'refs/heads/feat/v5-selfhost'], {
        env: f.sb.env,
        encoding: 'utf8',
      }).trim(),
      headSha,
    )
    const leaseRow = execFileSync(
      'sqlite3',
      ['-noheader', f.db, "SELECT want_sha||'|'||lane||'|'||ticket_ref||'|'||status FROM lease;"],
      { encoding: 'utf8' },
    ).trim()
    assert.equal(leaseRow, `${headSha}|fast|OCV5-957|registered`)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// 3. Lease SQLite Migration + Fast Lane vs Full Lane Worker Dispatch
// ═════════════════════════════════════════════════════════════════════════════
describe('3. oc-lease & v5-lease-worker Fast Lane vs Full Lane scheduling', () => {
  test('smoothly migrates legacy SQLite tables lacking lane column without losing rows', (t) => {
    const sb = makeSandbox(t, 'ocv5-957-sqlmig-')
    const db = join(sb.dir, 'legacy-lease.db')
    const oldSha = '1'.repeat(40)

    // Create pre-OCV5-957 schema without `lane` column and insert an existing row
    execFileSync('sqlite3', [
      db,
      `
      CREATE TABLE lease (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        resource TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 0,
        owner TEXT NOT NULL,
        owner_uid TEXT NOT NULL,
        callback_session_key TEXT,
        callback_agent_id TEXT NOT NULL DEFAULT 'main',
        want_sha TEXT,
        ticket_ref TEXT,
        grant_ack_until TEXT,
        heartbeat_at TEXT,
        notify_deadline TEXT,
        last_alert_at TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE train (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        resource TEXT NOT NULL,
        target_sha TEXT NOT NULL,
        status TEXT NOT NULL,
        owner TEXT NOT NULL,
        executor_pid INTEGER,
        rel_path TEXT,
        log_path TEXT,
        evidence_json TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
        VALUES('ls-20261101T000000Z-abcdef012345','deploy:selfhost','ride','satisfied','legacy','1','${oldSha}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z');
      INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at)
        VALUES('tr-20261101T000000Z-abcdef012345','deploy:selfhost','${oldSha}','committed','worker:1','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z');
      `,
    ])

    const r = runBash(`source ${q(LEASE_LIB)}; lease_init_db`, { ...sb.env, OC_V5_LEASE_DB: db })
    assert.equal(r.status, 0, r.stderr)
    const leaseRow = execFileSync(
      'sqlite3',
      ['-noheader', db, "SELECT id||'|'||lane FROM lease;"],
      {
        encoding: 'utf8',
      },
    ).trim()
    const trainRow = execFileSync(
      'sqlite3',
      ['-noheader', db, "SELECT id||'|'||lane FROM train;"],
      {
        encoding: 'utf8',
      },
    ).trim()
    assert.equal(leaseRow, 'ls-20261101T000000Z-abcdef012345|auto')
    assert.equal(trainRow, 'tr-20261101T000000Z-abcdef012345|auto')
  })

  test('Fast Lane skips pre-dispatch CI gate with 15s debounce; Full Lane enforces 45s debounce, CI gate, and receipt consume env', (t) => {
    const sb = makeSandbox(t, 'ocv5-957-worker-')
    const origin = join(sb.dir, 'origin.git')
    const wt = join(sb.dir, 'wt')
    const releases = join(sb.dir, 'releases')
    const runDir = join(sb.dir, 'run')
    const logs = join(sb.dir, 'logs')
    const db = join(sb.dir, 'lease.db')
    const spawnEnvLog = join(sb.dir, 'spawn-env.log')
    const fakeDeploy = join(sb.dir, 'fake-deploy.sh')
    mkdirSync(releases, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    mkdirSync(logs, { recursive: true })

    execFileSync('git', ['init', '-q', '--bare', origin], { env: sb.env })
    execFileSync('git', ['init', '-q', '-b', 'feat/v5-selfhost', wt], { env: sb.env })
    const g = (...args: string[]) =>
      execFileSync('git', ['-C', wt, ...args], { env: sb.env, encoding: 'utf8' }).trim()
    g('config', 'user.name', 'worker-test')
    g('config', 'user.email', 'worker-test@example.invalid')
    g('remote', 'add', 'origin', origin)

    // Base commit (live)
    writeFileSync(join(wt, 'README.md'), 'base\n')
    g('add', '.')
    g('commit', '-qm', 'base')
    const c0 = g('rev-parse', 'HEAD')

    // Routine UI commit -> Fast Lane
    mkdirSync(join(wt, 'packages/web-react/src'), { recursive: true })
    writeFileSync(join(wt, 'packages/web-react/src/App.tsx'), 'export const fast = 1\n')
    g('add', '.')
    g('commit', '-qm', 'feat(ui): fast change')
    const cFast = g('rev-parse', 'HEAD')
    g('push', '-q', 'origin', 'feat/v5-selfhost')

    // Live at c0
    const rel0 = join(releases, `rel-${c0}`)
    mkdirSync(rel0, { recursive: true })
    writeFileSync(join(rel0, '.complete'), JSON.stringify({ sourceCommit: c0 }))
    symlinkSync(rel0, join(sb.dir, 'live'))
    writeFileSync(join(runDir, 'survivor.state'), 'phase=committed\n')
    writeFileSync(join(runDir, 'survivor.committed'), 'committed_at=2026-12-01T00:00:00Z\n')

    // Fake deploy records args + lane env + receipt consume env, then marks train committed
    writeFileSync(
      fakeDeploy,
      [
        '#!/usr/bin/env bash',
        `printf 'LANE=%s RECEIPT=%s ARGS=%s\\n' "\${OC_V5_SELFHOST_LANE:-}" "\${V5_SELFHOST_GATE_RECEIPT_CONSUME:-}" "$*" >> ${q(spawnEnvLog)}`,
        `sqlite3 -cmd ".timeout 10000" ${q(db)} "UPDATE train SET status='committed', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$OC_V5_LEASE_TRAIN_ID';"`,
        'exit 0',
      ].join('\n'),
    )
    chmodSync(fakeDeploy, 0o755)

    const baseEnv: NodeJS.ProcessEnv = {
      ...sb.env,
      OC_V5_AUTORECOVER: 'off',
      OC_V5_LEASE_DB: db,
      OC_V5_LEASE_LOCK: join(runDir, 'lease-db.lock'),
      OC_V5_LEASE_WORKER_LOCK: join(runDir, 'worker.lock'),
      OC_V5_SELFHOST_DEPLOY_LOCK: join(runDir, 'deploy.lock'),
      OC_V5_LEASE_LIVE_LINK: join(sb.dir, 'live'),
      OC_V5_LEASE_SURVIVOR_STATE: join(runDir, 'survivor.state'),
      OC_V5_LEASE_SURVIVOR_COMMITTED: join(runDir, 'survivor.committed'),
      OC_V5_LEASE_CUTOVER_GRACE_FILE: join(runDir, 'grace'),
      OC_V5_LEASE_REPO_ROOT: wt,
      OC_V5_LEASE_BRANCH: 'feat/v5-selfhost',
      OC_V5_LEASE_LOG_DIR: logs,
      OC_V5_LEASE_DEPLOY_BIN: fakeDeploy,
      OC_V5_GOVERNOR_BIN: join(sb.dir, 'no-governor'),
      OC_GOVERNOR_ROOT: join(sb.dir, 'no-governor-root'),
      OC_V5_TRAIN_DEBOUNCE_SEC: '45',
      OC_V5_GH_REPO: 'dream-star-end/openclaude',
      OC_USER_ID: '3',
      INVOCATION_ID: '',
    }

    const sqlVal = (qStr: string) =>
      execFileSync('sqlite3', ['-noheader', db, qStr], { encoding: 'utf8' }).trim()

    const tick = (nowEpoch: number, extraEnv: Record<string, string> = {}) =>
      runBash(`source ${q(LEASE_WORKER)}; lease_deploy_process_running() { return 1; }; main`, {
        ...baseEnv,
        ...extraEnv,
        OC_V5_NOW_EPOCH: String(nowEpoch),
      })

    // Register auto ride for cFast (UI-only diff -> fast lane!)
    let r = spawnSync(
      'bash',
      [
        LEASE_CLI,
        'register',
        '--resource',
        'deploy:selfhost',
        '--mode',
        'ride',
        '--lane',
        'auto',
        '--sha',
        cFast,
        '--owner',
        'dev-fast',
        '--callback',
        'none',
      ],
      { env: baseEnv, encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    const fastEpoch = Number(
      sqlVal("SELECT CAST(strftime('%s', created_at) AS INTEGER) FROM lease;"),
    )

    // At +10s (< 15s fast debounce): still debouncing
    r = tick(fastEpoch + 10, { OC_V5_WORKER_CI_STATUS_CMD: 'echo pending' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /防抖窗口中\(lane=fast\)/)
    assert.equal(sqlVal('SELECT COUNT(*) FROM train;'), '0')

    // At +16s (>= 15s fast debounce, < 45s full debounce) AND CI still pending -> Fast Lane dispatches immediately!
    r = tick(fastEpoch + 16, { OC_V5_WORKER_CI_STATUS_CMD: 'echo pending' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\[fast-lane\].*跳过前置 CI 阻塞门/)
    assert.equal(sqlVal('SELECT COUNT(*) FROM train;'), '1')
    assert.equal(sqlVal('SELECT lane FROM train;'), 'fast')

    for (let i = 0; i < 100; i++) {
      if (existsSync(spawnEnvLog) && readFileSync(spawnEnvLog, 'utf8').includes('LANE=fast')) break
      spawnSync('sleep', ['0.05'])
    }
    const fastSpawn = readFileSync(spawnEnvLog, 'utf8').trim()
    assert.match(fastSpawn, /^LANE=fast RECEIPT= ARGS=.*--lane=fast/)

    // Now simulate a high-risk migration commit -> auto-escalates to Full Lane!
    execFileSync('sqlite3', [db, 'DELETE FROM lease; DELETE FROM train; DELETE FROM event;'])
    rmSync(spawnEnvLog, { force: true })
    mkdirSync(join(wt, 'packages/commercial/src/db/migrations'), { recursive: true })
    writeFileSync(
      join(wt, 'packages/commercial/src/db/migrations/0998_mig.sql'),
      'CREATE INDEX CONCURRENTLY idx_x ON t(id);\n',
    )
    g('add', '.')
    g('commit', '-qm', 'feat(db): additive index')
    const cFull = g('rev-parse', 'HEAD')
    g('push', '-q', 'origin', 'feat/v5-selfhost')

    r = spawnSync(
      'bash',
      [
        LEASE_CLI,
        'register',
        '--resource',
        'deploy:selfhost',
        '--mode',
        'ride',
        '--lane',
        'auto',
        '--sha',
        cFull,
        '--owner',
        'dev-full',
        '--callback',
        'none',
      ],
      { env: baseEnv, encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    const fullEpoch = Number(
      sqlVal("SELECT CAST(strftime('%s', created_at) AS INTEGER) FROM lease;"),
    )

    // At +20s (> 15s fast debounce, < 45s full debounce) -> Full Lane still debouncing!
    r = tick(fullEpoch + 20, { OC_V5_WORKER_CI_STATUS_CMD: 'echo success' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /防抖窗口中\(lane=full\)/)
    assert.equal(sqlVal('SELECT COUNT(*) FROM train;'), '0')

    // At +50s with CI pending -> Full Lane enforces CI gate (0 trains)
    r = tick(fullEpoch + 50, { OC_V5_WORKER_CI_STATUS_CMD: 'echo pending' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /CI 仍在运行\/排队/)
    assert.equal(sqlVal('SELECT COUNT(*) FROM train;'), '0')

    // At +60s with CI success -> Full Lane dispatches with OC_V5_SELFHOST_LANE=full & V5_SELFHOST_GATE_RECEIPT_CONSUME=1!
    r = tick(fullEpoch + 60, { OC_V5_WORKER_CI_STATUS_CMD: 'echo success' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(sqlVal('SELECT COUNT(*) FROM train;'), '1')
    assert.equal(sqlVal('SELECT lane FROM train;'), 'full')

    for (let i = 0; i < 100; i++) {
      if (existsSync(spawnEnvLog) && readFileSync(spawnEnvLog, 'utf8').includes('LANE=full')) break
      spawnSync('sleep', ['0.05'])
    }
    const fullSpawn = readFileSync(spawnEnvLog, 'utf8').trim()
    assert.match(fullSpawn, /^LANE=full RECEIPT=1 ARGS=.*--lane=full/)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// 4. Fast Lane Deterministic Smoke & Full Lane Gate Receipt Defaults
// ═════════════════════════════════════════════════════════════════════════════
describe('4. Fast Lane deterministic smoke (skips external LLM canary) & Full Lane receipts', () => {
  test('Fast Lane runs local /healthz + oc-build + 0-5xx soak and skips external LLM canary; fails immediately on 5xx', async (t) => {
    const sb = makeSandbox(t, 'ocv5-957-smoke-')
    const rel = join(sb.dir, 'rel-fast')
    mkdirSync(join(rel, 'packages/web-react/dist'), { recursive: true })
    const expectedBuild = 'abcdef0123456789'
    writeFileSync(
      join(rel, 'packages/web-react/dist/index.html'),
      `<!doctype html><html><head><meta name="oc-build" content="${expectedBuild}"></head></html>`,
    )

    let mode: 'healthy' | '5xx' | 'bad-build' = 'healthy'
    let healthzCalls = 0
    let rootCalls = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        healthzCalls++
        if (mode === '5xx' && healthzCalls >= 2) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            pid: 4242,
            runtime: { controlPlaneEnabled: true, leadership: { state: 'leader' } },
          }),
        )
        return
      }
      if (req.url === '/') {
        rootCalls++
        res.writeHead(200, { 'Content-Type': 'text/html' })
        const buildTag = mode === 'bad-build' ? '0000000000000000' : expectedBuild
        res.end(`<html><head><meta name="oc-build" content="${buildTag}"></head></html>`)
        return
      }
      if (req.url === '/internal/v5/egress-health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, slot: 'A', listenMode: 'sd_activation' }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const port = addr.port

    const deploySrc = readFileSync(DEPLOY_SCRIPT, 'utf8')
    const lanePolicySrc = readFileSync(LANE_POLICY_LIB, 'utf8')
    const masterSrc = readFileSync(
      join(REPO_ROOT, 'scripts/v5-selfhost-master-release-lib.sh'),
      'utf8',
    )
    const smokePrelude = [
      `V5_PORT=${port}`,
      'V5_EGRESS_BIND=127.0.0.1',
      `V5_EGRESS_PORT=${port}`,
      'CUTOVER_LAST_FAIL=""',
      'cutover_clog() { echo "$*"; }',
      'cutover_fail() { CUTOVER_LAST_FAIL="$*"; echo "FAIL: $*" >&2; return 1; }',
      'tsum_mark() { :; }',
      'tsum_note() { echo "NOTE $1=$2"; }',
      'host_log_policy_check_release() { return 0; }',
      'egress_live_release_has_slots() { return 1; }',
      'egress_describe_topology() { echo slotA; }',
      'user_contract_gate() { echo "EXTERNAL_CANARY_CALLED"; return 0; }',
      extractBashFn(masterSrc, 'dist_oc_build'),
      extractBashFn(lanePolicySrc, 'fast_lane_deterministic_smoke_gate'),
      extractBashFn(deploySrc, 'cutover_smoke_against_release'),
    ].join('\n')

    // 1) Healthy Fast Lane cutover_smoke_against_release -> passes, skips external LLM canary!
    const okRun = await runBashAsync(
      [
        smokePrelude,
        'SELFHOST_EFFECTIVE_LANE=fast',
        'OC_V5_FAST_SMOKE_SOAK_SEC=1',
        'OC_V5_FAST_SMOKE_POLL_SEC=1',
        `cutover_smoke_against_release ${q(rel)}`,
      ].join('\n'),
      sb.env,
    )
    assert.equal(okRun.status, 0, `stdout=${okRun.stdout}\nstderr=${okRun.stderr}`)
    assert.match(okRun.stdout, /NOTE smokeMode=fast-deterministic/)
    assert.doesNotMatch(okRun.stdout, /EXTERNAL_CANARY_CALLED/)
    assert.ok(healthzCalls >= 2 && rootCalls >= 2, 'must probe repeatedly across soak window')

    // 1b) Full Lane cutover_smoke_against_release -> DOES invoke user_contract_gate (external canary)
    const fullRun = await runBashAsync(
      [
        smokePrelude,
        'SELFHOST_EFFECTIVE_LANE=full',
        `cutover_smoke_against_release ${q(rel)}`,
      ].join('\n'),
      sb.env,
    )
    assert.equal(fullRun.status, 0, `stdout=${fullRun.stdout}\nstderr=${fullRun.stderr}`)
    assert.match(fullRun.stdout, /NOTE smokeMode=full-canary/)
    assert.match(fullRun.stdout, /EXTERNAL_CANARY_CALLED/)

    // 2) 5xx injected mid-soak -> MUST fail immediately (triggering rollback)
    mode = '5xx'
    healthzCalls = 0
    const fail5xx = await runBashAsync(
      [
        smokePrelude,
        'SELFHOST_EFFECTIVE_LANE=fast',
        'OC_V5_FAST_SMOKE_SOAK_SEC=2',
        'OC_V5_FAST_SMOKE_POLL_SEC=1',
        `fast_lane_deterministic_smoke_gate ${q(rel)}`,
      ].join('\n'),
      sb.env,
    )
    assert.notEqual(fail5xx.status, 0)
    assert.match(fail5xx.stderr, /返回 5xx \(http=502/)

    // 3) oc-build mismatch -> MUST fail immediately
    mode = 'bad-build'
    const failBuild = await runBashAsync(
      [
        smokePrelude,
        'SELFHOST_EFFECTIVE_LANE=fast',
        'OC_V5_FAST_SMOKE_SOAK_SEC=0',
        'OC_V5_FAST_SMOKE_POLL_SEC=1',
        `fast_lane_deterministic_smoke_gate ${q(rel)}`,
      ].join('\n'),
      sb.env,
    )
    assert.notEqual(failBuild.status, 0)
    assert.match(failBuild.stderr, /oc-build=0000000000000000 不等于 release dist/)
  })

  test('Full Lane enables gate-receipt consumption by default with safe local fallback on miss', (t) => {
    const sb = makeSandbox(t, 'ocv5-957-receipt-')
    const sha = 'a'.repeat(40)

    // Full Lane enables receipt consumption even without OC_SELFHOST_GATE_RECEIPTS=1, and safely falls back on miss
    const fullMiss = runBash(
      [
        `source ${q(RECEIPTS_LIB)}`,
        'mlog() { echo "$*"; }',
        'tsum_note() { echo "NOTE $1=$2"; }',
        `MASTER_GATE_TMPDIR=${q(sb.dir)}`,
        'OC_V5_SELFHOST_LANE=full',
        'timeout() { echo "FETCH_CALLED"; return 1; }',
        `master_gate_receipt_prepare ${q(sb.dir)} ${sha}`,
        'test -z "$MASTER_GATE_RECEIPT_IDS"',
        `! master_gate_receipt_has watch-gate ${sha}`,
      ].join('\n'),
      sb.env,
    )
    assert.equal(fullMiss.status, 0, fullMiss.stderr)
    assert.match(fullMiss.stdout, /gate receipt miss → original local gates/)
    assert.match(fullMiss.stdout, /NOTE gateReceipt\.result=local-fallback/)

    // Explicit opt-out V5_SELFHOST_GATE_RECEIPT_CONSUME=0 disables receipt fetch even in Full Lane
    const fullOptOut = runBash(
      [
        `source ${q(RECEIPTS_LIB)}`,
        'mlog() { echo "$*"; }',
        'tsum_note() { :; }',
        `MASTER_GATE_TMPDIR=${q(sb.dir)}`,
        'OC_V5_SELFHOST_LANE=full',
        'V5_SELFHOST_GATE_RECEIPT_CONSUME=0',
        'timeout() { echo "SHOULD_NOT_FETCH"; return 1; }',
        `master_gate_receipt_prepare ${q(sb.dir)} ${sha}`,
      ].join('\n'),
      sb.env,
    )
    assert.equal(fullOptOut.status, 0, fullOptOut.stderr)
    assert.doesNotMatch(fullOptOut.stdout, /SHOULD_NOT_FETCH/)
  })

  test('deploy-v5-selfhost.sh defaults graceful drain on, wraps CI gate for Fast Lane, and workflows parse cleanly', () => {
    const deploySrc = readFileSync(DEPLOY_SCRIPT, 'utf8')
    assert.match(deploySrc, /export SELFHOST_GRACEFUL_DRAIN="\$\{SELFHOST_GRACEFUL_DRAIN:-1\}"/)
    assert.match(
      deploySrc,
      /export SELFHOST_OLD_SLOT_WARM_SEC="\$\{SELFHOST_OLD_SLOT_WARM_SEC:-300\}"/,
    )
    assert.match(deploySrc, /--lane=\*\)/)
    assert.match(deploySrc, /fast_lane_deterministic_smoke_gate "\$rel"/)

    // Verify all 6 modified workflows parse cleanly as YAML and gate-receipts is promoted from DRAFT
    for (const wf of [
      'v5-selfhost-gate-receipts.yml',
      'v5-selfhost-gates.yml',
      'v5-selfhost-tests.yml',
      'v5-selfhost-web-react.yml',
      'v5-selfhost-commercial.yml',
      'v5-selfhost-release-gates.yml',
    ]) {
      const raw = readFileSync(join(REPO_ROOT, '.github/workflows', wf), 'utf8')
      const doc = parseYaml(raw) as Record<string, unknown>
      assert.ok(
        doc && typeof doc === 'object' && 'jobs' in doc,
        `${wf} must parse as valid workflow YAML`,
      )
    }
    const receiptsRaw = readFileSync(
      join(REPO_ROOT, '.github/workflows/v5-selfhost-gate-receipts.yml'),
      'utf8',
    )
    assert.doesNotMatch(receiptsRaw, /DRAFT gate-policy change/)
    const receiptsDoc = parseYaml(receiptsRaw) as {
      on: { push?: { branches?: string[] }; merge_group?: unknown }
    }
    assert.deepEqual(receiptsDoc.on.push?.branches, ['feat/v5-selfhost'])
    assert.ok(receiptsDoc.on.merge_group)

    // Verify v5-selfhost-commercial.yml 4-shard parallel topology & zero-weakening gate contract
    const commRaw = readFileSync(
      join(REPO_ROOT, '.github/workflows/v5-selfhost-commercial.yml'),
      'utf8',
    )
    const commDoc = parseYaml(commRaw) as {
      name: string
      jobs: Record<
        string,
        {
          name?: string
          needs?: string | string[]
          if?: string
          strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: string[] } }
          services?: Record<string, unknown>
          steps?: Array<{
            name?: string
            uses?: string
            run?: string
            with?: Record<string, unknown>
          }>
        }
      >
    }
    assert.equal(commDoc.name, 'V5 selfhost commercial')
    assert.ok(commDoc.jobs.scope, 'scope job must remain')
    assert.ok(commDoc.jobs.typecheck, 'typecheck job must remain')

    const shardJob = commDoc.jobs['commercial-unit-shard']
    assert.ok(shardJob, 'commercial-unit-shard job must exist')
    assert.equal(shardJob.strategy?.['fail-fast'], false)
    assert.deepEqual(shardJob.strategy?.matrix?.shard, ['1/4', '2/4', '3/4', '4/4'])
    assert.ok(shardJob.services?.postgres && shardJob.services?.redis)
    const shardSteps = shardJob.steps ?? []
    assert.ok(
      shardSteps.some(
        (s) =>
          typeof s.run === 'string' &&
          s.run.includes('COMMERCIAL_UNIT_SHARD=${{ matrix.shard }}') &&
          s.run.includes('npm run test:commercial:unit:gate'),
      ),
      'commercial-unit-shard must pass COMMERCIAL_UNIT_SHARD=${{ matrix.shard }} to test:commercial:unit:gate',
    )
    assert.ok(
      shardSteps.some(
        (s) =>
          typeof s.run === 'string' &&
          s.run.includes('libreoffice-writer') &&
          s.run.includes('fonts-noto-cjk'),
      ),
      'commercial-unit-shard must keep isolated proof runtimes',
    )
    const shardUpload = shardSteps.find((s) => s.uses === 'actions/upload-artifact@v4')
    assert.equal(shardUpload?.with?.['if-no-files-found'], 'error')

    const pgJob = commDoc.jobs['commercial-pg-proofs']
    assert.ok(pgJob, 'commercial-pg-proofs job must exist')
    assert.ok(pgJob.services?.postgres && pgJob.services?.redis)
    const pgSteps = pgJob.steps ?? []
    for (const needle of [
      'register.integ.test.ts',
      'finalizeJournalReconciler.integ.test.ts',
      'pgSessionsBackend.integ.test.ts',
      'check-v5-system-pg-receipt-proofs.ts',
    ]) {
      assert.ok(
        pgSteps.some((s) => typeof s.run === 'string' && s.run.includes(needle)),
        `commercial-pg-proofs must include ${needle}`,
      )
    }
    const pgUpload = pgSteps.find((s) => s.uses === 'actions/upload-artifact@v4')
    assert.equal(pgUpload?.with?.name, 'system-pg-receipts-tap')
    assert.equal(pgUpload?.with?.['if-no-files-found'], 'error')

    const gateJob = commDoc.jobs['commercial-unit']
    assert.ok(gateJob, 'commercial-unit summary gate job must remain')
    assert.equal(gateJob.name, 'selfhost-commercial-unit (known-failures diff gate)')
    assert.deepEqual(gateJob.needs, ['scope', 'commercial-unit-shard', 'commercial-pg-proofs'])
    assert.match(
      gateJob.if ?? '',
      /!cancelled\(\)\s*&&\s*\(needs\.scope\.result != 'success' \|\| needs\.scope\.outputs\.run_commercial != 'false'\)/,
    )
    const gateSteps = gateJob.steps ?? []
    assert.ok(
      gateSteps.some(
        (s) =>
          typeof s.run === 'string' &&
          s.run.includes('SHARD_RESULT') &&
          s.run.includes('PG_PROOFS_RESULT'),
      ),
      'commercial-unit must explicitly assert both upstream jobs succeeded',
    )
    assert.ok(
      gateSteps.some(
        (s) =>
          typeof s.run === 'string' &&
          s.run.includes('node .github/scripts/check-known-failures-policy.mjs'),
      ),
      'commercial-unit must run known-failures admission policy',
    )
  })
})
