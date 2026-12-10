/**
 * Pre-CI Governor DDL / Blast-Radius Gate in scripts/v5-lease-worker.sh:
 *   - Case A: Runs AFTER debounce and BEFORE CI gate; rejection skips CI gate,
 *             immediately transitions all pending rides to `failed` with outbox delivery
 *             in the same tick, and does NOT re-invoke governor on subsequent 30s ticks.
 *   - Case B: Approval mints a real bound voucher via oc-governor.sh and proceeds to CI gate;
 *             CI pending keeps rides `registered`; subsequent ticks auto-discover the bound
 *             voucher with ZERO repeated auto-audit-approval calls until CI turns green.
 *   - Case C: Offline / missing governor binary and DRY=1 gracefully skip (backward compatible).
 *   - Case D: Empty / HEAD==tip / root-commit TRAIN_BASE_SHA safely falls back without broken
 *             `git diff ..tip` or `tip...tip` blind spots.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const LEASE_WORKER = join(REPO_ROOT, 'scripts/v5-lease-worker.sh')
const LEASE_CLI = join(REPO_ROOT, 'scripts/oc-lease.sh')
const REAL_OC_GOVERNOR = join(REPO_ROOT, 'scripts/harness-gate/oc-governor.sh')

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

function makeSandbox(t: { after: (fn: () => void) => void }, prefix = 'ocv5-preci-gov-') {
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

interface WorkerFixtureOpts {
  t: { after: (fn: () => void) => void }
  ddlSql?: string
  ddlRelPath?: string
  createLive?: boolean
  rootOnlyDdl?: boolean
}

function createWorkerFixture(opts: WorkerFixtureOpts) {
  const sb = makeSandbox(opts.t)
  const origin = join(sb.dir, 'origin.git')
  const wt = join(sb.dir, 'wt')
  const releases = join(sb.dir, 'releases')
  const bin = join(sb.dir, 'bin')
  const logs = join(sb.dir, 'logs')
  const runDir = join(sb.dir, 'run')
  const govRoot = join(sb.dir, 'harness-gate')
  const db = join(sb.dir, 'lease.db')
  const modeFile = join(sb.dir, 'mode.json')
  const startsLog = join(sb.dir, 'deploy-starts.log')
  const taskLog = join(sb.dir, 'task-comments.log')
  const orderLog = join(sb.dir, 'order.log')
  const ciCallsLog = join(sb.dir, 'ci-calls.log')
  const ciStateFile = join(sb.dir, 'ci-state.txt')
  const govTraceLog = join(sb.dir, 'gov-trace.log')
  const auditCallsLog = join(sb.dir, 'audit-calls.log')
  const fakeDeploy = join(bin, 'fake-deploy.sh')
  const fakeTask = join(bin, 'fake-oc-task')
  const mockGov = join(bin, 'mock-oc-governor')

  mkdirSync(releases, { recursive: true })
  mkdirSync(bin, { recursive: true })
  mkdirSync(logs, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(join(govRoot, 'control'), { recursive: true })

  const g = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env: sb.env, encoding: 'utf8' }).trim()

  execFileSync('git', ['init', '-q', '--bare', origin], { env: sb.env })
  execFileSync('git', ['init', '-q', '-b', 'feat/v5-selfhost', wt], { env: sb.env })
  g(wt, 'config', 'user.name', 'preci-test')
  g(wt, 'config', 'user.email', 'preci-test@example.invalid')
  g(wt, 'remote', 'add', 'origin', origin)

  const ddlRel = opts.ddlRelPath ?? 'packages/commercial/src/db/migrations/0991_drop_legacy.sql'
  const ddlSql = opts.ddlSql ?? 'DROP TABLE legacy_audit_events;\n'

  let baseSha = ''
  let tipSha = ''

  if (opts.rootOnlyDdl) {
    const abs = join(wt, ddlRel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, ddlSql)
    g(wt, 'add', '-A')
    g(wt, 'commit', '-qm', 'feat(db): root commit with destructive ddl')
    tipSha = g(wt, 'rev-parse', 'HEAD')
  } else {
    writeFileSync(join(wt, 'README.md'), 'base\n')
    g(wt, 'add', '-A')
    g(wt, 'commit', '-qm', 'chore: base commit')
    baseSha = g(wt, 'rev-parse', 'HEAD')

    const abs = join(wt, ddlRel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, ddlSql)
    g(wt, 'add', '-A')
    g(wt, 'commit', '-qm', 'feat(db): destructive migration')
    tipSha = g(wt, 'rev-parse', 'HEAD')
  }
  g(wt, 'push', '-q', 'origin', 'feat/v5-selfhost')

  if (opts.createLive !== false && baseSha) {
    const rel0 = join(releases, `rel-${baseSha}`)
    mkdirSync(rel0, { recursive: true })
    writeFileSync(join(rel0, '.complete'), JSON.stringify({ sourceCommit: baseSha }))
    symlinkSync(rel0, join(sb.dir, 'live'))
  }
  writeFileSync(join(runDir, 'survivor.state'), 'phase=committed\n')
  writeFileSync(join(runDir, 'survivor.committed'), 'committed_at=2026-12-01T00:00:00Z\n')
  writeFileSync(ciStateFile, 'pending\tworkflows-running\n')

  writeFileSync(
    fakeDeploy,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${q(startsLog)}`,
      `sqlite3 -cmd ".timeout 10000" ${q(db)} "UPDATE train SET status='committed', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$OC_V5_LEASE_TRAIN_ID';"`,
      'exit 0',
    ].join('\n'),
  )
  chmodSync(fakeDeploy, 0o755)

  writeFileSync(
    fakeTask,
    [
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "ticket" && "${2:-}" == "get" ]]; then',
      '  echo "{}"',
      '  exit 0',
      'fi',
      `printf 'CMD=%s\\n' "$*" >> ${q(taskLog)}`,
      'exit 0',
    ].join('\n'),
  )
  chmodSync(fakeTask, 0o755)

  const ciStatusCmd = `echo "ci-gate $1" >> ${q(ciCallsLog)}; echo "ci-gate" >> ${q(orderLog)}; cat ${q(ciStateFile)}`

  const workerEnv: NodeJS.ProcessEnv = {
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
    OC_V5_LEASE_TASK_CLI: fakeTask,
    OC_V5_GOVERNOR_MODE_FILE: modeFile,
    OC_GOVERNOR_ROOT: govRoot,
    OC_V5_GOVERNOR_BIN: mockGov,
    OC_V5_TRAIN_DEBOUNCE_SEC: '45',
    OC_V5_GH_REPO: 'dream-star-end/openclaude',
    OC_V5_WORKER_CI_REQUIRED: '1',
    OC_V5_WORKER_CI_STATUS_CMD: ciStatusCmd,
    OC_V5_ENABLE_LLM_AUTO_AUDIT: '1',
    OC_USER_ID: '3',
    INVOCATION_ID: '',
  }

  const sqlVal = (query: string) =>
    execFileSync('sqlite3', ['-noheader', db, query], { encoding: 'utf8' }).trim()

  const registerRide = (extraArgs: string[] = [], owner = 'agent-preci') => {
    const res = spawnSync(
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
        tipSha,
        '--owner',
        owner,
        ...extraArgs,
      ],
      { env: workerEnv, encoding: 'utf8' },
    )
    assert.equal(res.status, 0, `register failed: ${res.stdout}\n${res.stderr}`)
  }

  const tick = (nowEpoch: number, extraEnv: Record<string, string> = {}) =>
    spawnSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-euo',
        'pipefail',
        '-c',
        `source ${q(LEASE_WORKER)}; lease_deploy_process_running() { return 1; }; main`,
      ],
      {
        env: { ...workerEnv, ...extraEnv, OC_V5_NOW_EPOCH: String(nowEpoch) },
        encoding: 'utf8',
        timeout: 60_000,
      },
    )

  return {
    sb,
    wt,
    db,
    govRoot,
    baseSha,
    tipSha,
    ddlRel,
    mockGov,
    startsLog,
    taskLog,
    orderLog,
    ciCallsLog,
    ciStateFile,
    govTraceLog,
    auditCallsLog,
    workerEnv,
    sqlVal,
    registerRide,
    tick,
  }
}

function writeMockGovernor(params: {
  mockGovPath: string
  govTraceLog: string
  auditCallsLog: string
  orderLog: string
  mode: 'reject' | 'approve'
}) {
  const script = `#!/usr/bin/env bash
set -euo pipefail
sub="\${1:-}"
echo "$sub $*" >> ${q(params.govTraceLog)}
echo "gov:$sub" >> ${q(params.orderLog)}
if [[ "$sub" == "check-blast-radius" ]]; then
  exec bash ${q(REAL_OC_GOVERNOR)} "$@"
fi
if [[ "$sub" == "auto-audit-approval" ]]; then
  echo "$*" >> ${q(params.auditCallsLog)}
  shift
  aid="" sha="" branch="" files_json="[]"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) aid="$2"; shift 2 ;;
      --sha) sha="$2"; shift 2 ;;
      --branch) branch="$2"; shift 2 ;;
      --files-json) files_json="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  ${
    params.mode === 'reject'
      ? `python3 - "$aid" <<'PY'
import json, sys
print(json.dumps({
    "id": sys.argv[1] or "gov-ddl-reject",
    "status": "rejected",
    "agentAudit": {
        "model": "mock-independent-auditor",
        "verdict": "reject",
        "summary": "Destructive DROP TABLE rejected before CI",
        "reason": "Migration drops table without two-phase deprecation; won't pass safety gate"
    }
}, ensure_ascii=False))
PY
  exit 1`
      : `files=()
  while IFS= read -r f; do
    [[ -n "$f" ]] && files+=("$f")
  done < <(python3 - "$files_json" <<'PY'
import json, sys
for item in json.loads(sys.argv[1]):
    print(item)
PY
  )
  issued="$(bash ${q(REAL_OC_GOVERNOR)} issue-blast-voucher \
    --scope ddl \
    --sha "$sha" \
    --branch "$branch" \
    --files "\${files[@]}" \
    --reason "mock independent auditor approved migration")"
  vid="$(python3 - "$issued" <<'PY'
import json, sys
print(json.loads(sys.argv[1])["id"])
PY
  )"
  python3 - "$aid" "$vid" <<'PY'
import json, sys
print(json.dumps({
    "id": sys.argv[1] or "gov-ddl-approve",
    "status": "approved",
    "decision": {"issuedArtifactId": sys.argv[2], "note": "safe migration"},
    "agentAudit": {
        "model": "mock-independent-auditor",
        "verdict": "approve",
        "summary": "Verified safe migration with bound voucher"
    }
}, ensure_ascii=False))
PY
  exit 0`
  }
fi
exec bash ${q(REAL_OC_GOVERNOR)} "$@"
`
  writeFileSync(params.mockGovPath, script)
  chmodSync(params.mockGovPath, 0o755)
}

describe('v5-lease-worker.sh pre-CI governor DDL / blast-radius gate', () => {
  test('Case A: runs after debounce and before CI; rejection skips CI, fails pending rides + delivers outbox in same tick, and does not loop on next tick', (t) => {
    const f = createWorkerFixture({ t })
    writeMockGovernor({
      mockGovPath: f.mockGov,
      govTraceLog: f.govTraceLog,
      auditCallsLog: f.auditCallsLog,
      orderLog: f.orderLog,
      mode: 'reject',
    })

    // Register two pending rides (distinct owners so oc-lease does not dedupe them): one with ticket callback, one with log callback
    f.registerRide(['--ticket', 'OCV5-9999', '--callback', 'none'], 'agent-preci-1')
    f.registerRide(['--callback', 'none'], 'agent-preci-2')
    const minEpoch = Number(
      f.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )

    // Tick 1 (+10s): inside 45s full-lane debounce -> NEITHER governor NOR CI should run yet
    let r = f.tick(minEpoch + 10)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /防抖窗口中\(lane=full\)/)
    assert.equal(existsSync(f.govTraceLog), false, 'governor must NOT run before debounce expires')
    assert.equal(existsSync(f.ciCallsLog), false, 'CI gate must NOT run before debounce expires')

    // Tick 2 (+50s): debounce expired -> governor runs BEFORE CI and rejects!
    r = f.tick(minEpoch + 50)
    assert.equal(r.status, 0, `worker tick must survive _v5_tg_die rejection cleanly: ${r.stderr}`)
    assert.match(r.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计拒绝/)

    // Verify CI gate was NEVER called and no train / deploy was started
    assert.equal(
      existsSync(f.ciCallsLog),
      false,
      'CI gate MUST NOT be called when pre-CI DDL audit rejects',
    )
    assert.equal(
      existsSync(f.startsLog),
      false,
      'deploy MUST NOT start when pre-CI DDL audit rejects',
    )
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM train;'), '0')

    // Verify governor invoked check-blast-radius + auto-audit-approval with ticket context
    const auditCalls = readFileSync(f.auditCallsLog, 'utf8').trim().split('\n')
    assert.equal(auditCalls.length, 1)
    assert.match(auditCalls[0]!, /--ticket OCV5-9999/)
    assert.match(auditCalls[0]!, new RegExp(`--sha ${f.tipSha}`))

    // Verify ALL pending rides immediately transitioned to failed with expected detail
    const leaseStates = f
      .sqlVal("SELECT status||'|'||json_extract(result_json,'$.detail') FROM lease ORDER BY seq;")
      .split('\n')
    assert.equal(leaseStates.length, 2)
    for (const row of leaseStates) {
      assert.equal(row, `failed|pre-ci-blast-radius-rejected(${f.tipSha.slice(0, 12)})`)
    }

    // Verify outbox rows were enqueued AND delivered in the SAME tick (ticket + log)
    const outboxRows = f
      .sqlVal("SELECT kind||'|'||target_kind||'|'||status FROM outbox ORDER BY created_at;")
      .split('\n')
      .sort()
    assert.deepEqual(outboxRows, ['failed|log|delivered', 'failed|ticket|delivered'])
    const bodies = f.sqlVal('SELECT body FROM outbox;')
    assert.match(bodies, /前置 DDL\/爆破半径审计拒绝/)
    assert.match(bodies, /Destructive DROP TABLE rejected before CI/)
    assert.match(readFileSync(f.taskLog, 'utf8'), /ticket comment OCV5-9999/)

    // Tick 3 (+80s): pending=0 -> governor MUST NOT be called again (no 30s audit loop!)
    const govTraceCountBefore = readFileSync(f.govTraceLog, 'utf8').trim().split('\n').length
    r = f.tick(minEpoch + 80)
    assert.equal(r.status, 0, r.stderr)
    const govTraceCountAfter = readFileSync(f.govTraceLog, 'utf8').trim().split('\n').length
    assert.equal(
      govTraceCountAfter,
      govTraceCountBefore,
      'subsequent 30s tick with pending=0 must NOT re-invoke oc-governor',
    )
    assert.equal(existsSync(f.ciCallsLog), false)
  })

  test('Case B: approval mints bound voucher before CI gate; CI pending keeps ride registered; next ticks auto-discover voucher without re-running auto-audit-approval', (t) => {
    const f = createWorkerFixture({
      t,
      ddlSql: 'ALTER TABLE users DROP COLUMN legacy_flag;\n',
      ddlRelPath: 'packages/commercial/src/db/migrations/0992_drop_col.sql',
    })
    writeMockGovernor({
      mockGovPath: f.mockGov,
      govTraceLog: f.govTraceLog,
      auditCallsLog: f.auditCallsLog,
      orderLog: f.orderLog,
      mode: 'approve',
    })

    f.registerRide(['--callback', 'none'])
    const minEpoch = Number(
      f.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )

    // Tick 1 (+50s, CI pending): check-blast-radius -> auto-audit-approval (mints real bound voucher)
    // -> check-blast-radius --voucher -> CI gate (pending) -> ride stays registered, 0 trains
    let r = f.tick(minEpoch + 50)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计通过/)
    assert.match(r.stdout, /CI 仍在运行\/排队/)
    assert.equal(f.sqlVal('SELECT status FROM lease;'), 'registered')
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM train;'), '0')

    const orderTick1 = readFileSync(f.orderLog, 'utf8').trim().split('\n')
    assert.deepEqual(
      orderTick1,
      ['gov:check-blast-radius', 'gov:auto-audit-approval', 'gov:check-blast-radius', 'ci-gate'],
      'governor check + audit + voucher recheck must strictly precede CI gate',
    )
    assert.equal(readFileSync(f.auditCallsLog, 'utf8').trim().split('\n').length, 1)

    // Tick 2 (+80s, CI still pending): REAL oc-governor.sh auto-discovers bound voucher on disk -> ZERO repeat auto-audit-approval!
    r = f.tick(minEpoch + 80)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计通过/)
    assert.match(r.stdout, /CI 仍在运行\/排队/)
    assert.equal(f.sqlVal('SELECT status FROM lease;'), 'registered')
    assert.equal(
      readFileSync(f.auditCallsLog, 'utf8').trim().split('\n').length,
      1,
      'second tick MUST hit persisted bound voucher without re-running auto-audit-approval',
    )

    // Verify real oc-governor.sh audit.jsonl recorded voucherAutoDiscovered: true
    const govAudits = readFileSync(join(f.govRoot, 'control/audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.ok(
      govAudits.some(
        (e) =>
          e.action === 'check_blast_radius' &&
          e.outcome === 'ok' &&
          e.voucherAutoDiscovered === true &&
          e.sha === f.tipSha,
      ),
      'expected real oc-governor.sh audit entry with voucherAutoDiscovered=true',
    )

    // Tick 3 (+110s, CI turns green): still hits voucher (0 repeat audit), dispatches train!
    writeFileSync(f.ciStateFile, 'success\tall-required-green\n')
    r = f.tick(minEpoch + 110)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(
      readFileSync(f.auditCallsLog, 'utf8').trim().split('\n').length,
      1,
      'dispatch tick must still reuse bound voucher with zero repeat auto-audit-approval',
    )
    assert.equal(
      f.sqlVal('SELECT COUNT(*) FROM train;'),
      '1',
      'green CI must dispatch train after pre-CI governor pass',
    )
    for (let i = 0; i < 100; i++) {
      if (existsSync(f.startsLog)) break
      spawnSync('sleep', ['0.05'])
    }
    assert.equal(existsSync(f.startsLog), true, 'fake deploy should have been spawned')
  })

  test('Case C: missing/non-executable governor binary and DRY=1 gracefully skip for offline sandbox compatibility', (t) => {
    const f = createWorkerFixture({ t })
    f.registerRide(['--callback', 'none'])
    const minEpoch = Number(
      f.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )

    // 1. Missing governor binary (no OC_V5_WORKER_PRE_CI_GOVERNOR=1) -> skips cleanly, proceeds to CI gate
    let r = f.tick(minEpoch + 50, {
      OC_V5_GOVERNOR_BIN: join(f.sb.dir, 'nonexistent-oc-governor'),
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\[pre-ci-governor\].*跳过前置 DDL\/爆破半径审计/)
    assert.match(r.stdout, /CI 仍在运行\/排队/)
    assert.equal(f.sqlVal('SELECT status FROM lease;'), 'registered')
    assert.equal(readFileSync(f.ciCallsLog, 'utf8').trim().split('\n').length, 1)

    // 2. DRY=1 with executable rejecting governor (no OC_V5_WORKER_PRE_CI_GOVERNOR=1) -> skips governor cleanly
    writeMockGovernor({
      mockGovPath: f.mockGov,
      govTraceLog: f.govTraceLog,
      auditCallsLog: f.auditCallsLog,
      orderLog: f.orderLog,
      mode: 'reject',
    })
    writeFileSync(f.ciStateFile, 'success\tdry-run-green\n')
    r = f.tick(minEpoch + 60, { OC_V5_LEASE_DRY: '1' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /\[pre-ci-governor\].*DRY=1.*跳过前置 DDL\/爆破半径审计/)
    assert.match(r.stdout, /\[dry\] 不 spawn/)
    assert.equal(existsSync(f.govTraceLog), false, 'DRY=1 must not invoke oc-governor')
    assert.equal(f.sqlVal('SELECT status FROM lease;'), 'registered')
  })

  test('Case D: missing live (HEAD==tip) and single-commit root repo safely resolve diff base without blind spots or git diff ..tip errors', (t) => {
    // D1: No live symlink -> worker_resolve_train_lane sets TRAIN_BASE_SHA=HEAD (which equals tip!).
    // Gate must fall back to tip^ so it STILL catches the destructive DDL in tip!
    const f1 = createWorkerFixture({ t, createLive: false })
    writeMockGovernor({
      mockGovPath: f1.mockGov,
      govTraceLog: f1.govTraceLog,
      auditCallsLog: f1.auditCallsLog,
      orderLog: f1.orderLog,
      mode: 'reject',
    })
    f1.registerRide(['--callback', 'none'])
    const minEpoch1 = Number(
      f1.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )
    const r1 = f1.tick(minEpoch1 + 50)
    assert.equal(r1.status, 0, r1.stderr)
    assert.match(r1.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计拒绝/)
    assert.equal(f1.sqlVal('SELECT status FROM lease;'), 'failed')
    assert.equal(existsSync(f1.ciCallsLog), false)

    // D2: Single-commit root repo (no live, no tip^) -> empty base_sha must NOT trigger `git diff ..tip`;
    // v5_selfhost_check_blast_radius uses `git diff-tree --root` and still catches the destructive DDL!
    const f2 = createWorkerFixture({ t, createLive: false, rootOnlyDdl: true })
    writeMockGovernor({
      mockGovPath: f2.mockGov,
      govTraceLog: f2.govTraceLog,
      auditCallsLog: f2.auditCallsLog,
      orderLog: f2.orderLog,
      mode: 'reject',
    })
    f2.registerRide(['--callback', 'none'])
    const minEpoch2 = Number(
      f2.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )
    const r2 = f2.tick(minEpoch2 + 50)
    assert.equal(r2.status, 0, r2.stderr)
    assert.match(r2.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计拒绝/)
    assert.equal(f2.sqlVal('SELECT status FROM lease;'), 'failed')
    const outboxBody2 = f2.sqlVal('SELECT body FROM outbox;')
    assert.doesNotMatch(outboxBody2, /git diff .*失败/)
    assert.match(outboxBody2, /Destructive DROP TABLE rejected before CI/)
    assert.equal(existsSync(f2.ciCallsLog), false)
  })

  test('Case E (OCV5-1194): default mechanical mode invokes ZERO auto-audit-approval calls — passes non-destructive SQL (FUNCTION/GRANT/REVOKE/DO) and deterministically blocks DROP TABLE', (t) => {
    // E1: Routine business migration with CREATE OR REPLACE FUNCTION + GRANT/REVOKE + idempotent DO $$ passes with ZERO LLM calls
    const fSafe = createWorkerFixture({
      t,
      ddlRelPath: 'packages/commercial/src/db/migrations/0994_site_pay_roles.sql',
      ddlSql: [
        'CREATE TABLE IF NOT EXISTS site_pay_demo (id text PRIMARY KEY, amount bigint NOT NULL DEFAULT 0);',
        'CREATE OR REPLACE FUNCTION fn_site_pay_demo() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM 1; END $$;',
        'REVOKE ALL ON TABLE site_pay_demo FROM PUBLIC;',
        'GRANT SELECT, INSERT ON TABLE site_pay_demo TO current_user;',
        'DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = \'site_pay_demo\') THEN NULL; END IF; END $$;',
        '',
      ].join('\n'),
    })
    writeMockGovernor({
      mockGovPath: fSafe.mockGov,
      govTraceLog: fSafe.govTraceLog,
      auditCallsLog: fSafe.auditCallsLog,
      orderLog: fSafe.orderLog,
      mode: 'reject',
    })
    fSafe.registerRide(['--callback', 'none'])
    const epSafe = Number(
      fSafe.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )
    const rSafe = fSafe.tick(epSafe + 50, { OC_V5_ENABLE_LLM_AUTO_AUDIT: '0' })
    assert.equal(rSafe.status, 0, rSafe.stderr)
    assert.match(rSafe.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计通过/)
    assert.equal(
      existsSync(fSafe.auditCallsLog),
      false,
      'non-destructive SQL MUST pass mechanically with ZERO auto-audit-approval calls',
    )

    // E2: Destructive DROP TABLE blocks deterministically with ZERO auto-audit-approval LLM calls
    const fDrop = createWorkerFixture({
      t,
      ddlRelPath: 'packages/commercial/src/db/migrations/0995_drop_table.sql',
      ddlSql: 'DROP TABLE legacy_users;\n',
    })
    writeMockGovernor({
      mockGovPath: fDrop.mockGov,
      govTraceLog: fDrop.govTraceLog,
      auditCallsLog: fDrop.auditCallsLog,
      orderLog: fDrop.orderLog,
      mode: 'approve',
    })
    fDrop.registerRide(['--callback', 'none'])
    const epDrop = Number(
      fDrop.sqlVal("SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) FROM lease;"),
    )
    const rDrop = fDrop.tick(epDrop + 50, { OC_V5_ENABLE_LLM_AUTO_AUDIT: '0' })
    assert.equal(rDrop.status, 0, rDrop.stderr)
    assert.match(rDrop.stdout, /\[pre-ci-governor\].*前置 DDL\/爆破半径审计拒绝/)
    assert.equal(fDrop.sqlVal('SELECT status FROM lease;'), 'failed')
    assert.equal(
      existsSync(fDrop.auditCallsLog),
      false,
      'destructive DDL MUST block mechanically with ZERO auto-audit-approval LLM calls by default',
    )
  })
})
