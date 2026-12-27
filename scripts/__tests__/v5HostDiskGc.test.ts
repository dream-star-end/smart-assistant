import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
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
const releaseLocks = ['deploy.lock', 'prepare.lock', 'deploy.lock.prewarm']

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
  for (const lock of releaseLocks) writeFileSync(path.join(runDir, lock), '')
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
  execFileSync('python3', ['-c', `import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript("CREATE TABLE train(resource TEXT,status TEXT); CREATE TABLE lease(resource TEXT,status TEXT);")
`, leaseDb])
  utimesSync(leaseDb, oldTime, oldTime)

  const staleTmp = path.join(optDir, 'tmp/old.log')
  writeFileSync(staleTmp, 'old-log')
  utimesSync(staleTmp, oldTime, oldTime)

  const dockerLog = path.join(base, 'docker.log')
  const mockDocker = path.join(binDir, 'docker')
  const scanHook = path.join(base, 'scan-hook')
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
    if [[ -f "${scanHook}" ]]; then
      mv "${scanHook}" "${scanHook}.started"
      bash -eu "${scanHook}.started"
    fi
    printf 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3\topenclaude/openclaude-runtime:v5-cli-cc2337\t2026-12-07 07:34:46 +0000 UTC\t18.6GB\n'
    printf 'sha256:57aa2645832f0000000000000000000000000000000000000000000000000000\topenclaude/openclaude-runtime:v5-cli-cc2332\t2026-11-26 09:20:13 +0000 UTC\t14.9GB\n'
    ;;
  rmi|builder)
    for lock in ${releaseLocks.join(' ')}; do
      rc=0
      flock -sn -E 77 "${runDir}/$lock" true || rc=$?
      [[ "$rc" == 77 ]] || exit 91
    done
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
    runDir,
    binDir,
    registryFile,
    scanHook,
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

type Sandbox = ReturnType<typeof makeSandbox>

function apply(sb: Sandbox, lock?: string) {
  const command = ['bash', gcScript, '--apply']
  if (lock) command.unshift('flock', '-n', lock)
  return spawnSync(command[0]!, command.slice(1), { encoding: 'utf8', env: sb.env, timeout: 30_000 })
}

function assertSkipped(sb: Sandbox, result: ReturnType<typeof apply>) {
  assert.equal(result.status, 75, `${result.error ?? ''} ${result.stderr}`)
  for (const target of [sb.retiredWt, sb.staleCache, sb.staleTmp]) assert.ok(existsSync(target), target)
  if (existsSync(sb.dockerLog)) assert.doesNotMatch(readFileSync(sb.dockerLog, 'utf8'), /^(rmi|builder) /m)
}

describe('v5-host-disk-gc.sh', () => {
  test('passes bash -n syntax check', () => {
    execFileSync('bash', ['-n', gcScript])
  })

  for (const lock of releaseLocks) {
    test(`busy or absent ${lock} fails closed without recreating the lock`, (t) => {
      const sb = makeSandbox()
      t.after(() => rmSync(sb.base, { recursive: true, force: true }))
      const file = path.join(sb.runDir, lock)
      assertSkipped(sb, apply(sb, file))
      rmSync(file)
      assertSkipped(sb, apply(sb))
      assert.equal(existsSync(file), false)
    })
  }

  test('paused image discovery leaves release locks free but blocks a second apply', (t) => {
    const sb = makeSandbox()
    t.after(() => rmSync(sb.base, { recursive: true, force: true }))
    // Docker cannot return until both probes finish. The scan hook runs once.
    const marker = path.join(sb.base, 'nested-status')
    writeFileSync(sb.scanHook, `
      for lock in ${releaseLocks.join(' ')}; do flock -n "${sb.runDir}/$lock" true; done
      rc=0
      timeout 10 bash "${gcScript}" --apply >/dev/null || rc=$?
      echo "$rc" > "${marker}"`)
    const result = apply(sb)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(marker, 'utf8').trim(), '75')
    const log = readFileSync(sb.dockerLog, 'utf8')
    assert.match(log, /^rmi /m)
    assert.match(log, /^builder prune /m)
  })

  for (const drift of ['survivor', 'registry', 'train', 'lease']) {
    test(`stale plan: ${drift} changed during image discovery`, (t) => {
      const sb = makeSandbox()
      t.after(() => rmSync(sb.base, { recursive: true, force: true }))
      const marker = path.join(sb.base, 'changed')
      const mutation = drift === 'survivor' ? `echo phase=verifying > "${sb.stateFile}"`
        : drift === 'registry' ? `sed -i 's/"retired"/"active"/' "${sb.registryFile}"`
        : `python3 - "${sb.leaseDb}" <<'PY'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO ${drift} VALUES ('deploy:selfhost','${drift === 'train' ? 'running' : 'granted'}')")
PY`
      writeFileSync(sb.scanHook, `${mutation}\ntouch "${marker}"\n`)
      assertSkipped(sb, apply(sb))
      assert.ok(existsSync(marker), 'must reach the scan, not fail an earlier gate')
    })
  }

  test('a release completed mid-scan or a replaced lock invalidates the original plan', (t) => {
    for (const file of ['cutover-survivor.state', 'deploy.lock']) {
      const sb = makeSandbox()
      t.after(() => rmSync(sb.base, { recursive: true, force: true }))
      const control = path.join(sb.runDir, file)
      writeFileSync(sb.scanHook, `cp "${control}" "${control}.new"; mv "${control}.new" "${control}"`)
      assertSkipped(sb, apply(sb))
      assert.ok(existsSync(`${sb.scanHook}.started`))
    }
  })

  test('a recycled or vanished candidate between selection and commit skips only that entry while sweeping unchanged items', (t) => {
    const sb = makeSandbox()
    t.after(() => rmSync(sb.base, { recursive: true, force: true }))
    // du is called after find selected this exact inode.
    const du = execFileSync('which', ['du'], { encoding: 'utf8' }).trim()
    sb.env.PATH = `${sb.binDir}:${process.env.PATH}`
    writeFileSync(path.join(sb.binDir, 'du'), `#!/bin/bash
      if [[ "$*" == *"${sb.staleCache}"* ]]; then
        mv "${sb.staleCache}" "${sb.base}/saved"
        echo replacement > "${sb.staleCache}"
      fi
      exec "${du}" "$@"
    `, { mode: 0o755 })
    const result = apply(sb)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /skipped candidate \(candidate changed\)/)
    assert.equal(readFileSync(sb.staleCache, 'utf8').trim(), 'replacement', 'replaced candidate must be preserved')
    assert.equal(existsSync(sb.retiredWt), false, 'unchanged safe candidates must still be cleaned')
    assert.match(readFileSync(sb.dockerLog, 'utf8'), /^rmi /m, 'docker sweep must still run')

    // Disappeared candidate is also skipped without cancelling the sweep, while protected ancestors still fail closed.
    const sb2 = makeSandbox()
    t.after(() => rmSync(sb2.base, { recursive: true, force: true }))
    sb2.env.PATH = `${sb2.binDir}:${process.env.PATH}`
    writeFileSync(path.join(sb2.binDir, 'du'), `#!/bin/bash
      if [[ "$*" == *"${sb2.staleCache}"* ]]; then
        rm -f "${sb2.staleCache}"
      fi
      exec "${du}" "$@"
    `, { mode: 0o755 })
    const res2 = apply(sb2)
    assert.equal(res2.status, 0, res2.stderr)
    assert.match(res2.stderr, /skipped candidate \(disappeared\)/)
    assert.equal(existsSync(sb2.retiredWt), false, 'unchanged candidates must still be cleaned when one vanished')

    // Direct unit check on verify_candidates: protected parent still raises Skip (fail-closed).
    execFileSync('python3', ['-IB', '-c', `
import pathlib, runpy, sys, tempfile
guard = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as td:
    p = pathlib.Path(td)
    protected = p / 'protected.nul'
    plan = p / 'candidates.nul'
    target = p / 'live' / 'child'
    target.mkdir(parents=True)
    protected.write_bytes(str(target).encode() + b'\\0')
    st = (p / 'live').lstat()
    stamp = f'{st.st_dev}:{st.st_ino}:{st.st_mtime_ns // 10**9}.{st.st_mtime_ns % 10**9:09d}:{st.st_ctime_ns // 10**9}.{st.st_ctime_ns % 10**9:09d}:{st.st_size}'.encode()
    plan.write_bytes(stamp + b'\\0' + str(p / 'live').encode() + b'\\0')
    try:
        guard['verify_candidates'](plan, protected, p / 'skipped.nul')
    except guard['Skip']:
        sys.exit(0)
    raise AssertionError('protected ancestor must fail closed with Skip')
`, path.join(root, 'scripts/lib/v5_disk_gc_guard.py')])
  })

  test('tsx sweep batches busy checks and only removes eligible cache files', (t) => {
    const sb = makeSandbox()
    t.after(() => rmSync(sb.base, { recursive: true, force: true }))
    const dir = path.join(sb.base, 'tsx-0')
    mkdirSync(dir, { mode: 0o700 })
    sb.env.OC_DISK_GC_TSX_TMP_DIR = dir
    sb.env.PATH = `${sb.binDir}:${process.env.PATH}`
    const log = path.join(sb.base, 'fuser.log')
    writeFileSync(path.join(sb.binDir, 'fuser'), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 })
    const cache = (i: number) => path.join(dir, '17981-' + i.toString(16).padStart(40, '0'))
    const old = new Date('2000-01-01')
    const expired = Array.from({ length: 32 }, (_, i) => cache(i))
    const busy = cache(32), hard = cache(33), soft = cache(34), folder = cache(35), fresh = cache(36)
    const other = path.join(dir, 'not-a-cache')
    for (const file of [...expired, busy, hard, other]) {
      writeFileSync(file, 'entry')
      utimesSync(file, old, old)
    }
    writeFileSync(fresh, 'fresh')
    const now = new Date(Math.max(Date.now(), Number(sb.env.OC_DISK_GC_NOW_EPOCH) * 1000))
    utimesSync(fresh, now, now)
    linkSync(hard, path.join(sb.base, 'second-link'))
    symlinkSync(other, soft)
    mkdirSync(folder)
    utimesSync(folder, old, old)
    const fd = openSync(busy, 'r')
    t.after(() => closeSync(fd))
    const result = apply(sb)
    assert.equal(result.status, 0, result.stderr)
    // Non-root hosted runners cannot read other users' /proc. That case
    // must retain the entire batch. Also exercise the positive path below
    // with a deterministic process view, independent of the runner's UID.
    const hidden = result.stderr.includes('TSX retained: incomplete process visibility')
    if (hidden) assert.notEqual(process.getuid?.(), 0, 'host GC must have full process visibility')
    for (const file of expired) assert.equal(existsSync(file), hidden, file)
    for (const file of [busy, hard, soft, folder, fresh, other]) assert.ok(existsSync(file), file)
    assert.equal(existsSync(log), false, 'no per-path fuser probes')
    const leaf = cache(100)
    writeFileSync(leaf, 'eligible')
    utimesSync(leaf, old, old)
    execFileSync('python3', ['-IB', '-c', `
import os, runpy, sys
from unittest.mock import patch
main = runpy.run_path(sys.argv[1])['main']
root, plan, protected, busy = sys.argv[2:]
open(protected, 'wb').close()
real_listdir = os.listdir
real_readlink = os.readlink
def listdir_with_foreign(p):
    if p == '/proc':
        return ['999999', str(os.getpid())]
    if p == '/proc/999999/fd':
        raise PermissionError(13, 'Permission denied', p)
    return real_listdir(p)
def readlink_with_foreign(p):
    if p.startswith('/proc/999999/'):
        raise PermissionError(13, 'Permission denied', p)
    return real_readlink(p)
with open(busy, 'rb'), patch('os.listdir', listdir_with_foreign), patch('os.readlink', readlink_with_foreign):
    main('plan', root, '360', plan, protected)
    main('apply', root, '360', plan, protected)
`, path.join(root, 'scripts/lib/v5_disk_gc_tsx.py'), dir, path.join(sb.base, 'plan'), path.join(sb.base, 'protected'), busy])
    assert.equal(existsSync(leaf), false, 'unreadable foreign PID must be skipped instead of aborting the batch')
    assert.ok(existsSync(busy), 'busy file held by readable PID must still be protected')

    // If /proc root itself cannot be listed, bail out safely and retain candidates.
    const leaf2 = cache(101)
    writeFileSync(leaf2, 'retain-on-unreadable-proc-root')
    utimesSync(leaf2, old, old)
    execFileSync('python3', ['-IB', '-c', `
import os, runpy, sys
from unittest.mock import patch
main = runpy.run_path(sys.argv[1])['main']
root, plan, protected = sys.argv[2:]
open(protected, 'wb').close()
real_listdir = os.listdir
def deny_proc_root(p):
    if p == '/proc':
        raise PermissionError(13, 'Permission denied', p)
    return real_listdir(p)
with patch('os.listdir', deny_proc_root):
    main('plan', root, '360', plan, protected)
    main('apply', root, '360', plan, protected)
`, path.join(root, 'scripts/lib/v5_disk_gc_tsx.py'), dir, path.join(sb.base, 'plan-proc-denied'), path.join(sb.base, 'protected')])
    assert.ok(existsSync(leaf2), 'unreadable /proc root must retain all TSX files')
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
