import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { approved, draft, materialize, reviewCandidates, verifyBatch } from '../lib/v5-changelog.js'

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const queue = join(scripts, 'v5-release-queue.sh')
const supervisor = join(scripts, 'lib/deploy-v5/13-mutation-supervisor.sh')
const ticket = 'OCV5-9000'
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'v5-changelog-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const repo = join(home, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  const write = (rel: string, data: string) => {
    const path = join(repo, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  function commit() {
    git('add', '.')
    git('commit', '-qm', 'private subject OCV5-9000')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'fixture')
  git('config', 'user.email', 'test@example.test')
  write(
    'changelog.json',
    JSON.stringify({
      schemaVersion: 2,
      currentVersion: '1.0.0.1',
      releases: [
        { version: '1.0.0.1', title: '独立预览', channel: 'preview' },
        { version: '1.0.0.0', title: '旧版', channel: 'public' },
      ],
    }),
  )
  const base = commit()
  write('feature', 'present')
  const since = commit()
  function add(id: string, extra: object = {}) {
    write(
      `deploy/v5/changelog-candidates/${id}.json`,
      JSON.stringify({
        since,
        tag: 'feature',
        title: `变化 ${id}`,
        description: '打开后即可查看。',
        ...extra,
      }),
    )
  }
  const env = {
    ...process.env,
    PATH: `${home}:${process.env.PATH}`,
    OC_V5_RELEASE_QUEUE_REPO_ROOT: repo,
    OC_V5_RELEASE_QUEUE_LOCK: join(home, 'queue.lock'),
    OC_V5_RELEASE_QUEUE_DB: join(home, 'queue.db'),
    OC_V5_RELEASE_QUEUE_RUN_DIR: join(home, 'run'),
    PROOF: join(home, 'proof'),
    SCRIPT_DIR: scripts,
    REPO_ROOT: repo,
  }
  const rq = (args: string[], ok = true) => {
    const r = spawnSync('bash', [queue, ...args], { env, encoding: 'utf8' })
    assert.equal(r.status, ok ? 0 : 2, r.stdout + r.stderr)
    return ok ? r.stdout.trim() : r.stderr
  }
  return { home, repo, env, base, since, add, git, write, commit, rq }
}
function proof(plan: ReturnType<typeof draft>) {
  return {
    ticket: {
      id: 'abc',
      identifier: ticket,
      status: 'ready',
      approvedBy: 'user:default',
      approvedAt: 123,
      body: `本次商业发布范围与回滚方案\n\n${plan.message}`,
    },
    activity: [
      {
        ticketId: 'abc',
        actor: 'human',
        actorId: 'user:default',
        action: 'ticket_approved',
        fromValue: 'backlog',
        toValue: 'ready',
        field: 'status',
        createdAt: 124,
      },
    ],
  }
}

test('only pinned, attributed copy; no worktree, raw Git or preview text; no repeat or maintenance bump', (t) => {
  const f = fixture(t)
  assert.equal(draft(f.repo, f.base, f.since).entry, null)
  f.add('one', { tag: 'fix' })
  f.write('packages/web-react/public/tutorials/example.webp', 'fixture')
  f.add('two', { image: { src: '/tutorials/example.webp', alt: '功能示例' } })
  const sha = f.commit()
  f.add('three')
  const plan = draft(f.repo, f.base, sha)
  assert.deepEqual(plan.ids, ['two', 'one'])
  assert.equal(plan.entry?.version, '1.0.1.0')
  assert.match(plan.message, /功能示例/)
  assert.doesNotMatch(plan.message, /private subject|独立预览|three|OCV5-/)
  assert.equal(draft(f.repo, f.since, sha).entry, null)
  assert.deepEqual(draft(f.repo, sha, sha).ids, ['two', 'one'])
  assert.throws(() => draft(f.repo, sha, f.base))
  assert.equal(verifyBatch(f.repo, f.base, sha), '-')
})

test('review discovers unannotated changes but never publishes an inferred feature', (t) => {
  const f = fixture(t)
  f.write('packages/web-react/src/components/Panel.tsx', 'component')
  const revision = f.commit()
  f.write('packages/web-react/src/components/Panel.test.tsx', 'test only')
  const end = f.commit()
  assert.deepEqual(reviewCandidates(f.repo, f.base, end), [revision])
  assert.equal(draft(f.repo, f.base, end).entry, null)
})

test('unsafe media, internal text, undeclared fields and unrelated source never become draft', (t) => {
  const f = fixture(t)
  for (const fields of [
    { title: '内部 OCV5-9001' },
    { tip: 'http://localhost:8000' },
    { image: { src: '/tutorials/missing.webp', alt: '图片' } },
    { image: { src: '/tutorials/../../key', alt: '图片' } },
    { internal: 'secret' },
    { since: 'x' },
    { tag: 'chore' },
    { title: 'bad\ntext' },
  ]) {
    f.add('bad', fields)
    assert.throws(() => draft(f.repo, f.base, f.commit()))
  }
})

test('one human approval must cover the actual plan, immutable range, version and exact public text', (t) => {
  const f = fixture(t)
  f.add('one')
  const sha = f.commit()
  const plan = draft(f.repo, f.base, sha)
  for (const mutate of [
    (p: ReturnType<typeof proof>) => {
      p.activity[0]!.actor = 'agent'
    },
    (p: ReturnType<typeof proof>) => {
      p.ticket.body = p.ticket.body.replace('变化', '改动')
    },
    (p: ReturnType<typeof proof>) => {
      p.ticket.status = 'canceled'
    },
    (p: ReturnType<typeof proof>) => {
      p.activity = []
    },
    (p: ReturnType<typeof proof>) => {
      p.activity.push({ ...p.activity[0]!, action: 'field_updated' })
    },
  ]) {
    const p = proof(plan)
    mutate(p)
    assert.throws(() => approved(p, ticket, plan))
  }
  const log = materialize(plan, ticket)
  f.write('changelog.json', JSON.stringify(log))
  const pinned = f.commit()
  const verify = (id: string, d: ReturnType<typeof draft>) => approved(proof(plan), id, d)
  assert.equal(verifyBatch(f.repo, f.base, pinned, verify), plan.id)
  assert.equal(draft(f.repo, pinned, pinned).entry, null)
  assert.throws(() => verifyBatch(f.repo, f.since, pinned, verify))
  log.releases[0]!.title = '未确认'
  f.write('changelog.json', JSON.stringify(log))
  assert.throws(() => verifyBatch(f.repo, f.base, f.commit(), verify))
  f.git('checkout', '-q', pinned)
  f.write('feature', 'changed')
  assert.throws(() => verifyBatch(f.repo, f.base, f.commit(), verify))
})

test('queue: preview, require disposition, record hotfix deferral, carry over into a real approved-only patch', (t) => {
  const f = fixture(t)
  f.add('one')
  const sha = f.commit()
  const args = ['notes', '--base', f.base, '--sha', sha]
  const request = f.rq(args)
  assert.match(request, /变化 one/)
  const id = f.rq(['submit', '--task', 'window', '--branch', 'main', '--sha', sha])
  f.rq(['acquire', '--id', id, '--owner', 'ops'])
  const pin = ['pin', '--id', id, '--sha', sha, '--actor', 'ops']
  assert.match(f.rq(pin, false), /--notes-base/)
  assert.match(f.rq([...pin, '--notes-base', f.base], false), /待确认/)
  assert.match(f.rq([...pin, '--defer-notes', 'x'], false), /补记原因/)
  assert.match(f.rq(['pinned-sha', '--id', id], false), /尚未 pin/)
  assert.equal(f.rq([...pin, '--defer-notes', '紧急修复，下批补记']), sha)
  f.rq(['finish', '--id', id, '--result', 'deployed', '--actor', 'ops', '--reason', 'smoke'])
  assert.match(f.rq(['notes']), /变化 one/)
  const audit = execFileSync(
    'sqlite3',
    [f.env.OC_V5_RELEASE_QUEUE_DB, "select detail from release_queue_events where event='pinned'"],
    { encoding: 'utf8' },
  )
  assert.equal(audit.trim(), `canonical_sha=${sha} notes-deferred=紧急修复，下批补记`)
  // Exercise the real task-host adapter with a hermetic transport, no live board.
  const cli = join(f.home, 'docker')
  writeFileSync(
    cli,
    [
      '#!/bin/bash',
      'if [[ "$1" == inspect ]]; then echo true; exit; fi',
      'case " $* " in',
      '  *" ticket get "*" --with-activity "*) cat "$PROOF" ;;',
      '  *" ticket create "*) printf "%s" "${!#}" > "$PROOF.request"; echo \'{"ticket":{"identifier":"OCV5-9000","status":"backlog"}}\' ;;',
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const plan = draft(f.repo, sha, sha)
  writeFileSync(join(f.home, 'plan'), '本次商业发布范围与回滚方案')
  assert.match(f.rq(['notes', '--request', join(f.home, 'plan')]), /OCV5-9000/)
  const p = proof(plan)
  assert.equal(readFileSync(`${f.env.PROOF}.request`, 'utf8'), p.ticket.body)
  writeFileSync(f.env.PROOF, JSON.stringify({ ...p, activity: [] }))
  f.rq(['notes', '--apply', ticket], false)
  assert.equal(f.git('status', '--porcelain'), '')
  writeFileSync(f.env.PROOF, JSON.stringify(p))
  f.rq(['notes', '--apply', ticket])
  assert.equal(f.git('diff', '--name-only'), 'changelog.json')
  const target = f.commit()
  const id2 = f.rq(['submit', '--task', 'next', '--branch', 'main', '--sha', target])
  f.rq(['acquire', '--id', id2, '--owner', 'ops'])
  assert.equal(f.rq(['pin', '--id', id2, '--actor', 'ops', '--sha', target]), target)
  const preflight = spawnSync(
    'bash',
    [
      '-ec',
      [
        'source "$1"',
        'DRY=0; MODE=deploy; CAPTURED_RELEASE_SOURCE="$2"',
        'resolve_release_source_commit() { echo "$TARGET"; }',
        'changelog_preflight',
        'echo "$CHANGELOG_BATCH_ID"',
      ].join('\n'),
      '--',
      supervisor,
      sha,
    ],
    { env: { ...f.env, TARGET: target }, encoding: 'utf8' },
  )
  assert.equal(preflight.status, 0, preflight.stderr)
  assert.equal(preflight.stdout.trim(), plan.id)
})

test('no publication on failed validation, dry runs, canary or prewarm; finalized, dist, rollback and ordinary success only', () => {
  for (const lane of ['deploy', 'dist', 'canary', 'finalize', 'rollback', 'promote']) {
    for (const fail of [false, true]) {
      const result = spawnSync(
        'bash',
        [
          '-ec',
          [
            'source "$1"',
            'MODE="$2"',
            'real() { echo start; if [[ "$3" == fail ]]; then return 17; fi; echo verified; }',
            'for op in deploy deploy_dist canary finalize rollback promote; do eval "$op() { real a b $3; }"; done',
            'commercial_policy_enabled(){ return 1; }; DEPLOY_STAGE=',
            'changelog_after_success(){ echo "publish $1"; }',
            'run_selected_mode "$MODE"',
          ].join('\n'),
          '--',
          supervisor,
          lane,
          fail ? 'fail' : 'pass',
        ],
        { encoding: 'utf8' },
      )
      assert.equal(result.status, fail ? 17 : 0, result.stderr)
      const visible = ['deploy', 'dist', 'finalize', 'rollback'].includes(lane)
      assert.equal(
        result.stdout,
        fail ? 'start\n' : `start\nverified\n${visible ? `publish ${lane}\n` : ''}`,
      )
    }
  }
})

test('publisher requires stable state, matching slot, queue pin and live owner before receipt transport', () => {
  const target = 'a'.repeat(40)
  const id = 'd'.repeat(64)
  for (const mode of ['ok', 'dry', 'stale', 'wrong-slot', 'wrong-pin', 'lease-lost', 'unmanaged']) {
    const result = spawnSync(
      'bash',
      [
        '-ec',
        [
          'source "$1"',
          'DRY=0; RELEASES_ROOT=/releases; KL_HOST=fixture; MUTATION_DEPLOY_ID=op; PRODUCTION_MUTATION_LOCK=/lock; MUTATION_ADMISSION_NONCE=n',
          'CHANGELOG_TARGET=$3; CHANGELOG_BATCH_ID=$4; EXPECTED=$3; SCRIPT_DIR=$5',
          'DS_phase=stable; DS_active_slot=A; DS_active_release=/releases/rel-aaaaaaaaa-20261220-033000; DS_candidate_release=',
          'LIVE_PATH=$DS_active_release; OWNER=alive',
          'case "$2" in dry) DRY=1 ;; stale) DS_phase=canary ;; wrong-slot) LIVE_PATH=wrong ;; wrong-pin) EXPECTED=other ;; lease-lost) OWNER=lost ;; unmanaged) CHANGELOG_BATCH_ID= ;; esac',
          'resolve_release_source_commit(){ echo "$EXPECTED"; }; assert_mutation_lease_alive(){ [[ "$OWNER" == alive ]]; }',
          'ds_load(){ :; }; bg_current_release(){ echo "$LIVE_PATH"; }; slot_src(){ echo "$1"; }',
          'ssh(){ [[ "$1" == fixture && "$2" == python3 && "$5" == "$LIVE_PATH" && "$9" == "$EXPECTED" && "${10}" == "$CHANGELOG_BATCH_ID" ]] || return 1; cat >/dev/null; echo transport; }',
          'changelog_after_success finalize',
        ].join('\n'),
        '--',
        supervisor,
        mode,
        target,
        id,
        scripts,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(
      result.status,
      mode === 'lease-lost' ? 86 : ['ok', 'dry', 'unmanaged'].includes(mode) ? 0 : 1,
      mode + result.stderr,
    )
    assert.equal(result.stdout, mode === 'ok' ? 'transport\n' : '')
  }
})
