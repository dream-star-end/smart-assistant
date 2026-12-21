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
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gcScript = path.join(root, 'scripts/v5-host-disk-gc.sh')

function makeSandbox() {
  const base = mkdtempSync(path.join(tmpdir(), 'v5-host-disk-gc-'))
  const optDir = path.join(base, 'opt')
  const varDir = path.join(base, 'var')
  const runDir = path.join(base, 'run')
  const etcDir = path.join(base, 'etc')
  const binDir = path.join(base, 'bin')
  mkdirSync(path.join(optDir, 'worktrees'), { recursive: true })
  mkdirSync(path.join(optDir, 'tmp'), { recursive: true })
  mkdirSync(path.join(optDir, 'openclaude-v5-selfhost'), { recursive: true })
  mkdirSync(path.join(optDir, 'openclaude-v5-aurora'), { recursive: true })
  mkdirSync(path.join(varDir, 'artifact-cache'), { recursive: true })
  mkdirSync(path.join(varDir, 'box-replay-messages'), { recursive: true })
  mkdirSync(path.join(varDir, 'host-log-policy-evidence'), { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(etcDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })

  const stateFile = path.join(runDir, 'cutover-survivor.state')
  writeFileSync(stateFile, 'phase=committed\n')

  const envFile = path.join(etcDir, 'commercial-v5-selfhost.env')
  writeFileSync(
    envFile,
    `${[
      'OC_RUNTIME_IMAGE=openclaude/openclaude-runtime:v5-cli-cc2337',
      'OC_RUNTIME_IMAGE_ID=sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3',
    ].join('\n')}\n`,
  )

  const histFile = path.join(etcDir, 'runtime-tuple-selfhost.history')
  writeFileSync(
    histFile,
    `${JSON.stringify({
      schemaVer: 3,
      image: 'openclaude/openclaude-runtime:v5-cli-cc2337',
      image_id: 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3',
    })}\n`,
  )

  const registryFile = path.join(optDir, 'worktrees-registry.json')
  const activeWt = path.join(optDir, 'worktrees/active-wt')
  const retiredWt = path.join(optDir, 'worktrees/retired-wt')
  mkdirSync(activeWt, { recursive: true })
  mkdirSync(retiredWt, { recursive: true })
  writeFileSync(
    registryFile,
    JSON.stringify({
      worktrees: {
        [activeWt]: { status: 'active' },
        [retiredWt]: { status: 'retired' },
      },
    }),
  )

  // Set mtime > 20 days ago on retiredWt, stale cache, and stale tmp
  const oldTime = new Date(Date.now() - 20 * 86400 * 1000)
  utimesSync(activeWt, oldTime, oldTime)
  utimesSync(retiredWt, oldTime, oldTime)

  const staleCache = path.join(varDir, 'artifact-cache/old-cache.bin')
  writeFileSync(staleCache, 'x'.repeat(4096))
  utimesSync(staleCache, oldTime, oldTime)

  const leaseDb = path.join(varDir, 'lease.db')
  writeFileSync(leaseDb, 'lease')
  utimesSync(leaseDb, oldTime, oldTime)

  const staleTmp = path.join(optDir, 'tmp/old.log')
  writeFileSync(staleTmp, 'old-log')
  utimesSync(staleTmp, oldTime, oldTime)

  const dockerLog = path.join(base, 'docker.log')
  const mockDocker = path.join(binDir, 'docker')
  writeFileSync(
    mockDocker,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${dockerLog}"
case "\${1:-}" in
  ps)
    echo "abc123def456"
    ;;
  inspect)
    printf 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3\topenclaude/openclaude-runtime:v5-cli-cc2337\n'
    ;;
  images)
    printf 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3\topenclaude/openclaude-runtime:v5-cli-cc2337\t2026-12-07 07:34:46 +0000 UTC\t18.6GB\n'
    printf 'sha256:57aa2645832f0000000000000000000000000000000000000000000000000000\topenclaude/openclaude-runtime:v5-cli-cc2332\t2026-11-26 09:20:13 +0000 UTC\t14.9GB\n'
    ;;
  rmi|builder)
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`,
  )
  chmodSync(mockDocker, 0o755)

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OC_DISK_GC_DOCKER_BIN: mockDocker,
    OC_DISK_GC_STATE_FILE: stateFile,
    OC_DISK_GC_DEPLOY_LOCK: path.join(runDir, 'deploy.lock'),
    OC_DISK_GC_ENV_FILE: envFile,
    OC_DISK_GC_HISTORY_FILE: histFile,
    OC_DISK_GC_OPT_DIR: optDir,
    OC_DISK_GC_VAR_DIR: varDir,
    OC_DISK_GC_REGISTRY_FILE: registryFile,
    OC_DISK_GC_SKIP_PROCESS_CHECK: '1',
    OC_DISK_GC_NOW_EPOCH: String(Math.floor(Date.UTC(2026, 11, 8, 13, 30, 0) / 1000)),
  }

  return {
    base,
    optDir,
    varDir,
    stateFile,
    envFile,
    activeWt,
    retiredWt,
    staleCache,
    leaseDb,
    staleTmp,
    dockerLog,
    env,
  }
}

describe('v5-host-disk-gc.sh', () => {
  test('passes bash -n syntax check', () => {
    execFileSync('bash', ['-n', gcScript])
  })

  test('exits 75 (SAFE_SKIP) with zero deletions when cutover-survivor.state is not committed', () => {
    const sb = makeSandbox()
    writeFileSync(sb.stateFile, 'phase=verifying\n')
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 75)
    assert.match(res.stderr, /SAFE-SKIP/)
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
    assert.equal(existsSync(sb.dockerLog), false)
  })

  test('exits 75 (SAFE_SKIP) when OC_RUNTIME_IMAGE_ID cannot be resolved', () => {
    const sb = makeSandbox()
    writeFileSync(sb.envFile, 'COMMERCIAL_ENABLED=1\n')
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 75)
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
  })

  test('dry-run identifies old image and stale dirs while leaving everything intact', () => {
    const sb = makeSandbox()
    const res = spawnSync('bash', [gcScript, '--dry-run'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /\[PROTECTED\] image=0ee2623f54a3/)
    assert.match(res.stdout, /\[CANDIDATE\] image=57aa2645832f/)
    assert.match(
      res.stdout,
      /summary mode=dry-run protected_images=1 delete_images=1 delete_var_entries=1 delete_orphan_entries=2/,
    )
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
    assert.equal(existsSync(sb.staleTmp), true)
  })

  test('apply deletes only non-protected stale targets and preserves active worktree & lease.db', () => {
    const sb = makeSandbox()
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /summary mode=apply protected_images=1 delete_images=1/)
    assert.equal(existsSync(sb.activeWt), true)
    assert.equal(existsSync(sb.leaseDb), true)
    assert.equal(existsSync(sb.retiredWt), false)
    assert.equal(existsSync(sb.staleCache), false)
    assert.equal(existsSync(sb.staleTmp), false)
  })

  test('reclaims /tmp stale artifacts (skipping process-busy), :55432 idle *_test DBs (refusing :5432), >14d session-brains (skipping symlinks & active transcripts), and invokes targeted oc-auto-gc', async (t) => {
    const sb = makeSandbox()
    t.after(() => rmSync(sb.base, { recursive: true, force: true }))

    const sysTmpDir = path.join(sb.base, 'sys-tmp')
    const logDir = path.join(sb.base, 'var-log-selfhost')
    const brainsDir = path.join(sb.base, 'session-brains')
    mkdirSync(sysTmpDir, { recursive: true })
    mkdirSync(path.join(logDir, 'host-memory'), { recursive: true })
    mkdirSync(brainsDir, { recursive: true })

    const fiveDaysAgo = new Date(Date.now() - 5 * 86400 * 1000)
    const twentyDaysAgo = new Date(Date.now() - 20 * 86400 * 1000)
    const oneDayAgo = new Date(Date.now() - 1 * 86400 * 1000)

    // 1) /tmp candidates & counterexamples
    const staleQueued = path.join(sysTmpDir, 'queued-send-app-stale')
    mkdirSync(staleQueued, { recursive: true })
    const staleQueuedFile = path.join(staleQueued, 'bundle.js')
    writeFileSync(staleQueuedFile, 'stale-bundle')
    utimesSync(staleQueuedFile, fiveDaysAgo, fiveDaysAgo)
    utimesSync(staleQueued, fiveDaysAgo, fiveDaysAgo)

    const staleWorkerBuild = path.join(sysTmpDir, 'oc-profile-worker-build-stale')
    mkdirSync(staleWorkerBuild, { recursive: true })
    utimesSync(staleWorkerBuild, fiveDaysAgo, fiveDaysAgo)

    const busyQueued = path.join(sysTmpDir, 'queued-send-app-busy')
    mkdirSync(busyQueued, { recursive: true })
    utimesSync(busyQueued, fiveDaysAgo, fiveDaysAgo)

    const youngQueued = path.join(sysTmpDir, 'queued-send-app-young')
    mkdirSync(youngQueued, { recursive: true })
    utimesSync(youngQueued, oneDayAgo, oneDayAgo)

    const unrelatedTmp = path.join(sysTmpDir, 'unrelated-scratch-dir')
    mkdirSync(unrelatedTmp, { recursive: true })
    utimesSync(unrelatedTmp, twentyDaysAgo, twentyDaysAgo)

    // Spawn a real subprocess holding CWD inside busyQueued so /proc/<pid>/cwd marks it busy
    const holder = spawn('sleep', ['180'], { cwd: busyQueued, stdio: 'ignore' })
    t.after(() => {
      holder.kill('SIGKILL')
    })
    await new Promise<void>((resolve, reject) => {
      holder.once('spawn', () => resolve())
      holder.once('error', reject)
    })

    // 2) :55432 octest PG mock (verifying non-*_test rows and :5432 are strictly rejected)
    const pgLog = path.join(sb.base, 'pg.log')
    const mockPgIsready = path.join(sb.base, 'bin', 'pg_isready')
    writeFileSync(mockPgIsready, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(mockPgIsready, 0o755)

    const mockPsql = path.join(sb.base, 'bin', 'psql')
    writeFileSync(
      mockPsql,
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${pgLog}"
if [[ "$*" == *"FROM pg_database"* ]]; then
  printf 'oc_remote_conf_1_test\\t26214400\\n'
  printf 'openclaude_test\\t46137344\\n'
  printf 'openclaude_commercial_test\\t46137344\\n'
  printf 'ocv5_gate_123_abcdef012345_test\\t123456\\n'
  printf 'openclaude_v5_selfhost\\t999999999\\n'
fi
`,
    )
    chmodSync(mockPsql, 0o755)

    // 3) session-brains (>14d) candidates & counterexamples
    const oldIdleBrain = path.join(brainsDir, '11111111111111111111111111111111')
    mkdirSync(path.join(oldIdleBrain, 'logs'), { recursive: true })
    writeFileSync(path.join(oldIdleBrain, 'logs', 'transcript.jsonl'), '{"turn":1}\n')
    utimesSync(path.join(oldIdleBrain, 'logs', 'transcript.jsonl'), twentyDaysAgo, twentyDaysAgo)
    utimesSync(path.join(oldIdleBrain, 'logs'), twentyDaysAgo, twentyDaysAgo)
    utimesSync(oldIdleBrain, twentyDaysAgo, twentyDaysAgo)

    const activeNestedBrain = path.join(brainsDir, '22222222222222222222222222222222')
    mkdirSync(path.join(activeNestedBrain, 'logs'), { recursive: true })
    writeFileSync(path.join(activeNestedBrain, 'logs', 'transcript.jsonl'), '{"turn":99}\n')
    utimesSync(path.join(activeNestedBrain, 'logs', 'transcript.jsonl'), oneDayAgo, oneDayAgo)
    utimesSync(activeNestedBrain, twentyDaysAgo, twentyDaysAgo)

    const externalBrainTarget = path.join(sb.base, 'external-brain-keep')
    mkdirSync(externalBrainTarget, { recursive: true })
    writeFileSync(path.join(externalBrainTarget, 'keep.md'), 'do-not-delete\n')
    utimesSync(externalBrainTarget, twentyDaysAgo, twentyDaysAgo)
    const symlinkBrain = path.join(brainsDir, 'symlink-brain')
    symlinkSync(externalBrainTarget, symlinkBrain)

    // 4) Targeted oc-auto-gc host-memory logs (>7d reclaimed, fresh preserved)
    const oldHostMemLog = path.join(logDir, 'host-memory', 'host-memory-old.jsonl')
    const freshHostMemLog = path.join(logDir, 'host-memory', 'host-memory-fresh.jsonl')
    writeFileSync(oldHostMemLog, '{"rss":123}\n')
    writeFileSync(freshHostMemLog, '{"rss":456}\n')
    utimesSync(oldHostMemLog, twentyDaysAgo, twentyDaysAgo)
    utimesSync(freshHostMemLog, oneDayAgo, oneDayAgo)

    const extEnv: NodeJS.ProcessEnv = {
      ...sb.env,
      OC_DISK_GC_SYS_TMP_DIR: sysTmpDir,
      OC_DISK_GC_LOG_DIR: logDir,
      OC_DISK_GC_SESSION_BRAINS_DIR: brainsDir,
      OC_DISK_GC_OCTEST_PG_ENABLED: '1',
      OC_DISK_GC_OCTEST_PG_PORT: '55432',
      OC_DISK_GC_PG_ISREADY_BIN: mockPgIsready,
      OC_DISK_GC_PSQL_BIN: mockPsql,
    }

    // Forbidden port :5432 guard must refuse to query or drop anything on :5432
    const forbiddenPortRes = spawnSync('bash', [gcScript, '--dry-run'], {
      encoding: 'utf8',
      env: { ...extEnv, OC_DISK_GC_OCTEST_PG_PORT: '5432' },
    })
    assert.equal(forbiddenPortRes.status, 0, forbiddenPortRes.stderr)
    assert.match(forbiddenPortRes.stderr, /refusing octest PG GC on forbidden\/invalid port=5432/)
    assert.equal(existsSync(pgLog), false, 'must never invoke psql when port is 5432')

    // Dry-run: previews all 3 new tiers + targeted oc-auto-gc without mutating anything
    const dryRes = spawnSync('bash', [gcScript, '--dry-run'], { encoding: 'utf8', env: extEnv })
    assert.equal(dryRes.status, 0, `${dryRes.stdout}\n${dryRes.stderr}`)
    assert.match(dryRes.stdout, /\[KEEP_BUSY\] sys_tmp=.*queued-send-app-busy/)
    assert.match(
      dryRes.stdout,
      /delete_sys_tmp_entries=2 delete_octest_dbs=1 delete_session_brains=1/,
    )
    assert.match(dryRes.stdout, /\[oc-auto-gc\] mode=dry-run scanned=2 planned=1 deleted=0/)
    assert.equal(existsSync(staleQueued), true)
    assert.equal(existsSync(oldIdleBrain), true)
    assert.equal(existsSync(oldHostMemLog), true)
    assert.doesNotMatch(readFileSync(pgLog, 'utf8'), /DROP DATABASE/)

    // Apply: reclaims only eligible targets and preserves every busy/protected/non-*_test item
    const applyRes = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: extEnv })
    assert.equal(applyRes.status, 0, `${applyRes.stdout}\n${applyRes.stderr}`)
    assert.match(applyRes.stdout, /\[oc-auto-gc\] mode=apply scanned=2 planned=1 deleted=1/)

    assert.equal(existsSync(staleQueued), false)
    assert.equal(existsSync(staleWorkerBuild), false)
    assert.equal(existsSync(busyQueued), true, 'process-busy /tmp dir must survive --apply')
    assert.equal(existsSync(youngQueued), true, 'recent /tmp dir (<2d) must survive --apply')
    assert.equal(existsSync(unrelatedTmp), true, 'unrelated /tmp dir must never be touched')

    const psqlCalls = readFileSync(pgLog, 'utf8')
    assert.match(psqlCalls, /-p 55432 .*DROP DATABASE "oc_remote_conf_1_test";/)
    assert.doesNotMatch(psqlCalls, /DROP DATABASE "(openclaude(_commercial)?_test|ocv5_gate_)/)
    assert.doesNotMatch(dryRes.stdout, /CANDIDATE.*octest_db=(openclaude(_commercial)?_test|ocv5_gate_)/)
    assert.match(psqlCalls, /d\.datname !~ '\^ocv5_gate_'/)
    assert.match(psqlCalls, /NOT IN \('openclaude_test', 'openclaude_commercial_test'/)
    assert.doesNotMatch(
      psqlCalls,
      /DROP DATABASE "openclaude_v5_selfhost"/,
      'non-*_test database must NEVER be dropped even if returned by server',
    )

    assert.equal(existsSync(oldIdleBrain), false)
    assert.equal(
      existsSync(activeNestedBrain),
      true,
      'brain dir with recent nested transcript must survive --apply',
    )
    assert.equal(
      existsSync(path.join(externalBrainTarget, 'keep.md')),
      true,
      'symlinked brain target must never be followed or deleted',
    )

    assert.equal(existsSync(oldHostMemLog), false)
    assert.equal(existsSync(freshHostMemLog), true)
  })
})
