/**
 * OCV5-1159: Regression tests for selfhost lease failure callback scoping:
 *   1. Culprit-only failure attribution (never wake innocent co-riders on tip CI failure / external push)
 *   2. Same-session automatic supersede of older registered rides (+ full lane inheritance + per-session tip dedupe)
 *   3. Automatic expiry of stale pending ci-failed alerts when tip advances or CI recovers (prevents in_flight replay storms)
 *   4. Train-failed & pre-CI rejection protect innocent co-riders across tick 1 and tick 2 without re-dispatch loops
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const LEASE_WORKER = join(REPO_ROOT, 'scripts/v5-lease-worker.sh')
const LEASE_CLI = join(REPO_ROOT, 'scripts/oc-lease.sh')

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

function execAsync(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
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

async function createScopingFixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'ocv5-1159-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const binDir = join(dir, 'bin')
  const originBare = join(dir, 'origin.git')
  const pushWt = join(dir, 'push-wt')
  const repoWt = join(dir, 'repo-wt')
  const runDir = join(dir, 'run')
  const logDir = join(dir, 'logs')
  const relDir = join(dir, 'releases')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(relDir, { recursive: true })

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C.UTF-8',
  // OCV5-1165: default required CI is now v5-ci.yml; these referee fixtures model the legacy three-workflow set.
    OC_V5_CI_REQUIRED_WORKFLOWS: 'V5 selfhost gates,V5 selfhost release gates,V5 selfhost commercial',
  }

  const g = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env: baseEnv, encoding: 'utf8' }).trim()

  execFileSync('git', ['init', '-q', '--bare', originBare], { env: baseEnv })
  execFileSync('git', ['init', '-q', '-b', 'feat/v5-selfhost', pushWt], { env: baseEnv })
  g(pushWt, 'config', 'user.name', 'scoping-test')
  g(pushWt, 'config', 'user.email', 'scoping-test@example.invalid')
  g(pushWt, 'remote', 'add', 'origin', originBare)

  const mk = (name: string) => {
    writeFileSync(join(pushWt, `${name}.txt`), `${name}\n`)
    g(pushWt, 'add', '.')
    g(pushWt, 'commit', '-qm', name)
    return g(pushWt, 'rev-parse', 'HEAD')
  }

  const c0 = mk('c0')
  g(pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
  execFileSync('git', ['clone', '-q', '-b', 'feat/v5-selfhost', originBare, repoWt], {
    env: baseEnv,
  })
  g(repoWt, 'config', 'user.name', 'scoping-test')
  g(repoWt, 'config', 'user.email', 'scoping-test@example.invalid')

  const liveLink = join(dir, 'live')
  const survivorState = join(runDir, 'cutover-survivor.state')
  const survivorCommitted = join(runDir, 'cutover-survivor.committed')
  const setLive = (sha: string) => {
    const rel = join(relDir, `rel-${sha.slice(0, 9)}`)
    mkdirSync(rel, { recursive: true })
    writeFileSync(join(rel, '.complete'), JSON.stringify({ sourceCommit: sha }))
    rmSync(liveLink, { force: true })
    execFileSync('ln', ['-sfn', rel, liveLink], { env: baseEnv })
    writeFileSync(survivorState, JSON.stringify({ phase: 'committed' }))
    writeFileSync(survivorCommitted, '1')
  }
  setLive(c0)

  const ghRespFile = join(dir, 'gh-runs.json')
  writeFileSync(ghRespFile, JSON.stringify({ workflow_runs: [] }))
  const setRuns = (runs: Array<Record<string, unknown>>) => {
    writeFileSync(ghRespFile, JSON.stringify({ workflow_runs: runs }))
  }

  const fakeGh = join(binDir, 'gh')
  writeFileSync(fakeGh, `#!/usr/bin/env bash\ncat ${q(ghRespFile)}\n`)
  chmodSync(fakeGh, 0o755)

  const taskLog = join(dir, 'task.log')
  const fakeTask = join(binDir, 'fake-oc-task')
  writeFileSync(
    fakeTask,
    `#!/usr/bin/env bash
case "$1 $2" in
  "ticket get") cat ${q(taskLog)} 2>/dev/null || true ;;
  "ticket comment") echo "$3 $5" >> ${q(taskLog)}; echo '{"ok":true}' ;;
  *) exit 1 ;;
esac
`,
  )
  chmodSync(fakeTask, 0o755)

  const startsLog = join(dir, 'deploy-starts.log')
  const fakeDeployMode = join(dir, 'deploy.mode')
  writeFileSync(fakeDeployMode, 'commit')
  const db = join(dir, 'lease.db')
  const fakeDeploy = join(binDir, 'fake-deploy.sh')
  writeFileSync(
    fakeDeploy,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$$ $*" >> ${q(startsLog)}
train=""; target=""
for a in "$@"; do
  case "$a" in
    --lease-train=*) train="\${a#*=}" ;;
    --target-sha=*) target="\${a#*=}" ;;
  esac
done
mode="$(cat ${q(fakeDeployMode)})"
sleep 0.2
if [[ "$mode" == "fail" ]]; then
  sqlite3 -cmd '.timeout 5000' ${q(db)} "BEGIN IMMEDIATE;
    UPDATE train SET status='failed', reason='fake deploy gate failed', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$train';
    INSERT INTO event(subject_id,event,actor,detail,created_at) VALUES('$train','train-failed','deploy:$$','fake deploy gate failed',strftime('%Y-%m-%dT%H:%M:%SZ','now'));
    COMMIT;"
  touch ${q(runDir)}/"finished-$target"
  exit 1
fi
rel=${q(relDir)}/rel-\${target:0:9}
mkdir -p "$rel"
printf '{"sourceCommit":"%s"}\n' "$target" > "$rel/.complete"
ln -sfn "$rel" ${q(liveLink)}
printf '{"phase":"committed"}\n' > ${q(survivorState)}
touch ${q(survivorCommitted)}
sqlite3 -cmd '.timeout 5000' ${q(db)} "UPDATE train SET status='committed', rel_path='$rel', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$train';"
touch ${q(runDir)}/"finished-$target"
`,
  )
  chmodSync(fakeDeploy, 0o755)

  const secret = 'b'.repeat(64)
  const secretFile = join(dir, 'callback.env')
  writeFileSync(secretFile, `OC_LEASE_CALLBACK_SECRET=${secret}\n`)

  const sessionDeliveries: Array<{ sessionId: string; text: string; clientMessageId: string }> = []
  let busySessions = new Set<string>()

  const server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, string>) : {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/internal/v3/lease-callback/validate') {
        res.end(JSON.stringify({ kind: 'validated' }))
        return
      }
      const sid = body.sessionId ?? ''
      if (busySessions.has(sid)) {
        res.end(JSON.stringify({ kind: 'in_flight' }))
        return
      }
      sessionDeliveries.push({
        sessionId: sid,
        text: body.text ?? '',
        clientMessageId: body.clientMessageId ?? '',
      })
      res.end(JSON.stringify({ kind: 'injected' }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')

  const workerEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    OC_USER_ID: '3',
    OC_V5_AUTORECOVER: 'off',
    OC_V5_TRAIN_DEBOUNCE_SEC: '0',
    OC_V5_GOVERNOR_MODE_FILE: join(runDir, 'no-mode.json'),
    OC_V5_GOVERNOR_BIN: join(dir, 'no-governor'),
    OC_V5_LEASE_DB: db,
    OC_V5_LEASE_LOCK: join(runDir, 'lease-db.lock'),
    OC_V5_LEASE_WORKER_LOCK: join(runDir, 'lease-worker.lock'),
    OC_V5_SELFHOST_DEPLOY_LOCK: join(runDir, 'deploy.lock'),
    OC_V5_LEASE_LIVE_LINK: liveLink,
    OC_V5_LEASE_SURVIVOR_STATE: survivorState,
    OC_V5_LEASE_SURVIVOR_COMMITTED: survivorCommitted,
    OC_V5_LEASE_REPO_ROOT: repoWt,
    OC_V5_LEASE_BRANCH: 'feat/v5-selfhost',
    OC_V5_LEASE_LOG_DIR: logDir,
    OC_V5_LEASE_DEPLOY_BIN: fakeDeploy,
    OC_V5_LEASE_TASK_CLI: fakeTask,
    OC_V5_LEASE_CALLBACK_SECRET_FILE: secretFile,
    OC_V5_LEASE_CALLBACK_URL: `http://127.0.0.1:${addr.port}/internal/v3/lease-callback`,
    OC_V5_GH_REPO: 'test-org/test-repo',
    OC_V5_SELFHOST_REQUIRE_CI_GREEN: '1',
  }

  const sqlVal = (qStr: string) =>
    execFileSync('sqlite3', ['-noheader', db, qStr], { encoding: 'utf8' }).trim()

  const registerRide = async (opts: {
    sha: string
    sessionId: string
    ticket?: string
    lane?: string
    owner?: string
  }) => {
    const args = [
      LEASE_CLI,
      'register',
      '--resource',
      'deploy:selfhost',
      '--mode',
      'ride',
      '--lane',
      opts.lane ?? 'full',
      '--sha',
      opts.sha,
      '--callback',
      'auto',
    ]
    if (opts.ticket) args.push('--ticket', opts.ticket)
    if (opts.owner) args.push('--owner', opts.owner)
    const r = await execAsync('bash', args, {
      ...workerEnv,
      OC_SESSION_KEY: `agent:main:webchat:dm:${opts.sessionId}`,
    })
    assert.equal(r.status, 0, `register failed: ${r.stderr}`)
    return r
  }

  const tick = (extraEnv: NodeJS.ProcessEnv = {}) =>
    execAsync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-Eeu',
        '-o',
        'pipefail',
        '-c',
        `source ${q(LEASE_WORKER)}; lease_deploy_process_running() { return 1; }
        if [[ "\${TEST_HOLD_DISPATCH:-0}" == 1 ]]; then
          # Simulate an unavailable remote: prove delivery happens *before* PR checks.
          resolve_pr_leases() { exit 0; }
        fi
        main`,
      ],
      { ...workerEnv, ...extraEnv },
    )

  // Do not race a zero-timeout sqlite3 reader against the detached writer
  // closing its WAL. Synchronize by SHA, then assert the actual DB state.
  const waitForWriter = async (sha: string) => {
    const marker = join(runDir, 'finished-' + sha)
    for (let i = 0; i < 100 && !existsSync(marker); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(existsSync(marker), 'fake deploy did not finish writing ' + sha)
  }

  return {
    waitForWriter,
    dir,
    db,
    pushWt,
    repoWt,
    startsLog,
    fakeDeployMode,
    sessionDeliveries,
    setBusySessions: (ids: string[]) => {
      busySessions = new Set(ids)
    },
    g,
    mk,
    c0,
    setRuns,
    sqlVal,
    registerRide,
    tick,
  }
}

describe('OCV5-1159: Lease failure callback scoping, same-session supersede, dedupe & stale alert expiry', () => {
  test('1. CI failure wakes ONLY culprit session (want_sha=tip) and external push wakes at most 1 latest session', async (t) => {
    const f = await createScopingFixture(t)

    // Innocent co-rider A registers c1
    const c1 = f.mk('c1-innocent')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c1, sessionId: 'sessInnocentA', ticket: 'OCV5-2001' })

    // Culprit rider B pushes c2 and registers c2
    const c2 = f.mk('c2-culprit')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c2, sessionId: 'sessCulpritB', ticket: 'OCV5-2002' })

    // CI fails on tip c2 -> MUST wake ONLY sessCulpritB, NOT sessInnocentA
    f.setRuns([
      {
        id: 1,
        name: 'V5 selfhost gates',
        path: '.github/workflows/v5-selfhost-gates.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-08T15:00:00Z',
      },
      {
        id: 2,
        name: 'V5 selfhost release gates',
        path: '.github/workflows/v5-selfhost-release-gates.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:00:00Z',
      },
      {
        id: 3,
        name: 'V5 selfhost commercial',
        path: '.github/workflows/v5-selfhost-commercial.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:00:00Z',
      },
    ])
    let r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(
      f.sessionDeliveries.map((d) => d.sessionId),
      ['sessCulpritB'],
      'only culprit session matching tip should be woken',
    )
    assert.equal(f.sqlVal("SELECT COUNT(*) FROM lease WHERE status='registered';"), '2')

    // External bare push c3 (no ride has want_sha=c3) fails CI -> wakes ONLY latest 1 session (sessCulpritB), NOT sessInnocentA
    const c3 = f.mk('c3-external-push')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    f.setRuns([
      {
        id: 11,
        name: 'V5 selfhost gates',
        path: '.github/workflows/v5-selfhost-gates.yml',
        head_sha: c3,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-08T15:05:00Z',
      },
      {
        id: 12,
        name: 'V5 selfhost release gates',
        path: '.github/workflows/v5-selfhost-release-gates.yml',
        head_sha: c3,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:05:00Z',
      },
      {
        id: 13,
        name: 'V5 selfhost commercial',
        path: '.github/workflows/v5-selfhost-commercial.yml',
        head_sha: c3,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:05:00Z',
      },
    ])
    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(
      f.sessionDeliveries.map((d) => d.sessionId),
      ['sessCulpritB', 'sessCulpritB'],
      'external push fallback must wake at most 1 latest session and never broadcast to earlier innocent sessions',
    )
  })

  test('2. Same-session re-register supersedes older ride (inheriting full lane) & per-(session,tip) dedupe prevents multi-alert spam', async (t) => {
    const f = await createScopingFixture(t)

    const c1 = f.mk('c1-first')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c1, sessionId: 'sessSame', ticket: 'OCV5-2010', lane: 'full' })
    const oldId = f.sqlVal('SELECT id FROM lease ORDER BY seq DESC LIMIT 1;')

    // Push c2 and re-register from SAME session with lane=auto
    const c2 = f.mk('c2-followup')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c2, sessionId: 'sessSame', ticket: 'OCV5-2010', lane: 'auto' })
    const newId = f.sqlVal(
      "SELECT id FROM lease WHERE status='registered' ORDER BY seq DESC LIMIT 1;",
    )

    assert.notEqual(oldId, newId)
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${oldId}';`), 'cancelled')
    assert.equal(
      f.sqlVal(`SELECT json_extract(result_json,'$.supersededBy') FROM lease WHERE id='${oldId}';`),
      newId,
    )
    assert.equal(
      f.sqlVal(`SELECT lane FROM lease WHERE id='${newId}';`),
      'full',
      'superseding ride must inherit full lane from superseded ride',
    )

    // Inject a legacy duplicate registered ride for the same session & same tip c2 to verify session+tip dedupe
    f.sqlVal(`
      INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,want_sha,ticket_ref,lane,created_at,updated_at)
      VALUES('ls-20261208T150000Z-111111111111','deploy:selfhost','ride','registered','legacy-dup','3','agent:main:webchat:dm:sessSame','${c2}','OCV5-2010','full',strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'));
    `)
    f.setRuns([
      {
        id: 1,
        name: 'V5 selfhost gates',
        path: '.github/workflows/v5-selfhost-gates.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-08T15:10:00Z',
      },
      {
        id: 2,
        name: 'V5 selfhost release gates',
        path: '.github/workflows/v5-selfhost-release-gates.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:10:00Z',
      },
      {
        id: 3,
        name: 'V5 selfhost commercial',
        path: '.github/workflows/v5-selfhost-commercial.yml',
        head_sha: c2,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:10:00Z',
      },
    ])
    const r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(
      f.sessionDeliveries.length,
      1,
      'same session must receive at most 1 CI-failed alert for tip',
    )
  })

  test('3. Stale in_flight pending ci-failed alerts are auto-expired once tip advances (no delayed replay storm)', async (t) => {
    const f = await createScopingFixture(t)

    const c1 = f.mk('c1-red')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c1, sessionId: 'sessBusy', ticket: 'OCV5-2020' })

    // Session is busy (in_flight) when c1 CI fails -> alert remains pending
    f.setBusySessions(['sessBusy'])
    f.setRuns([
      {
        id: 1,
        name: 'V5 selfhost gates',
        path: '.github/workflows/v5-selfhost-gates.yml',
        head_sha: c1,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-08T15:20:00Z',
      },
      {
        id: 2,
        name: 'V5 selfhost release gates',
        path: '.github/workflows/v5-selfhost-release-gates.yml',
        head_sha: c1,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:20:00Z',
      },
      {
        id: 3,
        name: 'V5 selfhost commercial',
        path: '.github/workflows/v5-selfhost-commercial.yml',
        head_sha: c1,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-08T15:20:00Z',
      },
    ])
    let r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(f.sessionDeliveries.length, 0)
    assert.equal(
      f.sqlVal(`SELECT status FROM outbox WHERE id LIKE '%:ci-failed:${c1}';`),
      'pending',
    )

    // Now push c2 (another session registers c2) and sessBusy becomes idle!
    const c2 = f.mk('c2-newer')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: c2, sessionId: 'sessOther', ticket: 'OCV5-2021' })
    f.setBusySessions([])
    // Force c1 outbox next_attempt_at to past so deliver_outbox would replay it unless expired first
    f.sqlVal("UPDATE outbox SET next_attempt_at='2000-01-01T00:00:00Z';")
    f.setRuns([
      {
        id: 21,
        name: 'V5 selfhost gates',
        path: '.github/workflows/v5-selfhost-gates.yml',
        head_sha: c2,
        event: 'push',
        status: 'in_progress',
        conclusion: null,
        created_at: '2026-12-08T15:25:00Z',
      },
    ])

    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(
      f.sqlVal(`SELECT status FROM outbox WHERE id LIKE '%:ci-failed:${c1}';`),
      'expired',
      'stale pending ci-failed alert for old tip must be expired before delivery',
    )
    assert.equal(
      f.sessionDeliveries.length,
      0,
      'idle session must NOT be woken by stale ci-failed alert from superseded tip',
    )
  })

  test('4. Train failed fails ONLY culprit ride and protects innocent co-rider across multiple ticks until new tip succeeds', async (t) => {
    const f = await createScopingFixture(t)

    const c1 = f.mk('c1-innocent-train')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({
      sha: c1,
      sessionId: 'sessInnocentTrain',
      ticket: 'OCV5-2030',
      lane: 'fast',
    })

    const c2 = f.mk('c2-bad-train')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({
      sha: c2,
      sessionId: 'sessCulpritTrain',
      ticket: 'OCV5-2031',
      lane: 'fast',
    })

    // Dispatch fast-lane train that fails deterministically (deploy:* reports train-failed)
    writeFileSync(f.fakeDeployMode, 'fail')
    let r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    await f.waitForWriter(c2)
    assert.equal(f.sqlVal('SELECT status FROM train ORDER BY seq DESC LIMIT 1;'), 'failed')

    // Tick 1 after failure: ONLY sessCulpritTrain becomes failed & woken; sessInnocentTrain stays registered & quiet
    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(f.sqlVal("SELECT status FROM lease WHERE owner='sessCulpritTrain';"), 'failed')
    assert.equal(
      f.sqlVal("SELECT status FROM lease WHERE owner='sessInnocentTrain';"),
      'registered',
    )
    assert.deepEqual(
      f.sessionDeliveries.map((d) => d.sessionId),
      ['sessCulpritTrain'],
    )

    // Tick 2 on same failed tip: MUST NOT re-dispatch AND MUST NOT fallback-fail sessInnocentTrain!
    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM train;'), '1', 'must not auto-retrain failed tip')
    assert.equal(
      f.sqlVal("SELECT status FROM lease WHERE owner='sessInnocentTrain';"),
      'registered',
    )
    assert.deepEqual(
      f.sessionDeliveries.map((d) => d.sessionId),
      ['sessCulpritTrain'],
    )

    // Culprit fixes and pushes c3 -> train commits -> BOTH innocent co-rider and new culprit ride settle to satisfied
    writeFileSync(f.fakeDeployMode, 'commit')
    const c3 = f.mk('c3-fixed-train')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({
      sha: c3,
      sessionId: 'sessCulpritTrain',
      ticket: 'OCV5-2031',
      lane: 'fast',
    })
    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    await f.waitForWriter(c3)
    assert.equal(f.sqlVal('SELECT status FROM train ORDER BY seq DESC LIMIT 1;'), 'committed')
    r = await f.tick()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(f.sqlVal("SELECT status FROM lease WHERE owner='sessInnocentTrain';"), 'satisfied')
    assert.equal(
      f.sqlVal("SELECT COUNT(*) FROM lease WHERE owner='sessCulpritTrain' AND status='satisfied';"),
      '1',
    )
  })

  test('5. Moving tip: mapped source gets the repair turn before PR/dispatch, with atomic receipt and busy retry', async t => {
    const f = await createScopingFixture(t)
    const env = { OC_V5_SELFHOST_REQUIRE_CI_GREEN: '0' }
    const push = async (name: string) => {
      const sha = f.mk(name)
      f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
      await f.registerRide({ sha, sessionId: name, lane: 'fast' })
      return sha
    }
    mkdirSync(join(f.pushWt, 'packages/demo/src'), { recursive: true })
    writeFileSync(join(f.pushWt, 'packages/demo/src/bad.ts'), 'export const load = (p) => import(p)\n')
    const bad = await push('introducer')
    const tip = await push('passenger')
    f.sqlVal(`INSERT INTO release_subscription_v1(lease_id,uid,session_key,project,on_success)
      SELECT id,owner_uid,callback_session_key,'demo','verify' FROM lease;`)
    writeFileSync(f.fakeDeployMode, 'fail')
    const tick = async (hold = false) => {
      const result = await f.tick({ ...env, ...(hold ? { TEST_HOLD_DISPATCH: '1' } : {}) })
      assert.equal(result.status, 0, result.stderr + result.stdout)
    }
    const mapFailure = async () => {
      for (let i = 0; i < 100; i++) {
        if (f.sqlVal('SELECT status FROM train ORDER BY seq DESC LIMIT 1;') === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.equal(f.sqlVal('SELECT status FROM train ORDER BY seq DESC LIMIT 1;'), 'failed')
      f.sqlVal(`UPDATE train SET evidence_json=json_set(evidence_json,'$.hostImportV1','packages/demo/src/bad.ts:1')
        WHERE seq=(SELECT max(seq) FROM train);`)
    }
    await tick()
    await mapFailure()
    await push('nextTip')
    f.g(f.repoWt, 'fetch', '-q', 'origin', 'feat/v5-selfhost')
    // A newer ride must not enter the old snapshot even if the PR's intent is older.
    f.sqlVal("UPDATE lease SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-10 minutes') WHERE owner='nextTip';")
    f.setBusySessions(['introducer'])
    await tick(true)
    assert.equal(f.sqlVal("SELECT owner FROM lease WHERE status='failed';"), 'introducer')
    assert.equal(f.sqlVal("SELECT count(*) FROM lease WHERE status='registered';"), '2')
    assert.equal(f.sqlVal("SELECT target_kind||':'||status||':'||last_error FROM outbox WHERE kind='failed';"),
      'session:pending:in_flight')
    assert.equal(f.sqlVal("SELECT l.owner FROM release_notice_v1 n JOIN lease l ON l.id=n.lease_id WHERE n.phase='blocked';"),
      'passenger')
    const tid = f.sqlVal("SELECT transport_id FROM outbox WHERE kind='failed';")
    f.setBusySessions([])
    f.sqlVal("UPDATE outbox SET next_attempt_at='2000-01-01T00:00:00Z';")
    await tick(true)
    await tick(true)
    assert.deepEqual(f.sessionDeliveries.map(d => [d.sessionId, d.clientMessageId]), [['introducer', tid]])
    assert.ok(f.sessionDeliveries[0].text.includes(tip))
    assert.ok(f.sessionDeliveries[0].text.includes(bad.slice(0, 12)))
    assert.match(f.sessionDeliveries[0].text, /立即在本会话继续处理/)
    assert.equal(f.sqlVal("SELECT count(*) FROM event WHERE event='train-failed-notified';"), '1')
    // Same failing line on a second train: one repairer; no new casualty.
    await tick()
    assert.equal(f.sqlVal('SELECT count(*) FROM train;'), '2')
    await mapFailure()
    await tick()
    assert.equal(f.sqlVal("SELECT count(*) FROM event WHERE event='train-failed-notified';"), '2')
    assert.equal(f.sqlVal("SELECT count(*) FROM lease WHERE status='failed';"), '1')
    assert.deepEqual(f.sessionDeliveries.map(d => d.sessionId), ['introducer'])
  })

  test('6. No reliable mapping: use failed target, never the current tip; a failed transaction is retried', async t => {
    const f = await createScopingFixture(t)
    const old = f.mk('old')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: old, sessionId: 'original', lane: 'fast' })
    writeFileSync(f.fakeDeployMode, 'fail')
    const start = await f.tick()
    assert.equal(start.status, 0, start.stderr)
    for (let i = 0; i < 100 && f.sqlVal('SELECT status FROM train;') !== 'failed'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const next = f.mk('next')
    f.g(f.pushWt, 'push', '-q', 'origin', 'feat/v5-selfhost')
    await f.registerRide({ sha: next, sessionId: 'other', lane: 'fast' })
    f.sqlVal(`UPDATE train SET evidence_json=json_set(evidence_json,'$.hostImportV1','../../secret:1');
      CREATE TRIGGER force_error BEFORE INSERT ON event WHEN NEW.event='train-failed-notified'
        BEGIN SELECT RAISE(ABORT,'crash before receipt'); END;`)
    const hold = { TEST_HOLD_DISPATCH: '1' }
    assert.notEqual((await f.tick(hold)).status, 0)
    assert.equal(f.sqlVal("SELECT count(*) FROM lease WHERE status='failed';"), '0')
    assert.equal(f.sqlVal("SELECT count(*) FROM outbox WHERE kind='failed';"), '0')
    f.sqlVal('DROP TRIGGER force_error;')
    const result = await f.tick(hold)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(f.sessionDeliveries.map(d => d.sessionId), ['original'])
    assert.doesNotMatch(f.sessionDeliveries[0].text, /secret/)
    assert.match(f.sessionDeliveries[0].text, /排障代表/)
  })
})
