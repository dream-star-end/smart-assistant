import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const cli = fileURLToPath(new URL('../v5-commercial-candidate-plan.mjs', import.meta.url))
const trunk = 'refs/remotes/origin/feat/v5-aurora-rewrite'
const initial = '0123_initial'
const expand = '20261215070000_desktop_fleet_expand'
const contract = '20261215095530_desktop_fleet_contract'
const migrations = 'packages/commercial/src/db/migrations/'
const writer = 'packages/commercial/src/agent/subscriptions.ts'
const oldWrite = "ON CONFLICT (user_id, runtime_channel, runtime_kind) WHERE state='active' DO UPDATE SET"
const newWrite = oldWrite.replace(' DO UPDATE', " AND runtime_kind='docker' DO UPDATE")

// Local scratch object store only: never inherit an enclosing repository's
// index, object store, credentials, hooks or branch; remove it with the test.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'commercial-candidate-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'fixture',
    GIT_COMMITTER_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  const put = (file, value) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), value)
  }
  const save = (...parents) => {
    git('add', '.')
    const sha = git('commit-tree', git('write-tree'), '-m', 'candidate', ...parents.flatMap(p => ['-p', p]))
    git('update-ref', trunk, sha)
    return sha
  }
  const meta = ids => put('deploy/v5/release-metadata.json',
    JSON.stringify({ minimumRequiredMigration: initial, requiredMigrations: ids }))
  function run(pins, state, more = [], repo = cwd) {
    const argv = [cli, '--active', pins.active, '--egress', pins.egress, '--target', pins.target, ...more]
    if (state !== undefined) argv.push('--snapshot')
    const result = spawnSync(process.execPath, argv, { cwd: repo, env, encoding: 'utf8', input: JSON.stringify(state) })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout + result.stderr, /secret-sentinel/)
    if (result.status === 1) return { status: 1, blocked: true }
    assert.ok([0, 2].includes(result.status), result.stderr)
    const plan = JSON.parse(result.stdout)
    assert.equal(plan.authorizesDeployment, false)
    assert.equal(plan.blocked, result.status === 2)
    return { status: result.status, ...plan }
  }
  put('scripts/lib/deploy-v5/11-p3-cohort-helpers.sh',
    "EGRESS_SURFACE_PATHSPECS=(\n 'packages/commercial/src/egress'\n ':(exclude,glob)**/*.test.ts'\n)\n")
  put(migrations + initial + '.sql', 'SELECT 1;')
  put(writer, oldWrite)
  meta([initial])
  const base = save(save())
  put('packages/commercial/src/egress/meter.ts', 'export const rate = 1')
  const active = save(base)
  put('packages/web-react/src/page.tsx', 'export const view = 1')
  put('packages/commercial/src/egress/deleted.test.ts', 'export const testChange = 1')
  const target = save(active)
  const pins = { active, target, egress: base }
  const at = new Date().toISOString()
  const state = { ...pins, at, phase: 'stable', candidate: null, rollback: base, rollbackVerified: true,
    backup: { result: 'ok', at, bytes: 2 ** 30, gdriveFull: 0, r2PgCore: 0, r2Files: 0 },
    runtime: { currentDigest: 'a'.repeat(64), targetDigest: 'b'.repeat(64), dualSlot: true },
    disk: { requiredBytes: 2 ** 30, freeBytes: 32 * 2 ** 30 }, applied: [initial], ignored: 'secret-sentinel' }
  return { cwd, git, put, meta, save, run, pins, state, base, active, target }
}

test('ordinary preparation compares the actual egress source, excludes tests and observes runtime drift', t => {
  const { pins, state, run, active } = fixture(t)
  const plan = run(pins, state)
  assert.equal(plan.status, 0)
  assert.equal(plan.kind, 'ordinary')
  assert.equal(plan.egressFiles, 1)
  assert.ok(plan.surfaces.includes('web'))
  assert.ok(plan.prepare.includes('joint-egress'))
  assert.ok(plan.prepare.includes('verify-runtime-manifest-and-stage-inactive-slot'))
  const synced = run({ ...pins, egress: active }, { ...state, egress: active })
  assert.equal(synced.egressFiles, 0)
  assert.ok(!synced.prepare.includes('joint-egress'))
})

test('missing, stale, future or mismatched observations and insufficient backup headroom block', t => {
  const { pins, state, run } = fixture(t)
  assert.ok(run(pins).blockers.includes('snapshot-required'))
  for (const [change, reason] of [
    [{ phase: 'canary' }, 'not-stable'], [{ candidate: 'unknown' }, 'not-stable'],
    [{ active: state.egress }, 'snapshot-source-mismatch'],
    [{ at: new Date(Date.now() - 11 * 60_000).toISOString() }, 'snapshot-stale-or-invalid'],
    [{ backup: { ...state.backup, at: new Date(Date.now() - 31 * 3_600_000).toISOString() } }, 'backup-stale-or-invalid'],
    [{ backup: { ...state.backup, at: '2999-01-01T00:00:00Z' } }, 'backup-stale-or-invalid'],
    [{ backup: { ...state.backup, r2Files: 1 } }, 'backup-not-verified'],
    [{ disk: { freeBytes: 12 * 2 ** 30, requiredBytes: 2 ** 30 } }, 'disk-insufficient-or-unknown'],
    [{ rollback: state.target }, 'rollback-not-verified'], [{ rollbackVerified: 'true' }, 'rollback-not-verified'],
    [{ applied: [initial, initial] }, 'ledger-missing-or-invalid'],
    [{ runtime: { ...state.runtime, targetDigest: undefined } }, 'runtime-digest-required'],
    [{ runtime: { ...state.runtime, dualSlot: false } }, 'dual-slot-proof-required'],
  ]) {
    const result = run(pins, { ...state, ...change })
    assert.equal(result.status, 2, reason)
    assert.ok(result.blockers.includes(reason), reason)
  }
})

test('rejects abbreviated histories, release overrides, stale tips, side branches and replacement refs', t => {
  const { git, pins, state, run, put, active, target, save } = fixture(t)
  assert.equal(run({ ...pins, active: active.slice(0, 10) }, state).status, 1)
  assert.equal(run(pins, state, ['--allow-unverified-ci']).status, 1)
  put('packages/commercial/src/billing/new.ts', 'export const newCode = 1')
  const side = save(active)
  const merged = save(target, side)
  assert.equal(run({ ...pins, active: side, target: merged }).status, 1)
  assert.ok(run(pins, state).blockers.includes('trunk-advanced-recompute-before-pin'))
  const result = run({ ...pins, target: merged }, { ...state, target: merged })
  assert.equal(result.kind, 'manual-review')
  assert.ok(result.blockers.includes('protected-surface-review'))
  git('replace', merged, target)
  assert.equal(run({ ...pins, target: merged }, { ...state, target: merged }).status, 1)
})

test('shallow clones require all four source intervals back to the trusted tip', t => {
  const { cwd, git, pins, state, run, active, target } = fixture(t)
  const branch = 'feat/v5-aurora-rewrite'
  git('update-ref', 'refs/heads/' + branch, target)
  const shallow = depth => {
    const dir = join(cwd, 'clone-' + depth)
    git('clone', '-q', '--no-checkout', '--depth=' + depth, '--branch=' + branch, pathToFileURL(cwd).href, dir)
    assert.equal(git('-C', dir, 'rev-parse', '--is-shallow-repository'), 'true')
    return (p, s) => run(p, s, [], dir)
  }
  assert.equal(shallow(3)(pins, state).status, 0)
  const truncated = shallow(2)
  assert.equal(truncated(pins, state).status, 1) // egress before boundary
  assert.equal(truncated({ ...pins, egress: active }, { ...state, egress: active }).status, 1) // rollback only
  assert.equal(shallow(1)({ ...pins, egress: target }, { ...state, egress: target, rollback: active }).status, 1)
})

test('grafts or a missing intermediate commit cannot attest a source range', t => {
  const { cwd, pins, state, run, active, target, base, put } = fixture(t)
  put('.git/info/grafts', target + ' ' + base + '\n')
  assert.equal(run({ ...pins, active: base }, { ...state, active: base }).status, 1)
  rmSync(join(cwd, '.git/info/grafts'))
  rmSync(join(cwd, '.git/objects', active.slice(0, 2), active.slice(2)))
  assert.equal(run({ ...pins, active: base }, { ...state, active: base }).status, 1)
})

test('Expand/Contract cannot cross old master, unsafe rollbacks, ledger gaps or stale writers', t => {
  const { put, meta, run, active, save, target, state } = fixture(t)
  put(migrations + expand + '.sql', 'CREATE UNIQUE INDEX something ON example(id);')
  meta([initial, expand])
  const staleWriter = save(target)
  put(writer, newWrite)
  const bridge = save(staleWriter)
  put(migrations + contract + '.sql', 'DROP INDEX old_unique;')
  meta([initial, expand, contract])
  const release = save(bridge)
  const plan = (current, rollback, applied) => {
    const pins = { target: release, active: current, egress: active }
    return run(pins, { ...state, ...pins, applied, rollback })
  }
  const full = [initial, expand, contract]
  const crossing = plan(target, active, [initial])
  assert.equal(crossing.kind, 'bridge-required')
  assert.deepEqual(crossing.migration.pending, [expand, contract])
  assert.ok(crossing.blockers.includes('bridge-source-not-attested'))
  assert.ok(plan(staleWriter, active, full).blockers.includes('incompatible-with-contracted-db'))
  assert.equal(plan(bridge, staleWriter, [initial, expand]).kind, 'bridge-required')
  const unknown = run({ active: bridge, egress: active, target: release })
  assert.equal(unknown.kind, 'manual-review')
  assert.ok(unknown.blockers.includes('rollback-not-verified'))
  assert.equal(unknown.migration.rollbackCompatible, null)
  assert.equal(plan(bridge, bridge, [initial, expand]).kind, 'manual-review')
  assert.equal(plan(bridge, bridge, full).kind, 'manual-review')
})

test('modified historical SQL or omitted mandatory metadata never passes', t => {
  const { put, run, meta, save, target, pins, state } = fixture(t)
  put(migrations + initial + '.sql', 'SELECT 42;')
  const changed = save(target)
  const r = run({ ...pins, target: changed }, { ...state, target: changed })
  assert.ok(r.blockers.includes('migration-history-changed'))
  meta([])
  const broken = save(changed)
  assert.equal(run({ ...pins, target: broken }).status, 1)
})
