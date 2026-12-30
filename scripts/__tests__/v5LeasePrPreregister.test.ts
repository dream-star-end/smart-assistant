/**
 * OCV5-1191: Comprehensive regression & E2E tests for `oc-lease register --pr <number>`
 * using isolated `pr_lease` table + atomic promotion into `lease`:
 *   1. OPEN PR pre-registration (ignoring GitHub test-merge SHA), invisible to legacy `lease` queries
 *      (upgrade/rollback safety), waits without dispatching, then promotes with same ID -> dispatches -> satisfies
 *   2. Parameter validation, idempotency (waiting & promoted), #prefix/--pr= forms, OPEN PR policy/inflight guards
 *   3. Registration rejection for CLOSED PR, base-branch mismatch, and missing PR
 *   4. Already-MERGED PR immediate resolution (pending deploy & already-live fast path)
 *   5. Non-interference: OPEN PR (lane=full) never blocks/escalates ready fast-lane SHA train and is isolated from CI failures
 *   6. Policy/inflight conflict deferral: PR merge never poisons explicit release-policy/allow-inflight queue;
 *      settles satisfied directly once that train commits
 *   7. Full-lane preservation on dedup & supersede (even when new PR requests fast), plus non-equivalent subscriber preservation
 *   8. Deterministic failure retry guard vs debounce clock separation (created_at = user intent, resolvedAt = readiness)
 *   9. Per-tick PR poll budget, cross-tick rotation, empty-stderr negative cache, and ready-SHA/outbox non-starvation
 *  10. Concurrent cancel vs CLOSED CAS guard (0 stray failed outbox), malformed/empty/contradictory API responses retry safely
 *  11. Concurrent legacy DB init (no duplicate column race), status table/JSON (+ error propagation), and cancel
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { execAsync, leaseWorkerState } from './fixtures/leaseWorker.ts'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const LEASE_WORKER = join(REPO_ROOT, 'scripts/v5-lease-worker.sh')
const LEASE_CLI = join(REPO_ROOT, 'scripts/oc-lease.sh')

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

async function createPrFixture(t: { after: (fn: () => void) => void }, projectId?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ocv5-1191-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const binDir = join(dir, 'bin')
  const originBare = join(dir, 'origin.git')
  const pushWt = join(dir, 'push-wt')
  const repoWt = join(dir, 'repo-wt')
  const runDir = join(dir, 'run')
  const logDir = join(dir, 'logs')
  const relDir = join(dir, 'releases')
  const prStateDir = join(dir, 'prs')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(relDir, { recursive: true })
  mkdirSync(prStateDir, { recursive: true })

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C.UTF-8',
    OC_V5_CI_REQUIRED_WORKFLOWS: '.github/workflows/v5-ci.yml',
  }

  const g = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env: baseEnv, encoding: 'utf8' }).trim()

  execFileSync('git', ['init', '-q', '--bare', originBare], { env: baseEnv })
  execFileSync('git', ['init', '-q', '-b', 'feat/v5-aurora-rewrite', pushWt], { env: baseEnv })
  g(pushWt, 'config', 'user.name', 'pr-lease-test')
  g(pushWt, 'config', 'user.email', 'pr-lease-test@example.invalid')
  g(pushWt, 'remote', 'add', 'origin', originBare)

  const mk = (name: string, filePath?: string) => {
    const targetFile = filePath ?? `${name}.txt`
    const full = join(pushWt, targetFile)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, `${name}\n`)
    g(pushWt, 'add', '.')
    g(pushWt, 'commit', '-qm', name)
    return g(pushWt, 'rev-parse', 'HEAD')
  }

  const c0 = mk('c0')
  g(pushWt, 'push', '-q', 'origin', 'feat/v5-aurora-rewrite')
  execFileSync('git', ['clone', '-q', '-b', 'feat/v5-aurora-rewrite', originBare, repoWt], {
    env: baseEnv,
  })
  g(repoWt, 'config', 'user.name', 'pr-lease-test')
  g(repoWt, 'config', 'user.email', 'pr-lease-test@example.invalid')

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

  // PR status stub script (supports raw body, sleep hook, silent fail, custom hook)
  const prCallLog = join(dir, 'pr-calls.log')
  const prStubScript = join(binDir, 'fake-pr-status.sh')
  writeFileSync(
    prStubScript,
    `#!/usr/bin/env bash
set -euo pipefail
num="$1"
echo "$num" >> ${q(prCallLog)}
if [[ -f ${q(prStateDir)}/"$num.hook" ]]; then
  bash ${q(prStateDir)}/"$num.hook" "$num"
fi
if [[ -f ${q(prStateDir)}/"$num.silent-fail" ]]; then
  exit 1
fi
if [[ -f ${q(prStateDir)}/"$num.fail" ]]; then
  cat ${q(prStateDir)}/"$num.fail" >&2
  exit 1
fi
if [[ -f ${q(prStateDir)}/"$num.raw" ]]; then
  cat ${q(prStateDir)}/"$num.raw"
  exit 0
fi
f=${q(prStateDir)}/"$num.json"
if [[ ! -f "$f" ]]; then
  echo "HTTP 404: Not Found (pr $num)" >&2
  exit 1
fi
cat "$f"
`,
  )
  chmodSync(prStubScript, 0o755)

  const clearPrFlags = (num: number) => {
    for (const ext of ['fail', 'silent-fail', 'raw', 'hook']) {
      rmSync(join(prStateDir, `${num}.${ext}`), { force: true })
    }
  }

  const setPr = (num: number, payload: Record<string, unknown> | null) => {
    clearPrFlags(num)
    const f = join(prStateDir, `${num}.json`)
    if (payload === null) {
      rmSync(f, { force: true })
      return
    }
    writeFileSync(f, JSON.stringify(payload))
  }

  const setPrRaw = (num: number, raw: string) => {
    clearPrFlags(num)
    writeFileSync(join(prStateDir, `${num}.raw`), raw)
  }

  const failPr = (num: number, message: string) => {
    clearPrFlags(num)
    if (message === '') {
      writeFileSync(join(prStateDir, `${num}.silent-fail`), '1')
    } else {
      writeFileSync(join(prStateDir, `${num}.fail`), `${message}\n`)
    }
  }

  const setPrHook = (num: number, bashBody: string) => {
    writeFileSync(join(prStateDir, `${num}.hook`), bashBody)
  }

  const prCalls = () => {
    try {
      return readFileSync(prCallLog, 'utf8')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  const clearPrCalls = () => rmSync(prCallLog, { force: true })

  // PR merge stub script (OCV5-1203: simulates /usr/local/bin/gh pr merge --match-head-commit)
  const mergeCallLog = join(dir, 'pr-merge-calls.log')
  const mergeStubScript = join(binDir, 'fake-pr-merge.sh')
  writeFileSync(
    mergeStubScript,
    `#!/usr/bin/env bash
set -euo pipefail
num="$1" locked_sha="$2" method="$3" del_branch="$4"
echo "$num $locked_sha $method $del_branch" >> ${q(mergeCallLog)}
if [[ -f ${q(prStateDir)}/"$num.merge-hook" ]]; then
  bash ${q(prStateDir)}/"$num.merge-hook" "$num" "$locked_sha" "$method" "$del_branch"
  exit $?
fi
if [[ -f ${q(prStateDir)}/"$num.merge-fail" ]]; then
  rc_file=${q(prStateDir)}/"$num.merge-fail-rc"
  rc=1
  [[ -f "$rc_file" ]] && rc="$(cat "$rc_file")"
  cat ${q(prStateDir)}/"$num.merge-fail" >&2
  exit "$rc"
fi
echo "merged #$num @ $locked_sha"
`,
  )
  chmodSync(mergeStubScript, 0o755)

  const setPrMergeHook = (num: number, bashBody: string) => {
    rmSync(join(prStateDir, `${num}.merge-fail`), { force: true })
    rmSync(join(prStateDir, `${num}.merge-fail-rc`), { force: true })
    writeFileSync(join(prStateDir, `${num}.merge-hook`), bashBody)
  }

  const failPrMerge = (num: number, message: string, rc = 1) => {
    rmSync(join(prStateDir, `${num}.merge-hook`), { force: true })
    writeFileSync(join(prStateDir, `${num}.merge-fail`), `${message}\n`)
    writeFileSync(join(prStateDir, `${num}.merge-fail-rc`), `${rc}\n`)
  }

  const clearPrMerge = (num: number) => {
    for (const ext of ['merge-hook', 'merge-fail', 'merge-fail-rc']) {
      rmSync(join(prStateDir, `${num}.${ext}`), { force: true })
    }
  }

  const mergeCalls = () => {
    try {
      return readFileSync(mergeCallLog, 'utf8')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  const clearMergeCalls = () => rmSync(mergeCallLog, { force: true })

  // CI status stub
  const ciStatusFile = join(dir, 'ci-status.txt')
  writeFileSync(ciStatusFile, 'success\tok\n')
  const setCiStatus = (line: string) => writeFileSync(ciStatusFile, `${line}\n`)

  // Required checks status stub (for unstable auto-merge verification)
  const reqChecksFile = join(dir, 'req-checks-status.txt')
  const reqChecksCallLog = join(dir, 'req-checks-calls.log')
  const reqChecksStubScript = join(binDir, 'fake-req-checks.sh')
  writeFileSync(reqChecksFile, 'unconfigured\tdefault-stub\n')
  writeFileSync(
    reqChecksStubScript,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$1 $2" >> ${q(reqChecksCallLog)}
cat ${q(reqChecksFile)}
`,
  )
  chmodSync(reqChecksStubScript, 0o755)
  const setRequiredChecksStatus = (line: string) => writeFileSync(reqChecksFile, `${line}\n`)
  const requiredChecksCalls = () => {
    try {
      return readFileSync(reqChecksCallLog, 'utf8')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }
  const clearRequiredChecksCalls = () => rmSync(reqChecksCallLog, { force: true })

  // Fake oc-task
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

  // Fake deploy (supports commit / fail mode)
  const startsLog = join(dir, 'deploy-starts.log')
  const deployModeFile = join(dir, 'deploy.mode')
  writeFileSync(deployModeFile, 'commit')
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
mode="$(cat ${q(deployModeFile)})"
sleep 0.15
if [[ "$mode" == "fail" ]]; then
  sqlite3 -cmd '.timeout 5000' ${q(db)} "UPDATE train SET status='failed', reason='fake gate failed', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$train';
    INSERT INTO event(subject_id,event,actor,detail,created_at) VALUES('$train','train-failed','deploy:$$','fake gate failed',strftime('%Y-%m-%dT%H:%M:%SZ','now'));"
  exit 1
fi
rel=${q(relDir)}/rel-\${target:0:9}
mkdir -p "$rel"
printf '{"sourceCommit":"%s"}\n' "$target" > "$rel/.complete"
ln -sfn "$rel" ${q(liveLink)}
printf '{"phase":"committed"}\n' > ${q(survivorState)}
touch ${q(survivorCommitted)}
sqlite3 -cmd '.timeout 5000' ${q(db)} "UPDATE train SET status='committed', rel_path='$rel', finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='$train';"
`,
  )
  chmodSync(fakeDeploy, 0o755)

  // Fake session callback server
  const secret = 'c'.repeat(64)
  const secretFile = join(dir, 'callback.env')
  writeFileSync(secretFile, `OC_LEASE_CALLBACK_SECRET=${secret}\n`)

  const sessionDeliveries: Array<{ sessionId: string; text: string; clientMessageId: string }> = []
  const callbackReplies: Array<{ kind: string; reason?: string }> = []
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
        res.end(JSON.stringify({ kind: 'validated', ...(projectId ? { deliveryVersion: 1, projectId } : {}) }))
        return
      }
      sessionDeliveries.push({
        sessionId: body.sessionId ?? '',
        text: body.text ?? '',
        clientMessageId: body.clientMessageId ?? '',
      })
      res.end(JSON.stringify(callbackReplies.shift() ?? { kind: 'injected' }))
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
    ...leaseWorkerState(runDir),
    OC_V5_LEASE_LIVE_LINK: liveLink,
    OC_V5_LEASE_SURVIVOR_STATE: survivorState,
    OC_V5_LEASE_SURVIVOR_COMMITTED: survivorCommitted,
    OC_V5_LEASE_REPO_ROOT: repoWt,
    OC_V5_LEASE_BRANCH: 'feat/v5-aurora-rewrite',
    OC_V5_LEASE_LOG_DIR: logDir,
    OC_V5_LEASE_DEPLOY_BIN: fakeDeploy,
    OC_V5_LEASE_TASK_CLI: fakeTask,
    OC_V5_LEASE_CALLBACK_SECRET_FILE: secretFile,
    OC_V5_LEASE_CALLBACK_URL: `http://127.0.0.1:${addr.port}/internal/v3/lease-callback`,
    OC_V5_LEASE_PR_STATUS_CMD: `${q(prStubScript)} "$1"`,
    OC_V5_LEASE_PR_MERGE_CMD: `${q(mergeStubScript)} "$1" "$2" "$3" "$4"`,
    OC_V5_LEASE_PR_REQUIRED_CHECKS_CMD: `${q(reqChecksStubScript)} "$1" "$2"`,
    OC_V5_WORKER_CI_STATUS_CMD: `cat ${q(ciStatusFile)}`,
    OC_V5_GH_REPO: 'dream-star-end/smart-assistant',
  }

  // P2 #12: Use busy timeout + bounded retry on SQLITE_BUSY for all fixture queries
  const sqlVal = (qStr: string) => {
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return execFileSync('sqlite3', ['-cmd', '.timeout 5000', '-noheader', db, qStr], {
          encoding: 'utf8',
        }).trim()
      } catch (err) {
        lastErr = err
        if (!String(err).includes('database is locked')) throw err
      }
    }
    throw lastErr
  }

  const runCli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
    execAsync('bash', [LEASE_CLI, ...args], { ...workerEnv, ...extraEnv })

  const runWorker = (extraEnv: NodeJS.ProcessEnv = {}) =>
    execAsync('bash', [LEASE_WORKER], { ...workerEnv, ...extraEnv })

  const waitTrainDone = async () => {
    for (let i = 0; i < 60; i++) {
      const open = sqlVal(
        "SELECT id FROM train WHERE status NOT IN ('committed','failed','recovery_required');",
      )
      if (!open) return
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error('train did not reach terminal state in time')
  }

  const deployStarts = () => {
    try {
      return readFileSync(startsLog, 'utf8')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  const pushCommit = (name: string, filePath?: string) => {
    const sha = mk(name, filePath)
    g(pushWt, 'push', '-q', 'origin', 'feat/v5-aurora-rewrite')
    return sha
  }

  // Share Git objects with the lease CLI without moving either trunk checkout.
  const localHead = (file = 'ordinary.txt') => {
    const topic = join(dir, 'pr-topic')
    if (!existsSync(topic)) g(repoWt, 'worktree', 'add', '-q', '-b', 'pr-topic', topic, c0)
    const path = join(topic, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'change\n')
    g(topic, 'add', file)
    g(topic, 'commit', '-qm', `test: ${file}`)
    return g(topic, 'rev-parse', 'HEAD')
  }

  return {
    dir,
    localHead,
    db,
    c0,
    pushWt,
    repoWt,
    workerEnv,
    setLive,
    setDeployMode: (mode: 'commit' | 'fail') => writeFileSync(deployModeFile, mode),
    setPr,
    setPrRaw,
    failPr,
    setPrHook,
    setPrMergeHook,
    failPrMerge,
    clearPrMerge,
    prCalls,
    clearPrCalls,
    mergeCalls,
    clearMergeCalls,
    setCiStatus,
    setRequiredChecksStatus,
    requiredChecksCalls,
    clearRequiredChecksCalls,
    runCli,
    runWorker,
    waitTrainDone,
    deployStarts,
    pushCommit,
    sqlVal,
    sessionDeliveries,
    callbackReplies,
  }
}

describe('OCV5-1191: oc-lease --pr pre-registration & worker auto-resolution', () => {
  test('1. OPEN PR lives in pr_lease (invisible to legacy lease table), ignores test-merge SHA, promotes with same ID on merge', async (t) => {
    const f = await createPrFixture(t)
    const fakeTestMergeSha = 'a'.repeat(40)
    const headSha = 'b'.repeat(40)

    f.setPr(1529, {
      number: 1529,
      state: 'open',
      merged: false,
      merged_at: null,
      merge_commit_sha: fakeTestMergeSha,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/ocv5-1187', sha: headSha },
      auto_merge: { merge_method: 'squash' },
      draft: false,
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1529',
    })

    const reg = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '#1529', '--ticket', 'OCV5-1187'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_pr1' },
    )
    assert.equal(reg.status, 0, reg.stderr)
    assert.match(reg.stdout, /已预登记.*pr=#1529/)

    // P1 #1: legacy `lease` table MUST have 0 rows while PR is OPEN (old worker / rollback cannot misfire!)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease WHERE status=\'waiting\' AND want_pr=1529;'), '1')
    const prLeaseId = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1529;')

    // Tick while PR is still OPEN: zero dispatches, zero callbacks
    const tick1 = await f.runWorker()
    assert.equal(tick1.status, 0, tick1.stderr)
    assert.equal(f.deployStarts().length, 0)
    assert.equal(f.sessionDeliveries.length, 0)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')

    // PR #1529 merges
    const mergedSha = f.pushCommit('pr-1529-squash', 'docs/pr1529.md')
    f.setPr(1529, {
      number: 1529,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:20:00Z',
      merge_commit_sha: mergedSha,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/ocv5-1187', sha: headSha },
      auto_merge: { merge_method: 'squash' },
      draft: false,
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1529',
    })

    const tick2 = await f.runWorker()
    assert.equal(tick2.status, 0, tick2.stderr)
    // Promoted into `lease` with the exact same ID
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${prLeaseId}';`), 'promoted')
    assert.equal(f.sqlVal(`SELECT want_sha FROM lease WHERE id='${prLeaseId}';`), mergedSha)
    assert.equal(
      f.sqlVal(`SELECT json_extract(result_json,'$.prResolution.mergeCommitSha') FROM lease WHERE id='${prLeaseId}';`),
      mergedSha,
    )
    assert.equal(f.deployStarts().length, 1)

    await f.waitTrainDone()
    const tick3 = await f.runWorker()
    assert.equal(tick3.status, 0, tick3.stderr)
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${prLeaseId}';`), 'satisfied')
    assert.equal(f.sessionDeliveries.length, 1)
    assert.equal(f.sessionDeliveries[0]?.sessionId, 'sess_pr1')
    assert.match(f.sessionDeliveries[0]?.text ?? '', /已满足/)
  })

  test('2. Parameter validation, idempotency, and OPEN PR policy/inflight guards', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(1530, {
      number: 1530,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/test', sha: 'd'.repeat(40) },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1530',
    })

    assert.equal((await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--callback', 'none'])).status, 2)
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', f.c0, '--pr', '1530', '--callback', 'none'])).status,
      2,
    )
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', 'abc', '--callback', 'none'])).status,
      2,
    )

    const withPolicy = await f.runCli([
      'register', '--resource', 'deploy:selfhost', '--mode', 'ride',
      '--pr=1530', '--release-policy', 'user-impact-only', '--callback', 'none',
    ])
    assert.equal(withPolicy.status, 2)
    assert.match(withPolicy.stderr, /尚未合入/)

    const withInflight = await f.runCli([
      'register', '--resource', 'deploy:selfhost', '--mode', 'ride',
      '--pr', '1530', '--allow-inflight', '--callback', 'none',
    ])
    assert.equal(withInflight.status, 2)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease;'), '0')

    const r1 = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1530', '--ticket', 'OCV5-1191'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_idem' },
    )
    assert.equal(r1.status, 0, r1.stderr)
    const id1 = f.sqlVal('SELECT id FROM pr_lease;')

    const r2 = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr=1530', '--ticket', 'OCV5-1191'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_idem' },
    )
    assert.equal(r2.status, 0, r2.stderr)
    assert.match(r2.stdout, /已存在 PR #1530 预登记/)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease;'), '1')
    assert.equal(f.sqlVal('SELECT id FROM pr_lease;'), id1)
  })

  test('3. Registration rejects CLOSED PR, base-branch mismatch, and missing PR', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(1531, {
      number: 1531,
      state: 'closed',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/closed', sha: 'e'.repeat(40) },
    })
    f.setPr(1532, {
      number: 1532,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'main' },
      head: { ref: 'fix/wrong-base', sha: 'f'.repeat(40) },
    })

    const rClosed = await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1531', '--callback', 'none'])
    assert.equal(rClosed.status, 3)
    assert.match(rClosed.stderr, /已关闭且未合入/)

    const rWrongBase = await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1532', '--callback', 'none'])
    assert.equal(rWrongBase.status, 3)
    assert.match(rWrongBase.stderr, /目标分支为 main/)

    const rMissing = await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '9999', '--callback', 'none'])
    assert.equal(rMissing.status, 3)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease;'), '0')
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')
  })

  test('4. Already-MERGED PR resolves immediately (pending deploy & already-live fast path)', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(1520, {
      number: 1520,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T01:00:00Z',
      merge_commit_sha: f.c0,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/old', sha: f.c0 },
    })
    const liveReg = await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1520', '--callback', 'none'])
    assert.equal(liveReg.status, 0, liveReg.stderr)
    assert.match(liveReg.stdout, /已上线.*PR #1520/)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')

    const c1 = f.pushCommit('c1-merged', 'docs/c1.md')
    f.setPr(1528, {
      number: 1528,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:08:22Z',
      merge_commit_sha: c1,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/c1', sha: '1'.repeat(40) },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1528',
    })
    const reg = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1528', '--ticket', 'OCV5-1191'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_merged' },
    )
    assert.equal(reg.status, 0, reg.stderr)
    assert.equal(f.sqlVal('SELECT want_sha FROM lease;'), c1)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease;'), '0')

    const callsBefore = f.prCalls().length
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.prCalls().length, callsBefore)
    assert.equal(f.deployStarts().length, 1)
    await f.waitTrainDone()
  })

  test('5. OPEN PR (lane=full) never blocks/escalates ready fast-lane SHA train and is isolated from CI failures', async (t) => {
    const f = await createPrFixture(t)
    const c1 = f.pushCommit('c1-docs-fast', 'docs/fast-change.md')

    f.setPr(201, {
      number: 201,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/big-pr', sha: '2'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '201', '--lane', 'full', '--ticket', 'OCV5-201'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_open_pr' },
      )).status,
      0,
    )
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c1, '--lane', 'auto', '--ticket', 'OCV5-202'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_ready_sha' },
      )).status,
      0,
    )

    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.deployStarts().length, 1)
    assert.equal(f.sqlVal('SELECT lane FROM train ORDER BY seq DESC LIMIT 1;'), 'fast')
    await f.waitTrainDone()

    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=201;'), 'waiting')
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE want_sha='${c1}';`), 'satisfied')
    assert.deepEqual(f.sessionDeliveries.map((d) => d.sessionId), ['sess_ready_sha'])

    // Full-lane CI failure on c2 must never wake OPEN PR #201
    const c2 = f.pushCommit('c2-full-fail', 'migrations/9999_dummy.sql')
    f.setCiStatus('failed\tv5-ci=failure')
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c2, '--lane', 'full', '--ticket', 'OCV5-203'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_c2_fail' },
      )).status,
      0,
    )
    assert.equal((await f.runWorker({ OC_V5_WORKER_CI_REQUIRED: '1' })).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=201;'), 'waiting')
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_open_pr').length, 0)
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_c2_fail').length, 1)
  })

  test('6. P1 #2: Policy / --allow-inflight conflict defers PR promotion without blocking queue, then satisfies after train commits', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(601, {
      number: 601,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/601', sha: '6'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '601', '--owner', 'alice', '--ticket', 'OCV5-601'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_alice' },
      )).status,
      0,
    )

    // PR #601 merges; before worker resolves it, Bob registers the same SHA with --allow-inflight
    const mSha = f.pushCommit('c-601-merged', 'docs/601.md')
    f.setPr(601, {
      number: 601,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:20:00Z',
      merge_commit_sha: mSha,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/601', sha: '6'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', mSha, '--allow-inflight', '--owner', 'bob', '--ticket', 'OCV5-602'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_bob' },
      )).status,
      0,
    )

    // Worker tick: Alice's PR defers in pr_lease (never poisons lease table); Bob's --allow-inflight train dispatches!
    const tick1 = await f.runWorker()
    assert.equal(tick1.status, 0, tick1.stderr)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=601;'), 'waiting')
    assert.equal(f.sqlVal('SELECT last_error FROM pr_lease WHERE want_pr=601;'), 'deferred:policy-or-inflight-conflict')
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease WHERE status=\'registered\';'), '1')
    assert.equal(f.deployStarts().length, 1)
    assert.match(f.deployStarts()[0] ?? '', /--allow-inflight/)

    await f.waitTrainDone()
    // Reset next_poll_at to simulate 30s elapsed; next tick settles BOTH Bob (lease) and Alice (pr_lease -> satisfied directly!)
    f.sqlVal("UPDATE pr_lease SET next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE want_pr=601;")
    const tick2 = await f.runWorker()
    assert.equal(tick2.status, 0, tick2.stderr)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=601;'), 'satisfied')
    assert.equal(f.sqlVal('SELECT status FROM lease WHERE owner=\'bob\';'), 'satisfied')
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_alice').length, 1)
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_bob').length, 1)
  })

  test('7. P1 #3 & P2 #6: Full-lane preservation on dedup & supersede (even new PR=fast), non-equivalent subscribers preserved', async (t) => {
    const f = await createPrFixture(t)

    // Case A: Equivalent dedup — PR has lane=full, manual --sha has lane=auto (docs-only diff) -> must upgrade to full!
    f.setPr(701, {
      number: 701,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/701', sha: '7'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '701', '--lane', 'full', '--owner', 'dup_owner', '--ticket', 'OCV5-701'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_dup' },
      )).status,
      0,
    )
    const c1 = f.pushCommit('c1-docs-701', 'docs/701.md')
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c1, '--lane', 'auto', '--owner', 'dup_owner', '--ticket', 'OCV5-701'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_dup' },
      )).status,
      0,
    )
    f.setPr(701, {
      number: 701,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:21:00Z',
      merge_commit_sha: c1,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/701', sha: '7'.repeat(40) },
    })
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=701;'), 'cancelled')
    assert.equal(f.sqlVal(`SELECT lane FROM lease WHERE want_sha='${c1}';`), 'full')
    assert.equal(f.sqlVal('SELECT lane FROM train ORDER BY seq DESC LIMIT 1;'), 'full')
    await f.waitTrainDone()
    assert.equal((await f.runWorker()).status, 0)

    // Case B: Ancestor supersede — old ride has lane=full, new PR explicitly requests lane=fast -> MUST preserve full!
    const c2 = f.pushCommit('c2-old-full', 'docs/c2.md')
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c2, '--lane', 'full', '--owner', 'sup_old'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_sup2' },
      )).status,
      0,
    )
    f.setPr(702, {
      number: 702,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/702', sha: '8'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '702', '--lane', 'fast', '--owner', 'sup_pr'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_sup2' },
      )).status,
      0,
    )
    const c3 = f.pushCommit('c3-new-fast-pr', 'docs/c3.md')
    f.setPr(702, {
      number: 702,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:22:00Z',
      merge_commit_sha: c3,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/702', sha: '8'.repeat(40) },
    })
    assert.equal((await f.runWorker({ OC_V5_TRAIN_DEBOUNCE_SEC: '45' })).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE want_sha='${c2}';`), 'cancelled')
    assert.equal(f.sqlVal(`SELECT lane FROM lease WHERE want_sha='${c3}';`), 'full')

    // Case C: Non-equivalent subscriber (same owner label, different callback session) MUST NOT be silently dropped!
    f.setPr(703, {
      number: 703,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/703', sha: '9'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '703', '--owner', 'shared_lbl'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_sub_A' },
      )).status,
      0,
    )
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c3, '--owner', 'shared_lbl'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_sub_B' },
      )).status,
      0,
    )
    f.setPr(703, {
      number: 703,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:22:30Z',
      merge_commit_sha: c3,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/703', sha: '9'.repeat(40) },
    })
    assert.equal((await f.runWorker({ OC_V5_TRAIN_DEBOUNCE_SEC: '45' })).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=703;'), 'promoted')
    assert.equal(
      f.sqlVal(`SELECT COUNT(*) FROM lease WHERE owner='shared_lbl' AND want_sha='${c3}' AND status='registered';`),
      '2',
    )
  })

  test('8. P1 #4: Delayed PR promotion NEVER acts as post-failure manual retry, while debounce still uses resolvedAt', async (t) => {
    const f = await createPrFixture(t)
    f.setDeployMode('fail')

    // PR #801 pre-registered BEFORE deterministic failure of c1
    f.setPr(801, {
      number: 801,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/801', sha: 'a'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '801', '--owner', 'pr_early', '--callback', 'none'],
      )).status,
      0,
    )
    const prId = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=801;')
    // Backdate PR pre-registration created_at well before train failure
    f.sqlVal(`UPDATE pr_lease SET created_at='2025-01-01T00:00:00Z' WHERE id='${prId}';`)

    // Another ride pushes c1 and triggers deterministic deploy failure
    const c1 = f.pushCommit('c1-det-fail', 'docs/801.md')
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c1, '--owner', 'sha_first', '--callback', 'none'],
      )).status,
      0,
    )
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.deployStarts().length, 1)
    await f.waitTrainDone()
    // Next tick marks sha_first failed & records train-failed-notified
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal("SELECT status FROM lease WHERE owner='sha_first';"), 'failed')

    // Now PR #801 finishes resolving to the SAME failed target c1 AFTER failure notification
    f.setPr(801, {
      number: 801,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:23:00Z',
      merge_commit_sha: c1,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/801', sha: 'a'.repeat(40) },
    })
    assert.equal((await f.runWorker()).status, 0)
    // R2 P2 #4: Delayed PR promotion preserves original created_at (2025-01-01 <= ffin),
    // does NOT auto-rerun the failed target, transitions the late arrival itself to failed,
    // and allows an explicit fresh re-registration to retry cleanly!
    assert.equal(f.sqlVal(`SELECT created_at FROM lease WHERE id='${prId}';`), '2025-01-01T00:00:00Z')
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${prId}';`), 'failed')
    assert.equal(f.deployStarts().length, 1, 'delayed PR promotion must NOT bypass deterministic-failure rerun guard')

    // Explicit fresh re-registration by same owner after failure MUST create a new ride and allow rerun
    f.setDeployMode('commit')
    await new Promise((r) => setTimeout(r, 1100))
    const retryReg = await f.runCli([
      'register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c1, '--owner', 'pr_early', '--callback', 'none',
    ])
    assert.equal(retryReg.status, 0, retryReg.stderr)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.deployStarts().length, 2, 'explicit post-failure re-register must be allowed to retry')
    await f.waitTrainDone()
    assert.equal((await f.runWorker()).status, 0)

    // Separately verify debounce uses resolvedAt (not backdated created_at) on a fresh commit c2
    const c2 = f.pushCommit('c2-fresh', 'docs/802.md')
    f.setPr(802, {
      number: 802,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/802', sha: 'b'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '802', '--callback', 'none'])).status,
      0,
    )
    f.sqlVal("UPDATE pr_lease SET created_at='2020-01-01T00:00:00Z' WHERE want_pr=802;")
    f.setPr(802, {
      number: 802,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:24:00Z',
      merge_commit_sha: c2,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/802', sha: 'b'.repeat(40) },
    })
    assert.equal((await f.runWorker({ OC_V5_TRAIN_DEBOUNCE_SEC: '45' })).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=802;'), 'promoted')
    assert.equal(f.deployStarts().length, 2, 'debounce must hold using resolvedAt (~0s < 45s) rather than 2020 created_at')
  })

  test('9. P1 #5: Per-tick poll budget, cross-tick rotation, empty-stderr negative cache, and ready-SHA/outbox non-starvation', async (t) => {
    const f = await createPrFixture(t)
    for (const num of [901, 902, 903]) {
      f.setPr(num, {
        number: num,
        state: 'open',
        merged: false,
        merged_at: null,
        base: { ref: 'feat/v5-aurora-rewrite' },
        head: { ref: `fix/${num}`, sha: String(num).padEnd(40, '0') },
      })
      assert.equal(
        (await f.runCli(
          ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', String(num), '--owner', `o${num}`, '--callback', 'none'],
        )).status,
        0,
      )
    }
    // Second subscriber on PR #901 to prove empty-stderr negative cache hits only ONCE
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '901', '--owner', 'o901b', '--callback', 'none'],
      )).status,
      0,
    )
    f.clearPrCalls()

    // PR 901 fails silently (empty stderr); PR 902 is open; PR 903 is open
    f.failPr(901, '')
    // Ready SHA c1 is also queued -> MUST still dispatch in the same tick despite PR budget cap!
    const c1 = f.pushCommit('c1-priority', 'docs/901.md')
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c1, '--owner', 'ready_guy'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_ready_prio' },
      )).status,
      0,
    )

    // Budget = 2 distinct PRs per tick
    assert.equal((await f.runWorker({ OC_V5_LEASE_PR_MAX_PER_TICK: '2' })).status, 0)
    const calls1 = f.prCalls()
    assert.equal(calls1.length, 2, `expected 2 distinct PR calls (empty-stderr neg-cache + budget=2), got ${calls1.join(',')}`)
    assert.equal(calls1.filter((x) => x === '901').length, 1, 'empty-stderr failure must be negative-cached')
    assert.equal(f.deployStarts().length, 1, 'ready SHA must still dispatch despite PR budget cap')
    await f.waitTrainDone()

    // Next tick rotates to PR #903 (901 is backed off; 902 was polled last) AND settles ready_guy
    f.clearPrCalls()
    assert.equal((await f.runWorker({ OC_V5_LEASE_PR_MAX_PER_TICK: '2' })).status, 0)
    assert.ok(f.prCalls().includes('903'), `expected rotation to poll 903, got ${f.prCalls().join(',')}`)
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_ready_prio').length, 1)
  })

  test('10. P2 #7 & #8: Concurrent cancel vs CLOSED produces 0 failed outbox; empty/multi/contradictory API payloads retry safely', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(1001, {
      number: 1001,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1001', sha: 'c'.repeat(40) },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1001',
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1001', '--ticket', 'OCV5-1001'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_race' },
      )).status,
      0,
    )
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1001;')

    // P2 #8: Empty response, multi-object stream, and contradictory fields must NOT fail the lease!
    for (const badBody of [
      '',
      '   \n',
      '{"number":1001,"state":"open","merged":false,"base":{"ref":"feat/v5-aurora-rewrite"}}{"number":1001,"state":"open","merged":false,"base":{"ref":"feat/v5-aurora-rewrite"}}',
      JSON.stringify({ number: 1001, state: 'closed', merged: null, merged_at: null, base: { ref: 'feat/v5-aurora-rewrite' } }),
      JSON.stringify({ number: 1001, state: 'closed', merged: false, merged_at: 12345, base: { ref: 'feat/v5-aurora-rewrite' } }),
      JSON.stringify({ number: 1001, state: 'open', merged: true, merged_at: '2026-12-10T00:00:00Z', base: { ref: 'feat/v5-aurora-rewrite' } }),
    ]) {
      f.sqlVal(`UPDATE pr_lease SET next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='${lid}';`)
      f.setPrRaw(1001, badBody)
      assert.equal((await f.runWorker()).status, 0)
      assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'waiting')
      assert.equal(f.sessionDeliveries.length, 0)
    }

    // P2 #7: During PR API call, CLI cancels the waiting pr_lease while API returns CLOSED -> CAS must emit 0 outbox/callbacks!
    f.sqlVal(`UPDATE pr_lease SET next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id='${lid}';`)
    f.setPr(1001, {
      number: 1001,
      state: 'closed',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1001', sha: 'c'.repeat(40) },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1001',
    })
    f.setPrHook(
      1001,
      `OC_V5_LEASE_DB=${q(f.db)} OC_V5_LEASE_LOCK=${q(f.workerEnv.OC_V5_LEASE_LOCK ?? '')} bash ${q(LEASE_CLI)} cancel --id ${q(lid)} >/dev/null`,
    )
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'cancelled')
    assert.equal(f.sqlVal(`SELECT COUNT(*) FROM outbox WHERE lease_id='${lid}';`), '0')
    assert.equal(f.sessionDeliveries.length, 0)

    // Genuine CLOSED & base-branch drift still fail and notify origin session
    f.setPr(1002, {
      number: 1002,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1002', sha: 'd'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1002', '--ticket', 'OCV5-1002'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_drift2' },
      )).status,
      0,
    )
    f.setPr(1002, {
      number: 1002,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'main' },
      head: { ref: 'fix/1002', sha: 'd'.repeat(40) },
    })
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=1002;'), 'failed')
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_drift2').length, 1)
  })

  test('11. P2 #10 & #11: Concurrent legacy DB init, status table/JSON (with error propagation), and cancel', async (t) => {
    const f = await createPrFixture(t)
    // Legacy DB lacking lane columns and pr_lease table
    execFileSync('sqlite3', [
      f.db,
      `CREATE TABLE lease (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, resource TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('ride','drive')),
        status TEXT NOT NULL CHECK(status IN ('registered','granted','satisfied','done','revoked','cancelled','failed')),
        epoch INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL, owner_uid TEXT NOT NULL,
        callback_session_key TEXT, callback_agent_id TEXT NOT NULL DEFAULT 'main',
        want_sha TEXT, ticket_ref TEXT, grant_ack_until TEXT, heartbeat_at TEXT,
        notify_deadline TEXT, last_alert_at TEXT, result_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE train (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, resource TEXT NOT NULL,
        target_sha TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('planned','building','cutover','committed','failed','recovery_required')),
        owner TEXT NOT NULL, executor_pid INTEGER, rel_path TEXT, log_path TEXT,
        evidence_json TEXT, reason TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL
      );`,
    ])

    f.setPr(1101, {
      number: 1101,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1101', sha: 'e'.repeat(40) },
    })

    // Fire concurrent status + register + worker against legacy DB simultaneously
    const [rSt, rReg, rWk] = await Promise.all([
      f.runCli(['status', '--json']),
      f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1101', '--callback', 'none']),
      f.runWorker(),
    ])
    assert.equal(rSt.status, 0, rSt.stderr)
    assert.equal(rReg.status, 0, rReg.stderr)
    assert.equal(rWk.status, 0, rWk.stderr)

    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1101;')
    const stTable = await f.runCli(['status', '--resource', 'deploy:selfhost'])
    assert.equal(stTable.status, 0, stTable.stderr)
    assert.match(stTable.stdout, /pr_leases\(预登记\)/)
    assert.match(stTable.stdout, /#1101/)

    const stJson = await f.runCli(['status', '--resource', 'deploy:selfhost', '--json'])
    assert.equal(stJson.status, 0, stJson.stderr)
    const parsed = JSON.parse(stJson.stdout) as {
      leases: unknown[]
      pr_leases: Array<{ id: string; want_pr: number; status: string }>
      trains: unknown[]
      outbox_pending: unknown[]
    }
    assert.equal(parsed.leases.length, 0)
    assert.equal(parsed.pr_leases[0]?.id, lid)
    assert.equal(parsed.pr_leases[0]?.want_pr, 1101)

    // Cancel works on waiting pr_lease
    const cancel = await f.runCli(['cancel', '--id', lid])
    assert.equal(cancel.status, 0, cancel.stderr)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'cancelled')

    // P2 #11: status --json must fail non-zero (NOT fabricate empty arrays) on broken DB
    const badDb = join(f.dir, 'corrupt.db')
    writeFileSync(badDb, 'not a sqlite database')
    const badSt = await f.runCli(['status', '--json'], { OC_V5_LEASE_DB: badDb })
    assert.notEqual(badSt.status, 0)
  })

  test('12. R2 P1 #1/#2/#3: OPEN PR full-upgrade & multi-subscriber isolation, in-tx CLI supersede lane re-read, and row-capped budget', async (t) => {
    const f = await createPrFixture(t)
    // R2 P1 #1: Same owner on OPEN PR upgrades auto -> full, while distinct session on same owner is preserved separately
    f.setPr(1201, {
      number: 1201,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1201', sha: '1'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1201', '--lane', 'auto', '--owner', 'shared_o', '--ticket', 'OCV5-1201'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_12a' },
      )).status,
      0,
    )
    const idA = f.sqlVal("SELECT id FROM pr_lease WHERE callback_session_key='agent:main:webchat:dm:sess_12a';")
    // Re-register identical subscriber with lane=full -> upgrades existing row to full
    const up = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1201', '--lane', 'full', '--owner', 'shared_o', '--ticket', 'OCV5-1201'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_12a' },
    )
    assert.equal(up.status, 0, up.stderr)
    assert.match(up.stdout, /已升级为 lane=full/)
    assert.equal(f.sqlVal(`SELECT lane FROM pr_lease WHERE id='${idA}';`), 'full')

    // Distinct session with same owner label registers separately (must NOT be swallowed)
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1201', '--lane', 'auto', '--owner', 'shared_o', '--ticket', 'OCV5-1202'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_12b' },
      )).status,
      0,
    )
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease WHERE want_pr=1201 AND status=\'waiting\';'), '2')

    const c1 = f.pushCommit('c1-docs-1201', 'docs/1201.md')
    f.setPr(1201, {
      number: 1201,
      state: 'closed',
      merged: true,
      merged_at: '2026-12-10T02:40:00Z',
      merge_commit_sha: c1,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1201', sha: '1'.repeat(40) },
    })
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal('SELECT lane FROM train ORDER BY seq DESC LIMIT 1;'), 'full')
    await f.waitTrainDone()
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_12a').length, 1)
    assert.equal(f.sessionDeliveries.filter((d) => d.sessionId === 'sess_12b').length, 1)

    // R2 P1 #3: Row-capped budget when many subscribers wait on the same OPEN PR
    f.setPr(1202, {
      number: 1202,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1202', sha: '2'.repeat(40) },
    })
    for (let i = 0; i < 8; i++) {
      assert.equal(
        (await f.runCli([
          'register', '--resource', 'deploy:selfhost', '--mode', 'ride',
          '--pr', '1202', '--owner', `fanout_${i}`, '--callback', 'none',
        ])).status,
        0,
      )
    }
    const c2 = f.pushCommit('c2-ready-fanout', 'docs/1202.md')
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', c2, '--callback', 'none'])).status,
      0,
    )
    assert.equal(
      (await f.runWorker({ OC_V5_LEASE_PR_MAX_ROWS_PER_TICK: '3', OC_V5_LEASE_PR_TICK_BUDGET_SEC: '10' })).status,
      0,
    )
    const polledCount = Number(f.sqlVal('SELECT COUNT(*) FROM pr_lease WHERE want_pr=1202 AND last_poll_at IS NOT NULL;'))
    assert.equal(polledCount, 3, 'per-tick row cap must bound cached fanout work')
    assert.equal(f.deployStarts().length, 2, 'ready SHA must still dispatch in same tick under row cap')
    await f.waitTrainDone()
  })

  test('13. R2 P2 #5: Terminal pr_lease writes non-ready tombstone in lease table so legacy rollback worker preserves ticket fallback', async (t) => {
    const f = await createPrFixture(t)
    f.setPr(1301, {
      number: 1301,
      state: 'open',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1301', sha: '3'.repeat(40) },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1301', '--ticket', 'OCV5-1301'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_rb' },
      )).status,
      0,
    )
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1301;')
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')

    // PR closes without merge -> pr_lease becomes failed AND terminal tombstone (status='failed', NOT registered) is written to lease
    f.setPr(1301, {
      number: 1301,
      state: 'closed',
      merged: false,
      merged_at: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/1301', sha: '3'.repeat(40) },
    })
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'failed')
    // Legacy rollback worker queries `lease` table for ticket_ref & owner_uid on fallback -> finds exact terminal tombstone!
    assert.equal(f.sqlVal(`SELECT status||'|'||owner_uid||'|'||ticket_ref FROM lease WHERE id='${lid}';`), 'failed|3|OCV5-1301')
    assert.equal(f.sqlVal("SELECT COUNT(*) FROM lease WHERE status='registered';"), '0')
    assert.equal(f.deployStarts().length, 0)
  })
})

describe('OCV5-1203: locked-head PR auto-merge in v5-lease-worker', () => {
  test('OCV5-1350: preserve ledger ancestors on registration, including a neutral PR title and same-head relock', async (t) => {
    const f = await createPrFixture(t)
    const original = f.localHead()
    const ledger = f.localHead('e2e/session-display/incidents.json')
    const waiver = f.localHead('e2e/session-display/incident-waivers.json')
    const register = (
      num: number, head: string, title: string, method?: string, base = f.c0, env?: NodeJS.ProcessEnv,
    ) => {
      f.setPr(num, {
        number: num,
        state: 'open',
        merged: false,
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        title,
        base: { ref: 'feat/v5-aurora-rewrite', sha: base },
        head: { ref: 'topic', sha: head },
      })
      return f.runCli([
        'register',
        '--resource',
        'deploy:selfhost',
        '--mode',
        'ride',
        '--pr',
        String(num),
        '--auto-merge',
        '--lock-head',
        head,
        '--callback',
        'none',
        ...(method ? ['--merge-method', method] : []),
      ], env)
    }
    const methodOf = (num: number) =>
      f.sqlVal(
        `SELECT json_extract(result_json,'$.prAutoMerge.mergeMethod') FROM pr_lease WHERE want_pr=${num};`,
      )
    const first = await register(1350, ledger, 'test: proofs')
    assert.equal(first.status, 0, first.stderr)
    assert.equal(methodOf(1350), 'merge')
    f.failPrMerge(1350, 'test stop at locked merge', 21)
    assert.equal((await f.runWorker()).status, 0)
    assert.deepEqual(f.mergeCalls(), [`1350 ${ledger} merge 1`])
    assert.equal((await register(1351, original, 'bug(v5): ordinary')).status, 0)
    assert.equal(methodOf(1351), 'squash')
    assert.equal((await register(1351, original, 'fix(v5): new title')).status, 0)
    // A title alone no longer requires ancestry unless the trailer policy is opted in.
    assert.equal(methodOf(1351), 'squash')
    const strict = await register(1351, original, 'fix(v5): new title', undefined, f.c0, {
      OC_V5_ENFORCE_FIX_TRAILER_GATE: '1',
    })
    assert.equal(strict.status, 0, strict.stderr)
    assert.equal(methodOf(1351), 'merge')
    assert.equal((await register(1352, waiver, 'waiver', undefined, ledger)).status, 0)
    assert.equal(methodOf(1352), 'merge')
    for (const method of ['squash', 'rebase']) {
      const unsafe = await register(1353, ledger, 'proof', method)
      assert.equal(unsafe.status, 3)
      assert.match(unsafe.stderr, /--merge-method merge/)
    }
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease WHERE want_pr=1353;'), '0')
    assert.equal((await register(1354, 'f'.repeat(40), 'unavailable diff')).status, 0)
    assert.equal(methodOf(1354), 'merge')
  })

  test('CI repair: a lost response reuses its ID; only a proven unexecuted dispatch gets a fresh ID', async (t) => {
    const f = await createPrFixture(t, 'demo')
    const head = f.localHead()
    f.setPr(2348, {
      number: 2348, state: 'open', merged: false, merged_at: null, draft: false,
      mergeable: true, mergeable_state: 'blocked',
      base: { ref: 'feat/v5-aurora-rewrite', sha: f.c0 }, head: { ref: 'topic', sha: head },
    })
    const reg = await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride',
      '--pr', '2348', '--auto-merge'], { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_ci' })
    assert.equal(reg.status, 0, reg.stderr)
    f.setCiStatus('failed\tv5-ci=failure')
    f.callbackReplies.push(
      { kind: 'failed', reason: 'delivery_unknown' },
      { kind: 'failed', reason: 'previously_failed_unexecuted' },
      { kind: 'in_flight' },
      { kind: 'injected' },
    )
    const tick = async () => {
      f.sqlVal("UPDATE outbox SET next_attempt_at=created_at WHERE status='pending'")
      const result = await f.runWorker()
      assert.equal(result.status, 0, result.stderr)
    }
    await tick()
    const identity = () => f.sqlVal('SELECT id||target||body||deadline FROM outbox')
    const initial = identity()
    const first = f.sessionDeliveries[0]!
    assert.match(first.text, /PR CI 终态失败/)
    assert.equal(f.sqlVal('SELECT transport_id FROM outbox'), first.clientMessageId)
    await tick()
    assert.deepEqual(f.sessionDeliveries[1], first)
    const next = f.sqlVal("SELECT transport_id FROM outbox WHERE status='pending'")
    assert.match(next, /^lsc-[0-9a-f]{24}$/)
    assert.notEqual(next, first.clientMessageId)
    assert.equal(f.sqlVal("SELECT count(*) FROM release_notice_v1 WHERE phase='retry-pending'"), '1')
    assert.equal(f.sqlVal("SELECT count(*) FROM release_notice_v1 WHERE phase='accepted'"), '0')
    await tick()
    assert.equal(f.sqlVal("SELECT transport_id FROM outbox WHERE status='pending'"), next)
    await tick()
    await tick()
    const resumed = { ...first, clientMessageId: next }
    assert.deepEqual(f.sessionDeliveries, [first, first, resumed, resumed])
    assert.equal(identity(), initial)
    assert.equal(f.sqlVal('SELECT status FROM outbox'), 'delivered')
    assert.equal(f.sqlVal("SELECT count(*) FROM release_notice_v1 WHERE phase='accepted'"), '1')
    assert.equal(f.sqlVal('SELECT status FROM pr_lease'), 'waiting')
    assert.equal(f.mergeCalls().length, 0)
  })

  test('14. E2E: --pr --auto-merge locks headSha, alerts once on CI failure, auto-merges on clean, promotes & dispatches in same tick', async (t) => {
    const f = await createPrFixture(t)
    const lockedHead = f.localHead()
    f.setPr(1401, {
      number: 1401,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'blocked',
      base: { ref: 'feat/v5-aurora-rewrite', sha: f.c0 },
      head: { ref: 'feat/ocv5-1203-e2e', sha: lockedHead },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1401',
    })

    const reg = await f.runCli(
      [
        'register', '--resource', 'deploy:selfhost', '--mode', 'ride',
        '--pr', '1401', '--auto-merge', '--ticket', 'OCV5-1401',
      ],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am14' },
    )
    assert.equal(reg.status, 0, reg.stderr)
    assert.match(reg.stdout, /worker_auto_merge=locked:squash/)
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1401;')
    assert.equal(
      f.sqlVal(`SELECT json_extract(result_json,'$.prAutoMerge.lockedHeadSha') FROM pr_lease WHERE id='${lid}';`),
      lockedHead,
    )

    // Status table shows am:<7hex>
    const st = await f.runCli(['status'])
    assert.equal(st.status, 0, st.stderr)
    assert.ok(st.stdout.includes(`am:${lockedHead.slice(0, 7)}`))

    // Tick 1: CI pending -> no merge call, no alert
    f.setCiStatus('pending\tv5-ci=in_progress')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'waiting')
    assert.equal(f.sessionDeliveries.length, 0)

    // Tick 2 + 2b: CI failed -> sends ONE deduped alert, keeps waiting, never calls merge
    f.setCiStatus('failed\tv5-ci=failure')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'waiting')
    assert.equal(f.sessionDeliveries.length, 1)
    assert.match(f.sessionDeliveries[0].text, /PR CI 终态失败/)

    // Tick 3: CI re-run turns green (mergeable=true, mergeable_state=clean) -> worker merges with locked headSha
    const mergedSha = f.pushCommit('c-pr-1401-merged', 'docs/pr1401.md')
    f.setCiStatus('success\tv5-ci=success')
    f.setPr(1401, {
      number: 1401,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'clean',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/ocv5-1203-e2e', sha: lockedHead },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1401',
    })
    // Merge hook flips PR 1401 state to MERGED upon locked merge invocation
    f.setPrMergeHook(
      1401,
      `cat > ${q(join(f.dir, 'prs/1401.json'))} <<'JSON'
{"number":1401,"state":"closed","merged":true,"merged_at":"2026-12-11T05:30:00Z","merge_commit_sha":"${mergedSha}","draft":false,"mergeable":null,"mergeable_state":"unknown","base":{"ref":"feat/v5-aurora-rewrite"},"head":{"ref":"feat/ocv5-1203-e2e","sha":"${lockedHead}"},"html_url":"https://github.com/dream-star-end/smart-assistant/pull/1401"}
JSON
echo "merged #1401"`,
    )

    const tick3 = await f.runWorker()
    assert.equal(tick3.status, 0, tick3.stderr)
    assert.deepEqual(f.mergeCalls(), [`1401 ${lockedHead} squash 1`])
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'promoted')
    assert.equal(f.sqlVal(`SELECT want_sha FROM lease WHERE id='${lid}';`), mergedSha)
    assert.equal(f.deployStarts().length, 1, 'must dispatch train in the same tick after locked merge + promote')

    await f.waitTrainDone()
    const tick4 = await f.runWorker()
    assert.equal(tick4.status, 0, tick4.stderr)
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${lid}';`), 'satisfied')
    assert.equal(f.sessionDeliveries.length, 2)
    assert.match(f.sessionDeliveries[1].text, /已满足/)
  })

  test('15. CLI validation, draft/--lock-head guards, idempotent upgrade to --auto-merge, and relock on new commit', async (t) => {
    const f = await createPrFixture(t)
    const h1 = 'b'.repeat(40)
    const h2 = 'c'.repeat(40)

    // Invalid flag combinations -> exit 2
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--sha', f.c0, '--auto-merge', '--callback', 'none'])).status,
      2,
    )
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1501', '--merge-method', 'rebase', '--callback', 'none'])).status,
      2,
    )
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1501', '--lock-head', h1, '--callback', 'none'])).status,
      2,
    )
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1501', '--auto-merge', '--merge-method', 'fastforward', '--callback', 'none'])).status,
      2,
    )

    // Draft PR -> exit 3
    f.setPr(1501, {
      number: 1501,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: true,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/draft', sha: h1 },
    })
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1501', '--auto-merge', '--callback', 'none'])).status,
      3,
    )

    // Ready PR with mismatched --lock-head -> exit 3
    f.setPr(1502, {
      number: 1502,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/ready', sha: h1 },
    })
    assert.equal(
      (await f.runCli(['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1502', '--auto-merge', '--lock-head', h2, '--callback', 'none'])).status,
      3,
    )

    // Passive register first -> then upgrade same subscriber to --auto-merge -> then relock on H2
    const r0 = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1502', '--ticket', 'OCV5-1502'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am15' },
    )
    assert.equal(r0.status, 0, r0.stderr)
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1502;')
    assert.equal(f.sqlVal(`SELECT COALESCE(json_extract(result_json,'$.prAutoMerge.enabled'),0) FROM pr_lease WHERE id='${lid}';`), '0')

    const r1 = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1502', '--auto-merge', '--lock-head', h1, '--ticket', 'OCV5-1502'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am15' },
    )
    assert.equal(r1.status, 0, r1.stderr)
    assert.match(r1.stdout, /已开启锁 SHA 自动代合/)
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM pr_lease WHERE want_pr=1502;'), '1')
    assert.equal(f.sqlVal(`SELECT json_extract(result_json,'$.prAutoMerge.lockedHeadSha') FROM pr_lease WHERE id='${lid}';`), h1)

    // Author pushes new commit H2 -> re-running --auto-merge atomically relocks to H2
    f.setPr(1502, {
      number: 1502,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/ready', sha: h2 },
    })
    const r2 = await f.runCli(
      ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1502', '--auto-merge', '--ticket', 'OCV5-1502'],
      { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am15' },
    )
    assert.equal(r2.status, 0, r2.stderr)
    assert.match(r2.stdout, /已刷新自动代合锁定 SHA/)
    assert.equal(f.sqlVal(`SELECT json_extract(result_json,'$.prAutoMerge.lockedHeadSha') FROM pr_lease WHERE id='${lid}';`), h2)
    assert.equal(f.sqlVal(`SELECT COUNT(*) FROM event WHERE subject_id='${lid}' AND event='pr-automerge-relocked';`), '1')
  })

  // The status hook executes after the worker snapshots waiting rows but before
  // it receives the API response. Use the real CLI + SQLite, not timing sleeps.
  for (const race of ['drift', 'clean', 'ci', 'merged', 'promotion', 'aba', 'merge-rejected'] as const) {
    test(`OCV5-1222: relock during ${race} discards the old poll without losing the subscription`, async (t) => {
      const f = await createPrFixture(t)
      const h1 = 'a'.repeat(40)
      const h2 = 'b'.repeat(40)
      const session = 'agent:main:webchat:dm:sess_relock'
      const args = ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1222',
        '--auto-merge', '--ticket', 'OCV5-1222']
      const open = (sha: string, state = 'clean') => ({
        number: 1222, state: 'open', merged: false, merged_at: null, draft: false, mergeable: true,
        mergeable_state: state, base: { ref: 'feat/v5-aurora-rewrite' }, head: { ref: 'feat/relock', sha },
      })
      f.setPr(1222, open(h1))
      const r = await f.runCli([...args, '--lock-head', h1], { OC_SESSION_KEY: session })
      assert.equal(r.status, 0, r.stderr)
      const id = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1222;')
      const intent = () => f.sqlVal(`SELECT json_extract(result_json,'$.prAutoMerge.intentId') FROM pr_lease WHERE id='${id}'`)
      const before = intent()
      if (race === 'drift') {
        // The deployed CLI had no intentId. Its existing row must also be protected.
        f.sqlVal(`UPDATE pr_lease SET result_json=json_remove(result_json,'$.prAutoMerge.intentId') WHERE id='${id}'`)
      }
      const relock = (sha: string) => {
        const file = join(f.dir, sha + '.json')
        writeFileSync(file, JSON.stringify(open(sha)))
        return `OC_SESSION_KEY=${q(session)} OC_V5_LEASE_PR_STATUS_CMD=${q('cat ' + q(file))} bash ${q(LEASE_CLI)} ${args.join(' ')} --lock-head ${sha} >/dev/null 2>&1`
      }
      const wanted = race === 'aba' ? h1 : h2
      const hook = ['set -eu', relock(h2), ...(race === 'aba' ? [relock(h1)] : [])].join('\n')
      const mergeSha = race === 'promotion' ? f.pushCommit('stale merge', 'docs/old.md') : f.c0
      f.setPr(1222, race === 'merged' || race === 'promotion'
        ? { ...open(h1), state: 'closed', merged: true, merged_at: '2026-12-12T12:00:00Z', merge_commit_sha: mergeSha }
        : open(race === 'drift' ? h2 : h1, race === 'ci' ? 'blocked' : 'clean'))
      if (race === 'merge-rejected') {
        f.setPrMergeHook(1222, hook + '\necho "Head branch was modified" >&2; exit 1')
      } else {
        f.setPrHook(1222, hook)
      }
      f.setCiStatus('failed\tv5-ci=failure')
      const tick = await f.runWorker({ OC_V5_LEASE_PR_QUERY_TIMEOUT_SEC: '20' })
      assert.equal(tick.status, 0, tick.stderr)
      assert.equal(f.sqlVal(`SELECT COUNT(*) FROM event WHERE subject_id='${id}' AND event='pr-automerge-relocked'`),
        race === 'aba' ? '2' : '1', tick.stderr)
      assert.equal(f.sqlVal(`SELECT status, json_extract(result_json,'$.prAutoMerge.lockedHeadSha'),
        poll_attempts, last_error, last_poll_at FROM pr_lease WHERE id='${id}'`), `waiting|${wanted}|0||`)
      assert.equal(f.sqlVal(`SELECT COUNT(*) FROM lease WHERE id='${id}'`), '0')
      assert.equal(f.sqlVal(`SELECT COUNT(*) FROM outbox WHERE lease_id='${id}'`), '0')
      assert.equal(f.sessionDeliveries.length, 0)
      assert.ok(intent() && intent() !== before, 'relock must change the intent even on A → B → A')
      assert.equal(f.mergeCalls().length, race === 'merge-rejected' ? 1 : 0)
      assert.deepEqual(f.deployStarts(), [])
      if (race === 'drift') {
        f.setPr(1222, open(h2)) // remove the hook; only the next poll can act on H2
        const current = intent()
        assert.equal((await f.runCli([...args, '--lock-head', h2], { OC_SESSION_KEY: session })).status, 0)
        assert.equal(intent(), current, 'same-head registration must be idempotent')
        assert.equal((await f.runWorker()).status, 0)
        assert.equal(f.mergeCalls().length, 1)
        assert.equal(f.mergeCalls()[0]!.split(' ')[1], h2)
      }
    })
  }

  test('16. Anti-TOCTOU: headSha drift fails closed immediately, notifies once after grace without a relock', async (t) => {
    const f = await createPrFixture(t)
    const h1 = 'd'.repeat(40)
    const h2 = 'e'.repeat(40)
    f.setPr(1601, {
      number: 1601,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'blocked',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/toctou', sha: h1 },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1601', '--auto-merge', '--ticket', 'OCV5-1601'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am16' },
      )).status,
      0,
    )
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1601;')

    // Unexpected new commit pushed without relocking -> even if clean, MUST fail closed without merging!
    f.setPr(1601, {
      number: 1601,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'clean',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/toctou', sha: h2 },
    })
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 0, 'must never merge a drifted headSha')
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'failed')
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${lid}';`), 'failed')
    assert.equal(f.sessionDeliveries.length, 0)
    const failed = `WHERE lease_id='${lid}' AND kind='failed' AND target_kind='session'`
    assert.equal(f.sqlVal(`SELECT status FROM outbox ${failed}`), 'pending')
    assert.equal(f.sqlVal(`SELECT strftime('%s',next_attempt_at)-strftime('%s',created_at) BETWEEN 60 AND 65 FROM outbox ${failed}`), '1')
    f.sqlVal(`UPDATE outbox SET next_attempt_at=created_at ${failed}`)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sessionDeliveries.length, 1)
    assert.match(f.sessionDeliveries[0].text, /head SHA 漂移/)
  })

  test('16b. Auto-merge relock retires prior prHeadDrift callback across multi-commit push and ticket binding', async (t) => {
    const f = await createPrFixture(t, 'demo')
    const setHead = (sha: string) => f.setPr(1602, {
      number: 1602, state: 'open', merged: false, merged_at: null, draft: false, mergeable: true,
      mergeable_state: 'blocked', base: { ref: 'feat/v5-aurora-rewrite' }, head: { ref: 'fix/drift', sha },
    })
    const register = async (
      opts: { session?: string; ticket?: string; auto?: boolean; uid?: string } = {},
    ) => {
      const { session = 'origin', ticket, auto = true, uid } = opts
      const args = [
        'register', '--resource', 'deploy:selfhost', '--pr', '1602', '--owner', 'same',
        ...(ticket ? ['--ticket', ticket] : []),
        ...(auto ? ['--auto-merge'] : []),
      ]
      const r = await f.runCli(args, {
        OC_SESSION_KEY: `agent:main:webchat:dm:${session}`,
        ...(uid ? { OC_USER_ID: uid } : {}),
      })
      assert.equal(r.status, 0, r.stderr)
    }

    // Scenario 1: Push 2 commits (A -> B drift -> C relock) still retires B's pending drift callback;
    // passive watch (no --auto-merge) and other owner_uid must not retire it.
    setHead('a'.repeat(40))
    await register({ ticket: 'OCV5-1602' })
    const old1 = f.sqlVal("SELECT lease_id FROM release_subscription_v1 WHERE project='demo'")
    assert.ok(old1)
    const statusOf = (id: string) => f.sqlVal(`SELECT status FROM outbox WHERE lease_id='${id}' AND kind='failed'`)
    setHead('b'.repeat(40))
    f.setCiStatus('pending\tv5-ci=in_progress')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(statusOf(old1), 'pending')
    await register({ ticket: 'OCV5-1602', auto: false })
    assert.equal(statusOf(old1), 'pending', 'passive watch without --auto-merge cannot retire drift callback')
    setHead('c'.repeat(40))
    await register({ ticket: 'OCV5-1602' })
    assert.equal(statusOf(old1), 'expired', 'relocking after 2nd commit must retire earlier drift callback')
    f.sqlVal(`UPDATE outbox SET next_attempt_at=created_at WHERE lease_id='${old1}'`)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${old1}'`), 'failed')
    assert.equal(f.sessionDeliveries.length, 0)
    assert.equal(f.mergeCalls().length, 0)

    // Scenario 2: Re-registering while newly binding --ticket (and even from another session) retires drift callback.
    setHead('d'.repeat(40))
    assert.equal((await f.runWorker()).status, 0)
    const old2 = f.sqlVal("SELECT id FROM pr_lease WHERE status='failed' ORDER BY seq DESC LIMIT 1")
    assert.ok(old2 && old2 !== old1)
    assert.equal(statusOf(old2), 'pending')
    setHead('e'.repeat(40))
    await register({ session: 'followup', ticket: 'OCV5-1603' })
    assert.equal(statusOf(old2), 'expired', 'relocking with added/changed --ticket must retire drift callback')
    f.sqlVal(`UPDATE outbox SET next_attempt_at=created_at WHERE lease_id='${old2}'`)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sessionDeliveries.length, 0)
  })

  test('16c. PR #2314: a fresh lock supersedes a busy, ticketless action even if the worker already selected it', async (t) => {
    const f = await createPrFixture(t, 'demo')
    const session = 'agent:main:webchat:dm:busy'
    const setHead = (sha: string) => f.setPr(2314, {
      number: 2314, state: 'open', merged: false, merged_at: null, draft: false, mergeable: true,
      mergeable_state: 'blocked', base: { ref: 'feat/v5-aurora-rewrite' }, head: { ref: 'fix/busy', sha },
    })
    const register = () => f.runCli(['register', '--resource', 'deploy:selfhost', '--pr', '2314', '--auto-merge'],
      { OC_SESSION_KEY: session })
    setHead('a'.repeat(40))
    assert.equal((await register()).status, 0)
    setHead('b'.repeat(40))
    assert.equal((await f.runWorker()).status, 0)
    const id = f.sqlVal("SELECT id FROM outbox WHERE kind='failed' AND status='pending'")
    assert.ok(id)
    const tid = f.sqlVal(`SELECT transport_id FROM outbox WHERE id='${id}'`)
    f.sqlVal(`UPDATE outbox SET last_error='in_flight',next_attempt_at=created_at WHERE id='${id}'`)
    assert.equal((await register()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM outbox WHERE id='${id}'`), 'expired')
    assert.equal(f.sqlVal("SELECT COUNT(*) FROM pr_lease WHERE status='waiting'"), '1')
    const late = await execAsync('bash', ['-c',
      'source "$1"; deliver_session "$2" "$3" "$4" stale 0', 'bash', LEASE_WORKER, id, tid, session], f.workerEnv)
    assert.equal(late.status, 0, late.stderr)
    assert.equal(f.sessionDeliveries.length, 0)
    assert.equal(f.sqlVal("SELECT COUNT(*) FROM release_notice_v1 WHERE phase='accepted'"), '0')
  })

  test('17. Merge conflict (dirty) and gh-pr-merge-guard DDL block both fail closed without infinite retries', async (t) => {
    const f = await createPrFixture(t)
    const h1 = '1'.repeat(40)
    const h2 = f.localHead()

    // 17a: Merge conflict (dirty)
    f.setPr(1701, {
      number: 1701,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: false,
      mergeable_state: 'dirty',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/conflict', sha: h1 },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1701', '--auto-merge', '--ticket', 'OCV5-1701'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am17a' },
      )).status,
      0,
    )

    // 17b: Clean PR blocked by gh-pr-merge-guard destructive DDL
    f.setPr(1702, {
      number: 1702,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'clean',
      base: { ref: 'feat/v5-aurora-rewrite', sha: f.c0 },
      head: { ref: 'feat/ddl-blocked', sha: h2 },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1702', '--auto-merge', '--ticket', 'OCV5-1702'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am17b' },
      )).status,
      0,
    )
    f.failPrMerge(1702, '✗ [gh-pr-merge-guard] BLAST_RADIUS: destructive DDL DROP TABLE requires issue-blast-voucher', 21)

    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=1701;'), 'failed')
    assert.equal(f.sqlVal('SELECT status FROM pr_lease WHERE want_pr=1702;'), 'failed')
    assert.deepEqual(f.mergeCalls(), [`1702 ${h2} squash 1`])
    assert.equal(f.sessionDeliveries.length, 2)
    assert.ok(f.sessionDeliveries.some((d) => d.sessionId === 'sess_am17a' && /合并冲突/.test(d.text)))
    assert.ok(f.sessionDeliveries.some((d) => d.sessionId === 'sess_am17b' && /gh-pr-merge-guard/.test(d.text)))

    // Next tick must not retry either failed pr_lease
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 1)
  })

  test('18. Transient 503 retries safely, concurrent already-merged recovers, and production gh argv locks head without --auto/--admin', async (t) => {
    const f = await createPrFixture(t)
    const h1 = '3'.repeat(40)
    f.setPr(1801, {
      number: 1801,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'clean',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/transient', sha: h1 },
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1801', '--auto-merge', '--ticket', 'OCV5-1801'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am18' },
      )).status,
      0,
    )
    const lid = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1801;')

    // Tick 1: transient 503 -> stays waiting with backoff
    f.failPrMerge(1801, 'HTTP 503: Service Unavailable', 1)
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'waiting')
    assert.equal(f.sqlVal(`SELECT poll_attempts FROM pr_lease WHERE id='${lid}';`), '1')

    // Clear backoff; simulate concurrent external merge -> merge returns already merged, re-query sees MERGED & promotes!
    f.sqlVal(`UPDATE pr_lease SET next_poll_at='2020-01-01T00:00:00Z' WHERE id='${lid}';`)
    const msha = f.pushCommit('c-pr-1801-concurrent', 'docs/pr1801.md')
    f.setPrMergeHook(
      1801,
      `cat > ${q(join(f.dir, 'prs/1801.json'))} <<'JSON'
{"number":1801,"state":"closed","merged":true,"merged_at":"2026-12-11T05:32:00Z","merge_commit_sha":"${msha}","draft":false,"base":{"ref":"feat/v5-aurora-rewrite"},"head":{"ref":"feat/transient","sha":"${h1}"}}
JSON
echo "Pull request is already merged" >&2
exit 1`,
    )
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid}';`), 'promoted')
    assert.equal(f.sqlVal(`SELECT want_sha FROM lease WHERE id='${lid}';`), msha)
    await f.waitTrainDone()

    // Direct verification of production lease_merge_pr_locked gh invocation argv (no --auto, no --admin, exact --match-head-commit)
    const argvLog = join(f.dir, 'gh-argv.log')
    const fakeGh = join(f.dir, 'bin/fake-gh-argv')
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > ${q(argvLog)}
echo "ok"
`,
    )
    chmodSync(fakeGh, 0o755)
    const probe = await execAsync(
      'bash',
      ['-lc', `source ${q(join(REPO_ROOT, 'scripts/v5-lease-lib.sh'))} && lease_merge_pr_locked 1801 ${h1} squash 1`],
      {
        ...f.workerEnv,
        OC_V5_LEASE_PR_MERGE_CMD: '',
        OC_V5_GH_BIN: fakeGh,
      },
    )
    assert.equal(probe.status, 0, probe.stderr)
    const argv = readFileSync(argvLog, 'utf8').trim().split('\n')
    assert.deepEqual(argv, [
      'pr', 'merge', '1801',
      '--repo', 'dream-star-end/smart-assistant',
      '--squash', '--delete-branch',
      '--match-head-commit', h1,
    ])
    assert.ok(!argv.includes('--auto'))
    assert.ok(!argv.includes('--admin'))
  })

  test('19. Unstable PR auto-merges iff required checks are green; fails closed on pending/unconfigured/failed without false CI alerts', async (t) => {
    const f = await createPrFixture(t)
    const h1 = f.localHead()
    const h2 = '6'.repeat(40)

    // PR #1901: unstable while non-required web-react-browser timed out (workflow run reports cancelled)
    f.setPr(1901, {
      number: 1901,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'unstable',
      base: { ref: 'feat/v5-aurora-rewrite', sha: f.c0 },
      head: { ref: 'feat/unstable-ok', sha: h1 },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1901',
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1901', '--auto-merge', '--ticket', 'OCV5-1901'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am19a' },
      )).status,
      0,
    )
    const lid1 = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1901;')

    // Even if whole workflow run looks cancelled/failed, pending required checks must NOT merge and must NOT send false ci-failed alert
    f.setCiStatus('failed\t.github/workflows/v5-ci.yml=completed/cancelled(pull_request)')
    f.setRequiredChecksStatus('pending\tgateway=in_progress')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid1}';`), 'waiting')
    assert.match(f.sqlVal(`SELECT last_error FROM pr_lease WHERE id='${lid1}';`), /^waiting-required-checks:gateway=in_progress/)
    assert.equal(f.sessionDeliveries.length, 0, 'pending required checks on unstable PR must not emit ci-failed alert')

    // Unconfigured branch protection: fail-closed (never blindly merge unstable)
    f.setRequiredChecksStatus('unconfigured\tno-required-status-checks-on:feat/v5-aurora-rewrite')
    f.setCiStatus('pending\tv5-ci=in_progress')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.mergeCalls().length, 0)
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid1}';`), 'waiting')
    assert.match(f.sqlVal(`SELECT last_error FROM pr_lease WHERE id='${lid1}';`), /required-checks-unconfigured/)

    // Required checks turn green while workflow-level CI is still cancelled (non-required job timed out) -> must auto-merge & dispatch!
    const mergedSha = f.pushCommit('c-pr-1901-unstable-merged', 'docs/pr1901.md')
    f.setCiStatus('failed\t.github/workflows/v5-ci.yml=completed/cancelled(pull_request)')
    f.setRequiredChecksStatus('green\t6/6 passed (typecheck, gateway, storage, web-react, commercial-unit (known-failures diff gate), v5-ops)')
    f.setPrMergeHook(
      1901,
      `cat > ${q(join(f.dir, 'prs/1901.json'))} <<'JSON'
{"number":1901,"state":"closed","merged":true,"merged_at":"2026-12-11T18:35:00Z","merge_commit_sha":"${mergedSha}","draft":false,"mergeable":null,"mergeable_state":"unknown","base":{"ref":"feat/v5-aurora-rewrite"},"head":{"ref":"feat/unstable-ok","sha":"${h1}"},"html_url":"https://github.com/dream-star-end/smart-assistant/pull/1901"}
JSON
echo "merged #1901"`,
    )
    const tickGreen = await f.runWorker()
    assert.equal(tickGreen.status, 0, tickGreen.stderr)
    assert.deepEqual(f.mergeCalls(), [`1901 ${h1} squash 1`])
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid1}';`), 'promoted')
    assert.equal(f.sqlVal(`SELECT want_sha FROM lease WHERE id='${lid1}';`), mergedSha)
    assert.equal(f.deployStarts().length, 1)
    assert.equal(f.sessionDeliveries.length, 0, 'green unstable auto-merge must not emit ci-failed alert')

    await f.waitTrainDone()
    assert.equal((await f.runWorker()).status, 0)
    assert.equal(f.sqlVal(`SELECT status FROM lease WHERE id='${lid1}';`), 'satisfied')
    assert.equal(f.sessionDeliveries.length, 1)
    assert.match(f.sessionDeliveries[0].text, /已满足/)

    // PR #1902: unstable with an actually failed required check -> never merges, sends ONE deduped alert naming the failed required check
    f.setPr(1902, {
      number: 1902,
      state: 'open',
      merged: false,
      merged_at: null,
      draft: false,
      mergeable: true,
      mergeable_state: 'unstable',
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'feat/unstable-red-req', sha: h2 },
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/1902',
    })
    assert.equal(
      (await f.runCli(
        ['register', '--resource', 'deploy:selfhost', '--mode', 'ride', '--pr', '1902', '--auto-merge', '--ticket', 'OCV5-1902'],
        { OC_SESSION_KEY: 'agent:main:webchat:dm:sess_am19b' },
      )).status,
      0,
    )
    const lid2 = f.sqlVal('SELECT id FROM pr_lease WHERE want_pr=1902;')
    f.setRequiredChecksStatus('failed\tgateway=completed/failure')
    assert.equal((await f.runWorker()).status, 0)
    assert.equal((await f.runWorker()).status, 0)
    assert.deepEqual(f.mergeCalls(), [`1901 ${h1} squash 1`], 'must not attempt merge when required check failed')
    assert.equal(f.sqlVal(`SELECT status FROM pr_lease WHERE id='${lid2}';`), 'waiting')
    assert.match(f.sqlVal(`SELECT last_error FROM pr_lease WHERE id='${lid2}';`), /^ci-failed:required-checks:gateway=completed\/failure/)
    const alerts19b = f.sessionDeliveries.filter((d) => d.sessionId === 'sess_am19b')
    assert.equal(alerts19b.length, 1)
    assert.match(alerts19b[0].text, /gateway=completed\/failure/)
  })

  test('20. Direct gh API verification of lease_verify_pr_required_checks_green (classic, rulesets, reruns, commit status, fail-closed) & 405 transient classification', async (t) => {
    const f = await createPrFixture(t)
    const sha = '7'.repeat(40)
    const mockDir = join(f.dir, 'gh-req-mock')
    mkdirSync(mockDir, { recursive: true })
    const fakeGh = join(f.dir, 'bin/fake-gh-req')
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == "api" ]] || { echo "unexpected cmd: $*" >&2; exit 2; }
ep="$2"
case "$ep" in
  *"/protection/required_status_checks")
    rc="$(cat ${q(join(mockDir, 'prot.rc'))} 2>/dev/null || echo 0)"
    if [[ "$rc" != "0" ]]; then
      cat ${q(join(mockDir, 'prot.err'))} >&2
      exit "$rc"
    fi
    cat ${q(join(mockDir, 'prot.json'))}
    ;;
  *"/rules/branches/"*)
    rc="$(cat ${q(join(mockDir, 'rules.rc'))} 2>/dev/null || echo 0)"
    if [[ "$rc" != "0" ]]; then
      cat ${q(join(mockDir, 'rules.err'))} >&2
      exit "$rc"
    fi
    cat ${q(join(mockDir, 'rules.json'))}
    ;;
  *"/check-runs"*)
    rc="$(cat ${q(join(mockDir, 'checks.rc'))} 2>/dev/null || echo 0)"
    if [[ "$rc" != "0" ]]; then
      cat ${q(join(mockDir, 'checks.err'))} >&2
      exit "$rc"
    fi
    cat ${q(join(mockDir, 'checks.json'))}
    ;;
  *"/status")
    echo "status-queried" >> ${q(join(mockDir, 'status.calls'))}
    cat ${q(join(mockDir, 'status.json'))}
    ;;
  *)
    echo "unexpected endpoint: $ep" >&2
    exit 2
    ;;
esac
`,
    )
    chmodSync(fakeGh, 0o755)

    const verify = async () => {
      const r = await execAsync(
        'bash',
        ['-lc', `source ${q(join(REPO_ROOT, 'scripts/v5-lease-lib.sh'))} && lease_verify_pr_required_checks_green 'feat/v5-aurora-rewrite' ${q(sha)}`],
        {
          ...f.workerEnv,
          OC_V5_LEASE_PR_REQUIRED_CHECKS_CMD: '',
          OC_V5_GH_BIN: fakeGh,
        },
      )
      assert.equal(r.status, 0, r.stderr)
      return r.stdout.trim()
    }

    const resetMocks = () => {
      for (const name of ['prot.rc', 'prot.err', 'rules.rc', 'rules.err', 'checks.rc', 'checks.err', 'status.calls']) {
        rmSync(join(mockDir, name), { force: true })
      }
      writeFileSync(join(mockDir, 'rules.json'), '[]')
      writeFileSync(join(mockDir, 'status.json'), '{"statuses":[]}')
    }

    // 20a. Classic protection: all required green (success + skipped + rerun-fixed), non-required web-react-browser cancelled -> green (no /status query needed)
    resetMocks()
    writeFileSync(
      join(mockDir, 'prot.json'),
      JSON.stringify({
        checks: [{ context: 'typecheck' }, { context: 'gateway' }, { context: 'web-react' }],
        contexts: ['typecheck', 'gateway', 'web-react'],
      }),
    )
    writeFileSync(
      join(mockDir, 'checks.json'),
      JSON.stringify({
        total_count: 5,
        check_runs: [
          { id: 100, name: 'gateway', status: 'completed', conclusion: 'failure' },
          { id: 200, name: 'gateway', status: 'completed', conclusion: 'success' },
          { id: 201, name: 'typecheck', status: 'completed', conclusion: 'success' },
          { id: 202, name: 'web-react', status: 'completed', conclusion: 'skipped' },
          { id: 203, name: 'web-react-browser', status: 'completed', conclusion: 'cancelled' },
        ],
      }),
    )
    assert.match(await verify(), /^green\t3\/3 passed/)
    assert.equal(existsSync(join(mockDir, 'status.calls')), false, 'must skip /status when all required checks are in check-runs')

    // 20b. A required check failed -> failed
    writeFileSync(
      join(mockDir, 'checks.json'),
      JSON.stringify({
        total_count: 3,
        check_runs: [
          { id: 201, name: 'typecheck', status: 'completed', conclusion: 'success' },
          { id: 202, name: 'gateway', status: 'completed', conclusion: 'cancelled' },
          { id: 203, name: 'web-react', status: 'completed', conclusion: 'success' },
        ],
      }),
    )
    assert.match(await verify(), /^failed\tgateway=completed\/cancelled/)

    // 20c. A required check in_progress -> pending
    writeFileSync(
      join(mockDir, 'checks.json'),
      JSON.stringify({
        total_count: 3,
        check_runs: [
          { id: 201, name: 'typecheck', status: 'completed', conclusion: 'success' },
          { id: 202, name: 'gateway', status: 'in_progress', conclusion: null },
          { id: 203, name: 'web-react', status: 'completed', conclusion: 'success' },
        ],
      }),
    )
    assert.match(await verify(), /^pending\tgateway=in_progress/)

    // 20d. Missing from check-runs, present & success in legacy /commits/<sha>/status -> green
    writeFileSync(
      join(mockDir, 'checks.json'),
      JSON.stringify({
        total_count: 2,
        check_runs: [
          { id: 201, name: 'typecheck', status: 'completed', conclusion: 'success' },
          { id: 202, name: 'gateway', status: 'completed', conclusion: 'success' },
        ],
      }),
    )
    writeFileSync(
      join(mockDir, 'status.json'),
      JSON.stringify({
        statuses: [{ context: 'web-react', state: 'success' }],
      }),
    )
    assert.match(await verify(), /^green\t3\/3 passed/)
    assert.equal(existsSync(join(mockDir, 'status.calls')), true)

    // 20e. Classic 404 -> falls back to Repository Rulesets
    resetMocks()
    writeFileSync(join(mockDir, 'prot.rc'), '1')
    writeFileSync(join(mockDir, 'prot.err'), 'gh: Branch not protected (HTTP 404)')
    writeFileSync(
      join(mockDir, 'rules.json'),
      JSON.stringify([
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [{ context: 'typecheck' }] },
        },
      ]),
    )
    writeFileSync(
      join(mockDir, 'checks.json'),
      JSON.stringify({
        total_count: 1,
        check_runs: [{ id: 301, name: 'typecheck', status: 'completed', conclusion: 'neutral' }],
      }),
    )
    assert.match(await verify(), /^green\t1\/1 passed/)

    // 20f. Classic 404 + empty rulesets -> unconfigured (fail-closed)
    writeFileSync(join(mockDir, 'rules.json'), '[]')
    assert.match(await verify(), /^unconfigured\tno-required-status-checks/)

    // 20g. Transient 503 on protection API -> pending (never misclassified as unconfigured)
    resetMocks()
    writeFileSync(join(mockDir, 'prot.rc'), '1')
    writeFileSync(join(mockDir, 'prot.err'), 'gh: HTTP 503: Service Unavailable')
    assert.match(await verify(), /^pending\tprotection-api-error:/)

    // 20h. lease_classify_pr_merge_error: HTTP 405 with required status check / base branch modified -> transient; generic 405 -> permanent
    const cls = async (msg: string) => {
      const r = await execAsync(
        'bash',
        ['-lc', `source ${q(join(REPO_ROOT, 'scripts/v5-lease-lib.sh'))} && lease_classify_pr_merge_error 1 ${q(msg)}`],
        f.workerEnv,
      )
      assert.equal(r.status, 0, r.stderr)
      return r.stdout.trim()
    }
    assert.equal(await cls('HTTP 405: Required status check "gateway" is expected.'), 'transient')
    assert.equal(await cls('HTTP 405: Base branch was modified. Review and try the merge again.'), 'transient')
    assert.equal(await cls('HTTP 405: Pull Request is not mergeable'), 'permanent')
  })

  test('21. OCV5-1729: idle worker tick short-circuits PR/governor/policy queries while waking immediately on new lease', async (t) => {
    const f = await createPrFixture(t)
    const govHit = join(f.dir, 'governor-mode.json')
    writeFileSync(govHit, JSON.stringify({ mode: 'emergency_stop', reason: 'should-not-read-when-idle' }))

    // 1) Completely idle DB: worker tick exits 0 without querying PR stub or emitting governor emergency_stop log,
    //    and initializes release_coverage_v1 even when optional release_incident_v1 table does not exist.
    const idleTick = await f.runWorker({
      OC_V5_GOVERNOR_MODE_FILE: govHit,
      OC_V5_SELFHOST_PREWARM: '0',
    })
    assert.equal(idleTick.status, 0, idleTick.stderr)
    assert.doesNotMatch(idleTick.stdout, /emergency_stop/)
    assert.equal(f.prCalls().length, 0)
    assert.equal(
      f.sqlVal("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='release_incident_v1';"),
      '0',
    )
    assert.equal(
      f.sqlVal("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='release_coverage_v1';"),
      '1',
    )

    // 2) Once a ride lease is registered, worker tick immediately wakes and settles when live catches up
    rmSync(govHit, { force: true })
    const c1 = f.pushCommit('c1-short-circuit')
    execFileSync('git', ['-C', f.repoWt, 'fetch', '-q', 'origin', 'feat/v5-aurora-rewrite'])
    const reg = await f.runCli([
      'register',
      '--resource',
      'deploy:selfhost',
      '--mode',
      'ride',
      '--sha',
      c1,
      '--ticket',
      'OCV5-1729',
    ])
    assert.equal(reg.status, 0, reg.stderr)
    assert.equal(f.sqlVal("SELECT status FROM lease WHERE ticket_ref='OCV5-1729';"), 'registered')

    f.setLive(c1)
    const activeTick = await f.runWorker({ OC_V5_SELFHOST_PREWARM: '0' })
    assert.equal(activeTick.status, 0, activeTick.stderr)
    const row = f.sqlVal("SELECT status FROM lease WHERE ticket_ref='OCV5-1729';")
    assert.equal(row, 'satisfied')

    // 3) Waiting PR >6h triggers expire_and_alert & delivers outbox alert even when lease table has 0 rows
    f.sqlVal('DELETE FROM outbox; DELETE FROM lease;')
    f.setPr(2999, {
      number: 2999,
      state: 'open',
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
      base: { ref: 'feat/v5-aurora-rewrite' },
      head: { ref: 'fix/ocv5-1729-pr', sha: 'e'.repeat(40) },
      auto_merge: null,
      draft: false,
      html_url: 'https://github.com/dream-star-end/smart-assistant/pull/2999',
    })
    const regPr = await f.runCli([
      'register',
      '--resource',
      'deploy:selfhost',
      '--mode',
      'ride',
      '--pr',
      '2999',
      '--ticket',
      'OCV5-17291',
      '--callback',
      'none',
    ])
    assert.equal(regPr.status, 0, regPr.stderr)
    f.sqlVal(
      [
        "UPDATE pr_lease SET created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-25200 seconds'),",
        "next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+3600 seconds') WHERE want_pr=2999;",
      ].join(' '),
    )
    assert.equal(f.sqlVal('SELECT COUNT(*) FROM lease;'), '0')
    const prAlertTick = await f.runWorker({ OC_V5_SELFHOST_PREWARM: '0' })
    assert.equal(prAlertTick.status, 0, prAlertTick.stderr)
    assert.equal(
      f.sqlVal("SELECT status FROM outbox WHERE kind='alert' AND target='OCV5-17291';"),
      'delivered',
    )

    // 4) Pending failed session callback >5m creates & delivers repair-pending ticket notice in the same tick
    f.sqlVal('DELETE FROM pr_lease; DELETE FROM outbox; DELETE FROM lease;')
    f.sqlVal(
      [
        'INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,ticket_ref,created_at,updated_at)',
        `VALUES('lease-fail-1729','deploy:selfhost','ride','failed','test','3','${'f'.repeat(40)}','OCV5-17292',`,
        "strftime('%Y-%m-%dT%H:%M:%SZ','now','-500 seconds'),strftime('%Y-%m-%dT%H:%M:%SZ','now','-400 seconds'));",
        'INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,attempts,next_attempt_at,deadline,created_at)',
        "VALUES('lease:lease-fail-1729:failed','lsc-fail-1729','lease-fail-1729','failed','session','sess-1729','failed','pending',3,",
        "strftime('%Y-%m-%dT%H:%M:%SZ','now','+600 seconds'),strftime('%Y-%m-%dT%H:%M:%SZ','now','+3600 seconds'),",
        "strftime('%Y-%m-%dT%H:%M:%SZ','now','-400 seconds'));",
      ].join(' '),
    )
    const repairTick = await f.runWorker({ OC_V5_SELFHOST_PREWARM: '0' })
    assert.equal(repairTick.status, 0, repairTick.stderr)
    assert.equal(
      f.sqlVal("SELECT status FROM outbox WHERE id='lease:lease-fail-1729:repair-pending';"),
      'delivered',
    )
  })
})
