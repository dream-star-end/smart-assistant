// Operator-side preparation only. Run in a trusted checkout AFTER fetching the
// protected branch. No fetch, shell evaluation, credentials, queue writes or DDL.
// A successful plan is neither a CI receipt nor authority to deploy or migrate.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TRUNK = 'refs/remotes/origin/feat/v5-aurora-rewrite'
const MIG = 'packages/commercial/src/db/migrations'
const EXPAND = '20261215070000_desktop_fleet_expand'
const CONTRACT = '20261215095530_desktop_fleet_contract'
const SHA = /^[0-9a-f]{40}$/
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const limits = { snapshotMinutes: 10, backupHours: 30, reserveGiB: 10 }
const options = {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
}
function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], options)
}
function requireFact(ok) {
  if (!ok) throw new Error('invalid candidate data')
}
function parse(args) {
  const values = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    requireFact(['--active', '--egress', '--target', '--snapshot'].includes(key))
    const name = key.slice(2)
    requireFact(!Object.hasOwn(values, name))
    values[name] = key === '--snapshot' ? true : args[++i]
  }
  for (const key of ['active', 'egress', 'target']) requireFact(SHA.test(values[key]))
  return values
}
const blob = (sha, file) => git('cat-file', 'blob', sha + ':' + file)
const diff = (base, target, paths = []) => git('diff', '--no-ext-diff', '--no-textconv',
  '--no-renames', '--name-only', '-z', base, target, '--', ...paths).split('\0').filter(Boolean)

function catalog(sha) {
  const metadata = JSON.parse(blob(sha, 'deploy/v5/release-metadata.json'))
  const files = new Map()
  const entries = git('ls-tree', '-z', sha + ':' + MIG).split('\0')
  for (const entry of entries) {
    if (!entry.endsWith('.sql')) continue
    const m = /^100644 blob ([0-9a-f]{40})\t((?:[0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*)\.sql$/.exec(entry)
    requireFact(m && !files.has(m[2]))
    files.set(m[2], m[1])
  }
  const min = metadata.minimumRequiredMigration
  const ids = [...files.keys()].sort()
  const required = ids.filter(id => id >= min)
  requireFact(files.has(min) && JSON.stringify(required) === JSON.stringify(metadata.requiredMigrations))
  return { files, min, ids, required }
}

// Read the actual pinned egress pathspecs as literal data, not shell code.
// A change in declaration format must not silently classify egress as clean.
function egressSpecs(sha) {
  const src = blob(sha, 'scripts/lib/deploy-v5/11-p3-cohort-helpers.sh')
  const start = src.indexOf('EGRESS_SURFACE_PATHSPECS=(\n')
  const end = src.indexOf('\n)', start)
  requireFact(start >= 0 && end > start)
  const rows = src.slice(src.indexOf('\n', start) + 1, end).split('\n')
  const specs = rows.map(line => {
    const parsed = /^\s*'([^']+)'\s*$/.exec(line)
    requireFact(parsed && /^(packages\/commercial\/src\/|:\(exclude,glob\))/.test(parsed[1]))
    return parsed[1]
  })
  requireFact(specs.includes('packages/commercial/src/egress'))
  return specs
}

function dockerOnly(sha, db) {
  if (!db.files.has(EXPAND)) return false
  const code = blob(sha, 'packages/commercial/src/agent/subscriptions.ts')
  const writers = code.match(/ON\s+CONFLICT\s*\(\s*user_id\s*,\s*runtime_channel\s*,\s*runtime_kind\s*\)\s*WHERE[^;]+?DO\s+UPDATE/gi)
  return Boolean(writers?.length && writers.every(writer =>
    /\bWHERE\s+state\s*=\s*'active'\s+AND\s+runtime_kind\s*=\s*'docker'\s+DO\s+UPDATE$/i.test(writer)))
}

// Reuse the installed check, never evaluate a helper from an untrusted Git blob.
// It only attests the pinned source. The deploy lane still must verify the live
// ledger, index definitions, strong markers, CI and queue independently.
function bridgeSource(target, db) {
  try {
    const helper = fileURLToPath(new URL('./lib/v5-desktop-fleet-bridge.mjs', import.meta.url))
    const receipt = execFileSync(process.execPath, [helper, target, db.required.join(',')], options)
    return receipt === db.ids.filter(id => id !== CONTRACT).join(',')
  } catch {
    return false
  }
}

function classify(files, egressChanged, runtimeChanged) {
  const surfaces = new Set()
  const match = pattern => files.some(f => pattern.test(f))
  if (match(/^packages\/commercial\//)) surfaces.add('master')
  if (match(/^packages\/web-react\/|\/(?:i18n|locales?)\//)) surfaces.add('web')
  if (match(/\/agent-sandbox\/platform-runtime\//)) surfaces.add('platform-bundle')
  if (runtimeChanged || match(/^packages\/(?:gateway|cli|channels|storage|kernel|mcp-memory|protocol)\/|^(?:package(?:-lock)?\.json|bun\.lockb?)$/)) surfaces.add('runtime')
  if (match(/^packages\/commercial\/src\/db\/migrations\//)) surfaces.add('database')
  if (match(/^(?:deploy\/|scripts\/|\.github\/)/)) surfaces.add('release-tooling')
  if (match(/(^|\/)changelog\.json$/)) surfaces.add('changelog')
  if (match(/^apps\//)) surfaces.add('separate-client-release')
  if (egressChanged) surfaces.add('egress')
  return [...surfaces]
}

function timestamp(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(raw)) return NaN
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === raw.slice(0, 19) ? parsed : NaN
}
const positiveInt = n => Number.isSafeInteger(n) && n > 0

function facts(state, pins, fail) {
  if (!state) fail('snapshot-required')
  const now = Date.now()
  const at = timestamp(state?.at)
  if (!(at <= now && now - at <= limits.snapshotMinutes * 60_000)) fail('snapshot-stale-or-invalid')
  if (Object.keys(pins).some(k => state?.[k] !== pins[k])) fail('snapshot-source-mismatch')
  if (state?.phase !== 'stable' || state.candidate !== null) fail('not-stable')
  const { backup, disk, runtime } = state ?? {}
  // See v5-monitor.sh BACKUP_MAX_AGE_HOURS and v5-commercial-pg-backup.sh.
  const backed = timestamp(backup?.at)
  if (!(backed <= at && now - backed <= limits.backupHours * 3_600_000)) fail('backup-stale-or-invalid')
  if (backup?.result !== 'ok' || !positiveInt(backup.bytes) || backup.gdriveFull !== 0 ||
      backup.r2PgCore !== 0 || backup.r2Files !== 0) fail('backup-not-verified')
  // Conservative shared-volume budget: incremental build estimate PLUS next
  // dump (150% of prior full) and the backup floor, never a caller-set floor.
  const reserve = positiveInt(backup?.bytes) ? Math.ceil(backup.bytes * 1.5) + limits.reserveGiB * 2 ** 30 : null
  if (!reserve || !positiveInt(disk?.freeBytes) || !positiveInt(disk?.requiredBytes) ||
      disk.freeBytes - disk.requiredBytes < reserve) fail('disk-insufficient-or-unknown')
  const known = digest(runtime?.currentDigest) && digest(runtime?.targetDigest)
  if (!known) fail('runtime-digest-required')
  if (runtime?.dualSlot !== true) fail('dual-slot-proof-required')
  const available = positiveInt(disk?.freeBytes) ? disk.freeBytes : null
  const staging = positiveInt(disk?.requiredBytes) ? disk.requiredBytes : null
  return { reserveBytes: reserve, freeBytes: available, stagingBytes: staging,
    shortfallBytes: reserve && available && staging ? Math.max(0, staging + reserve - available) : null,
    runtimeChanged: known ? runtime.currentDigest !== runtime.targetDigest : null }
}

// A shallow boundary is valid *at or before* our oldest input, never within
// the interval. Verify every edge from the protected tip against the actual
// commit bytes in a single batch (not a worktree, replace ref or commit graph).
function protectedChain(sources) {
  requireFact(!options.env.GIT_GRAFT_FILE && !options.env.GIT_REPLACE_REF_BASE && !options.env.GIT_SHALLOW_FILE)
  requireFact(!existsSync(git('rev-parse', '--git-path', 'info/grafts').trim()))
  requireFact(!git('for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/').trim())
  const chain = git('rev-list', '--first-parent', TRUNK).trim().split('\n')
  const positions = sources.map(sha => chain.indexOf(sha))
  requireFact(positions.every(i => i >= 0))
  const interval = chain.slice(0, Math.max(...positions) + 1)
  requireFact(interval[0] === git('rev-parse', '--verify', TRUNK).trim())
  const data = execFileSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
    ...options, encoding: null, stdio: 'pipe', input: Buffer.from(interval.join('\n') + '\n'),
  })
  let start = 0
  for (const [i, sha] of interval.entries()) {
    const prefix = sha + ' commit '
    const newline = data.indexOf(10, start)
    const header = data.toString('ascii', start, newline)
    requireFact(newline > start && header.startsWith(prefix) && /^\d+$/.test(header.slice(prefix.length)))
    const end = newline + 1 + Number(header.slice(prefix.length))
    requireFact(data[end] === 10)
    const body = data.toString('latin1', newline + 1, Math.min(end, newline + 101))
    requireFact(/^tree [0-9a-f]{40}\n/.test(body))
    if (i + 1 < interval.length) requireFact(body.split('\n')[1] === 'parent ' + interval[i + 1])
    start = end + 1
  }
  requireFact(start === data.length)
  return interval
}

function plan({ active, egress, target, snapshot }) {
  const pins = { active, egress, target }
  const state = snapshot ? JSON.parse(readFileSync(0, 'utf8')) : null
  const rollback = state?.rollback
  const hasRollback = typeof rollback === 'string' && SHA.test(rollback)
  const chain = protectedChain([...Object.values(pins), ...(hasRollback ? [rollback] : [])])
  requireFact([active, egress].every(sha => chain.indexOf(sha) >= chain.indexOf(target)))
  const blockers = new Set()
  const fail = reason => blockers.add(reason)
  if (target !== chain[0]) fail('trunk-advanced-recompute-before-pin')
  const evidence = facts(state, pins, fail)
  const rollbackKnown = hasRollback && chain.indexOf(rollback) >= chain.indexOf(active)
  if (!rollbackKnown || state.rollbackVerified !== true) fail('rollback-not-verified')
  const old = catalog(active)
  const next = catalog(target)
  const fallback = rollbackKnown ? catalog(rollback) : null
  if (old.min !== next.min || old.ids.some(id => old.files.get(id) !== next.files.get(id))) fail('migration-history-changed')
  if (fallback?.ids.some(id => fallback.files.get(id) !== next.files.get(id))) fail('rollback-catalog-mismatch')
  const added = next.ids.filter(id => !old.files.has(id))
  const ledger = state?.applied
  const validLedger = Array.isArray(ledger) && ledger.every(id => next.files.has(id)) && new Set(ledger).size === ledger.length
  if (!validLedger) fail('ledger-missing-or-invalid')
  const applied = validLedger ? new Set(ledger) : null
  const pending = applied ? next.ids.filter(id => !applied.has(id)) : null
  if (pending?.length) fail('unapplied-migrations')
  const contract = next.files.has(CONTRACT)
  const liveCompatible = contract ? dockerOnly(active, old) : null
  const rollbackCompatible = contract && fallback ? dockerOnly(rollback, fallback) : null
  if (contract && !dockerOnly(target, next)) fail('target-arbiter-unproven')
  // Unknown rollback evidence is a hard stop, not evidence of an old writer.
  const needsBridge = liveCompatible === false || rollbackCompatible === false
  const bridgeSealed = needsBridge && bridgeSource(target, next)
  if (needsBridge) {
    fail(applied?.has(CONTRACT) ? 'incompatible-with-contracted-db' : 'independent-expand-release-required')
    if (!bridgeSealed) fail('bridge-source-not-attested')
  }
  for (const [role, sha, db, compatible] of [
    ['active', active, old, liveCompatible], ['rollback', rollback, fallback, rollbackCompatible],
  ]) {
    if (applied && db?.ids.some(id => !applied.has(id))) {
      if (!compatible || !bridgeSource(sha, db) || db.ids.some(id => id !== CONTRACT && !applied.has(id))) {
        fail(role + '-catalog-not-satisfied')
      }
    }
  }
  const paths = diff(active, target)
  const egressPaths = diff(egress, target, egressSpecs(target))
  const surfaces = classify(paths, egressPaths.length > 0, evidence.runtimeChanged)
  const sensitive = /\/(?:billing|auth|account-pool|tenant|secrets?|pricing)\/|^deploy\/|^scripts\/(?:deploy-v5|lib\/.*(?:commercial|deploy-v5))/
  if ([...paths, ...egressPaths].some(file => sensitive.test(file))) fail('protected-surface-review')
  if (added.length) fail('migration-review')
  if (!surfaces.some(surface => !['separate-client-release', 'release-tooling'].includes(surface))) fail('no-server-surface-proven')
  const review = [...blockers].some(reason =>
    /review|history-changed|unapplied|arbiter-unproven|catalog-|no-server|rollback-not-verified/.test(reason))
  const kind = needsBridge ? 'bridge-required' : (review ? 'manual-review' : 'ordinary')
  const prepare = ['fetch-and-revalidate-pins', 'same-tree-ci', 'commercial-gate-receipts', 'verify-backup-and-rollback']
  if (surfaces.includes('web')) prepare.push('build-web-dist')
  if (surfaces.includes('platform-bundle')) prepare.push('build-platform-bundle')
  if (evidence.runtimeChanged !== false) prepare.push('verify-runtime-manifest-and-stage-inactive-slot')
  if (egressPaths.length) prepare.push('joint-egress')
  if (needsBridge) prepare.push('separate-expand-and-rollback-before-contract')
  if (added.length || pending?.length) prepare.push('rehearse-migrations-in-isolated-db')
  return {
    ...pins, targetTree: git('rev-parse', target + '^{tree}').trim(), kind, surfaces, prepare,
    changedFiles: paths.length, egressFiles: egressPaths.length, limits, evidence,
    migration: { added, pending, liveCompatible, rollbackCompatible, bridgeSealed },
    blockers: [...blockers], blocked: blockers.size > 0, authorizesDeployment: false,
  }
}

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('v5-commercial-candidate-plan.mjs --active FULL_SHA --egress FULL_SHA --target FULL_SHA [--snapshot]')
  console.log('Run at the Git root after fetching origin. --snapshot reads one JSON object on stdin:')
  console.log('{at,active,egress,target,phase,candidate,backup:{result,at,bytes,gdriveFull,r2PgCore,r2Files},disk:{freeBytes,requiredBytes},rollback,rollbackVerified,runtime:{currentDigest,targetDigest,dualSlot},applied:[...]}')
  console.log('UTC timestamps ending Z; requiredBytes = extra staging bytes; applied includes frozen history.')
  console.log('Exit 0: preparation only, 2: blocked or missing evidence, 1: invalid source or input. Never an authorization.')
} else {
  try {
    const result = plan(parse(process.argv.slice(2)))
    console.log(JSON.stringify(result))
    process.exitCode = result.blocked ? 2 : 0
  } catch {
    console.error('Invalid input, unavailable protected history or inconsistent source catalog. No release authorized.')
    process.exitCode = 1
  }
}
