import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SCRIPT_PATH = join(REPO_ROOT, 'scripts/oc-dev-wt.sh')

interface WtListEntry {
  name: string
  slug: string
  path: string
  branch: string
  head: string
  dirty: boolean
  mtime: number
  lastModified: string
  exists: boolean
  locked: boolean
  prunable: boolean
}

function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.com',
      ...extraEnv,
    },
  }).trim()
}

function backdateTree(rootPath: string, daysAgo: number): void {
  const targetMs = Date.now() - daysAgo * 86_400_000
  const targetDate = new Date(targetMs)
  const leasePath = join(rootPath, '.oc-wt-lease.json')
  if (existsSync(leasePath) && !lstatSync(leasePath).isSymbolicLink()) {
    try {
      const parsed = JSON.parse(readFileSync(leasePath, 'utf8')) as {
        leaseHours?: number
        createdAt?: string
        expiresAt?: string
      }
      const hours = typeof parsed.leaseHours === 'number' ? parsed.leaseHours : 24
      parsed.createdAt = new Date(targetMs).toISOString()
      parsed.expiresAt = new Date(targetMs + hours * 3_600_000).toISOString()
      writeFileSync(leasePath, `${JSON.stringify(parsed)}\n`)
    } catch {
      // Leave deliberately malformed lease fixtures intact for fail-closed tests.
    }
  }
  const visit = (p: string) => {
    const lst = lstatSync(p)
    if (lst.isSymbolicLink()) return
    if (lst.isDirectory()) {
      for (const entry of readdirSync(p)) {
        if (entry === 'node_modules') continue
        visit(join(p, entry))
      }
    }
    utimesSync(p, targetDate, targetDate)
  }
  visit(rootPath)
}

function createIsolatedHarness(t: test.TestContext) {
  const sandbox = mkdtempSync(join(tmpdir(), 'oc-dev-wt-test-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const upstreamDir = join(sandbox, 'upstream-repo')
  const wtRoot = join(sandbox, 'workspace')
  const bareDir = join(wtRoot, '.git-bare/smart-assistant.git')
  const globalGitConfig = join(sandbox, 'gitconfig.global')
  const donorDir = join(sandbox, 'donor-release')
  const donorNmDir = join(donorDir, 'node_modules')

  mkdirSync(upstreamDir, { recursive: true })
  mkdirSync(join(donorNmDir, 'fake-pkg'), { recursive: true })
  mkdirSync(join(donorDir, 'packages/protocol/dist-types'), { recursive: true })
  writeFileSync(join(donorNmDir, 'fake-pkg/index.js'), 'module.exports = 42\n')
  writeFileSync(join(donorDir, 'tsconfig.tsbuildinfo'), '{"version":"root-warm-cache"}\n')
  writeFileSync(
    join(donorDir, 'packages/protocol/tsconfig.tsbuildinfo'),
    '{"version":"pkg-warm-cache"}\n',
  )
  chmodSync(join(donorDir, 'tsconfig.tsbuildinfo'), 0o444)

  git(upstreamDir, ['init', '-b', 'feat/v5-aurora-rewrite'], { GIT_CONFIG_GLOBAL: globalGitConfig })
  writeFileSync(join(upstreamDir, 'README.md'), '# OpenClaude V5 Single Trunk\n')
  mkdirSync(join(upstreamDir, 'packages/protocol'), { recursive: true })
  writeFileSync(join(upstreamDir, 'packages/protocol/index.ts'), 'export const v = 1\n')
  git(upstreamDir, ['add', '.'], { GIT_CONFIG_GLOBAL: globalGitConfig })
  git(upstreamDir, ['commit', '-m', 'chore(v5): initial trunk commit'], {
    GIT_CONFIG_GLOBAL: globalGitConfig,
  })
  const initialSha = git(upstreamDir, ['rev-parse', 'HEAD'], {
    GIT_CONFIG_GLOBAL: globalGitConfig,
  })

  // Also create protected commercial branches in upstream to verify commercial branch isolation/guards
  git(upstreamDir, ['branch', 'feat/v5-aurora', initialSha], {
    GIT_CONFIG_GLOBAL: globalGitConfig,
  })
  git(upstreamDir, ['branch', 'commercial/prod', initialSha], {
    GIT_CONFIG_GLOBAL: globalGitConfig,
  })
  git(upstreamDir, ['branch', 'release/commercial-v1', initialSha], {
    GIT_CONFIG_GLOBAL: globalGitConfig,
  })

  const run = (args: string[], envOverrides: NodeJS.ProcessEnv = {}, cwd = sandbox) => {
    const t0 = Date.now()
    const res = spawnSync('bash', [SCRIPT_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: sandbox,
        GIT_CONFIG_GLOBAL: globalGitConfig,
        OC_DEV_WT_ROOT: wtRoot,
        OC_DEV_WT_BARE_DIR: bareDir,
        OC_DEV_WT_UPSTREAM: upstreamDir,
        ...envOverrides,
      },
      timeout: 15_000,
    })
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      elapsedMs: Date.now() - t0,
    }
  }

  return {
    sandbox,
    upstreamDir,
    wtRoot,
    bareDir,
    globalGitConfig,
    donorDir,
    donorNmDir,
    initialSha,
    run,
  }
}

test('oc-dev-wt.sh exists and has 0755 executable permissions', () => {
  const st = statSync(SCRIPT_PATH)
  assert.ok((st.mode & 0o111) !== 0, 'scripts/oc-dev-wt.sh must be executable')
})

test('init + idempotent safe.directory + sync fast-forward & non-ff rejection', (t) => {
  const h = createIsolatedHarness(t)

  const init1 = h.run(['init', '--upstream', h.upstreamDir])
  assert.equal(init1.status, 0, init1.stderr)
  assert.ok(existsSync(join(h.bareDir, 'HEAD')), 'bare repository HEAD must exist')
  assert.equal(
    git(h.bareDir, ['rev-parse', '--is-bare-repository'], {
      GIT_CONFIG_GLOBAL: h.globalGitConfig,
    }),
    'true',
  )

  // Single-trunk head ref must be materialized in bare pool; commercial head refs must never be materialized
  const trunkShaAfterInit = git(h.bareDir, ['rev-parse', 'refs/heads/feat/v5-aurora-rewrite'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  assert.equal(trunkShaAfterInit, h.initialSha)
  const commercialHeadCheck = spawnSync(
    'git',
    ['-C', h.bareDir, 'show-ref', '--verify', 'refs/heads/commercial/prod'],
    { env: { ...process.env, GIT_CONFIG_GLOBAL: h.globalGitConfig } },
  )
  assert.notEqual(commercialHeadCheck.status, 0)

  // Re-run init + list + sync to verify global safe.directory '*' is strictly idempotent
  const init2 = h.run(['init'])
  assert.equal(init2.status, 0, init2.stderr)
  const listEmpty = h.run(['list', '--json'])
  assert.equal(listEmpty.status, 0, listEmpty.stderr)
  assert.deepEqual(JSON.parse(listEmpty.stdout), [])

  const safeDirs = execFileSync(
    'git',
    ['config', '--file', h.globalGitConfig, '--get-all', 'safe.directory'],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\n')
    .filter(Boolean)
  assert.deepEqual(safeDirs, ['*'], 'safe.directory * must be added once and never duplicated')

  // Advance upstream feat/v5-aurora-rewrite and verify default & explicit fast-forward sync
  writeFileSync(join(h.upstreamDir, 'README.md'), '# OpenClaude V5 Single Trunk v2\n')
  git(h.upstreamDir, ['add', 'README.md'], { GIT_CONFIG_GLOBAL: h.globalGitConfig })
  git(h.upstreamDir, ['commit', '-m', 'feat(v5): second trunk commit'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  const secondSha = git(h.upstreamDir, ['rev-parse', 'HEAD'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })

  const syncDefaultRes = h.run(['sync'])
  assert.equal(syncDefaultRes.status, 0, syncDefaultRes.stderr)
  const bareTrunkSha = git(h.bareDir, ['rev-parse', 'refs/heads/feat/v5-aurora-rewrite'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  assert.equal(bareTrunkSha, secondSha)

  const syncExplicitRes = h.run(['sync', '--branch', 'feat/v5-aurora-rewrite'])
  assert.equal(syncExplicitRes.status, 0, syncExplicitRes.stderr)

  // Rewrite upstream history non-fast-forward and verify sync rejects it
  git(h.upstreamDir, ['reset', '--hard', h.initialSha], { GIT_CONFIG_GLOBAL: h.globalGitConfig })
  writeFileSync(join(h.upstreamDir, 'diverged.txt'), 'non-ff rewrite\n')
  git(h.upstreamDir, ['add', 'diverged.txt'], { GIT_CONFIG_GLOBAL: h.globalGitConfig })
  git(h.upstreamDir, ['commit', '-m', 'chore(v5): diverged history'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })

  const nonFfSync = h.run(['sync', '--branch', 'feat/v5-aurora-rewrite'])
  assert.notEqual(nonFfSync.status, 0, 'non-fast-forward upstream rewrite must fail sync')
})

test('create (<3s), node_modules symlink, seed-tsc, duplicate & path traversal guards, and list --json', (t) => {
  const h = createIsolatedHarness(t)
  assert.equal(h.run(['init']).status, 0)

  // Path traversal attempts must fail closed
  for (const badName of ['../escape', 'foo/bar', '..', '.', 'wt-..', '-flag', 'a\\b']) {
    const bad = h.run(['create', badName])
    assert.notEqual(bad.status, 0, `expected create ${badName} to fail`)
  }

  // Zero-copy fast worktree creation with node_modules linking + seed-tsc warm cache
  const chownLog = join(h.sandbox, 'chown.log')
  const created = h.run(
    ['create', 'alpha', '--link-node-modules', h.donorNmDir, '--seed-tsc', h.donorDir],
    {
      OC_DEV_WT_SIMULATE_ROOT: '1',
      OC_DEV_WT_CHOWN_LOG: chownLog,
    },
  )
  assert.equal(created.status, 0, created.stderr)
  assert.ok(
    created.elapsedMs < 3_000,
    `expected worktree creation < 3000ms, took ${created.elapsedMs}ms`,
  )

  const alphaPath = join(h.wtRoot, 'wt-alpha')
  assert.ok(existsSync(alphaPath), 'wt-alpha directory must be created')

  // Verify root permission fix hook recorded 1000:1000 ownership normalization
  const chownEntries = readFileSync(chownLog, 'utf8')
  assert.match(chownEntries, /1000:1000\t.*wt-alpha/)

  // Verify node_modules symlink points to donor node_modules
  const nmStat = lstatSync(join(alphaPath, 'node_modules'))
  assert.ok(nmStat.isSymbolicLink(), 'node_modules in worktree must be a symlink')
  assert.equal(realpathSync(join(alphaPath, 'node_modules')), realpathSync(h.donorNmDir))

  // Unproven, loose .tsbuildinfo files must not be imported, even on explicit request.
  const rootBuildInfo = join(alphaPath, 'tsconfig.tsbuildinfo')
  const pkgBuildInfo = join(alphaPath, 'packages/protocol/tsconfig.tsbuildinfo')
  assert.equal(existsSync(rootBuildInfo), false)
  assert.equal(existsSync(pkgBuildInfo), false)
  assert.equal(readFileSync(join(h.donorDir, 'tsconfig.tsbuildinfo'), 'utf8'), '{"version":"root-warm-cache"}\n')

  // Duplicate name creation must fail without clobbering existing worktree
  const dup = h.run(['create', 'alpha'])
  assert.notEqual(dup.status, 0)
  assert.match(dup.stderr, /重名冲突|已存在/)

  // Standalone seed-tsc subcommand on second worktree
  const betaCreate = h.run(['create', 'beta', '--branch', 'feat/custom-beta'])
  assert.equal(betaCreate.status, 0, betaCreate.stderr)
  const betaPath = join(h.wtRoot, 'wt-beta')
  const existing = join(betaPath, 'tsconfig.tsbuildinfo')
  writeFileSync(existing, 'local work')
  const seedCmd = h.run(['seed-tsc', betaPath, '--donor', h.donorDir])
  assert.equal(seedCmd.status, 0, seedCmd.stderr)
  assert.match(seedCmd.stdout, /cold:/)
  assert.equal(existsSync(join(betaPath, 'packages/protocol/tsconfig.tsbuildinfo')), false)
  assert.equal(readFileSync(existing, 'utf8'), 'local work')

  // Make beta dirty and verify list --json reports accurate state for both alpha (clean) and beta (dirty)
  writeFileSync(join(betaPath, 'untracked-note.txt'), 'wip\n')

  const listRes = h.run(['list', '--json'])
  assert.equal(listRes.status, 0, listRes.stderr)
  const items = JSON.parse(listRes.stdout) as WtListEntry[]
  assert.equal(items.length, 2)

  const alphaEntry = items.find((item) => item.name === 'wt-alpha')
  const betaEntry = items.find((item) => item.name === 'wt-beta')
  assert.ok(alphaEntry, 'wt-alpha must appear in list --json')
  assert.ok(betaEntry, 'wt-beta must appear in list --json')

  assert.equal(alphaEntry.branch, 'feat/alpha')
  assert.equal(alphaEntry.head, h.initialSha)
  assert.equal(
    alphaEntry.dirty,
    false,
    'skipped cache on an unverified checkout must stay clean',
  )
  assert.ok(alphaEntry.mtime > 0)
  assert.match(alphaEntry.lastModified, /^\d{4}-\d{2}-\d{2}T/)

  assert.equal(betaEntry.branch, 'feat/custom-beta')
  assert.equal(betaEntry.dirty, true, 'untracked file must mark worktree dirty')
})

test('clean protects dirty worktree by default, cleans with --force, and supports --delete-branch without harming donor', (t) => {
  const h = createIsolatedHarness(t)
  assert.equal(h.run(['init']).status, 0)

  // Path traversal in clean must fail closed
  const badClean = h.run(['clean', '../upstream-repo', '--force'])
  assert.notEqual(badClean.status, 0)
  assert.ok(existsSync(h.upstreamDir), 'upstream must never be touched')

  // Clean worktree deletion + --delete-branch
  assert.equal(h.run(['create', 'clean-me', '--link-node-modules', h.donorNmDir]).status, 0)
  const cleanMePath = join(h.wtRoot, 'wt-clean-me')
  assert.ok(existsSync(cleanMePath))

  const cleanOk = h.run(['clean', 'clean-me', '--delete-branch'])
  assert.equal(cleanOk.status, 0, cleanOk.stderr)
  assert.ok(!existsSync(cleanMePath), 'clean worktree directory must be removed')

  const brCheck = spawnSync(
    'git',
    ['-C', h.bareDir, 'show-ref', '--verify', 'refs/heads/feat/clean-me'],
    { env: { ...process.env, GIT_CONFIG_GLOBAL: h.globalGitConfig } },
  )
  assert.notEqual(brCheck.status, 0, '--delete-branch must delete feature branch')
  assert.ok(
    existsSync(join(h.donorNmDir, 'fake-pkg/index.js')),
    'donor node_modules contents must never be deleted',
  )

  // Dirty worktree must be protected until --force is passed
  assert.equal(h.run(['create', 'dirty-me', '--link-node-modules', h.donorNmDir]).status, 0)
  const dirtyMePath = join(h.wtRoot, 'wt-dirty-me')
  writeFileSync(join(dirtyMePath, 'README.md'), 'uncommitted local edit\n')

  const cleanRefused = h.run(['clean', 'dirty-me'])
  assert.notEqual(cleanRefused.status, 0, 'dirty worktree must not be deleted without --force')
  assert.match(cleanRefused.stderr, /拒绝删除脏工作树/)
  assert.ok(existsSync(dirtyMePath), 'dirty worktree must remain intact after refusal')

  const cleanForced = h.run(['clean', 'dirty-me', '--force', '--delete-branch'])
  assert.equal(cleanForced.status, 0, cleanForced.stderr)
  assert.ok(!existsSync(dirtyMePath), 'dirty worktree must be removed when --force is passed')
  assert.ok(
    existsSync(join(h.donorNmDir, 'fake-pkg/index.js')),
    'donor node_modules must remain intact after --force clean',
  )
})

test('prune protects dirty/recent/unmerged trees, cleans expired clean trees & zombies, and --dry-run has zero side effects', (t) => {
  const h = createIsolatedHarness(t)
  assert.equal(h.run(['init']).status, 0)

  // 1. Recent clean tree (0 days old) -> MUST KEEP
  assert.equal(h.run(['create', 'recent-clean', '--link-node-modules', h.donorNmDir]).status, 0)
  const recentCleanPath = join(h.wtRoot, 'wt-recent-clean')

  // 2. Old dirty tree (12 days old, uncommitted file) -> MUST KEEP
  assert.equal(h.run(['create', 'old-dirty', '--link-node-modules', h.donorNmDir]).status, 0)
  const oldDirtyPath = join(h.wtRoot, 'wt-old-dirty')
  writeFileSync(join(oldDirtyPath, 'wip.ts'), 'export const dirty = true\n')
  backdateTree(oldDirtyPath, 12)

  // 3. Old clean but unmerged tree (12 days old, local commit ahead of base) -> MUST KEEP
  assert.equal(h.run(['create', 'old-unmerged']).status, 0)
  const oldUnmergedPath = join(h.wtRoot, 'wt-old-unmerged')
  writeFileSync(join(oldUnmergedPath, 'feature.ts'), 'export const unmerged = 1\n')
  git(oldUnmergedPath, ['add', 'feature.ts'], { GIT_CONFIG_GLOBAL: h.globalGitConfig })
  git(oldUnmergedPath, ['commit', '-m', 'feat(v5): local unmerged work'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  backdateTree(oldUnmergedPath, 12)

  // 4. Old clean merged tree (12 days old, clean & merged) -> MUST PRUNE
  assert.equal(h.run(['create', 'old-clean', '--link-node-modules', h.donorNmDir]).status, 0)
  const oldCleanPath = join(h.wtRoot, 'wt-old-clean')
  backdateTree(oldCleanPath, 12)

  // 5. Broken orphan zombie directory (unregistered broken .git pointer, 12 days old) -> MUST PRUNE
  const orphanPath = join(h.wtRoot, 'wt-orphan-zombie')
  mkdirSync(orphanPath, { recursive: true })
  writeFileSync(join(orphanPath, '.git'), 'gitdir: /nonexistent/bare/worktrees/wt-orphan-zombie\n')
  backdateTree(orphanPath, 12)

  // Phase A: --dry-run must produce zero side effects
  const dryRun = h.run(['prune', '--older-than-days', '7', '--dry-run'])
  assert.equal(dryRun.status, 0, dryRun.stderr)
  assert.match(dryRun.stdout, /\[dry-run\] would prune expired clean worktree: wt-old-clean/)
  assert.match(dryRun.stdout, /skip wt-recent-clean: active recently/)
  assert.match(dryRun.stdout, /skip wt-old-dirty: dirty worktree/)
  assert.match(dryRun.stdout, /skip wt-old-unmerged: contains unmerged commits/)
  assert.ok(existsSync(oldCleanPath), '--dry-run must NOT delete wt-old-clean')
  assert.ok(existsSync(orphanPath), '--dry-run must NOT delete wt-orphan-zombie')

  // Phase B: Real prune cleans expired clean + orphan while preserving protected trees
  const realPrune = h.run(['prune', '--older-than-days', '7'])
  assert.equal(realPrune.status, 0, realPrune.stderr)
  assert.ok(!existsSync(oldCleanPath), 'expired clean worktree must be pruned')
  assert.ok(!existsSync(orphanPath), 'expired broken orphan worktree must be pruned')

  assert.ok(existsSync(recentCleanPath), 'recent clean worktree must be preserved')
  assert.ok(existsSync(oldDirtyPath), 'expired dirty worktree must be preserved')
  assert.ok(existsSync(oldUnmergedPath), 'expired unmerged worktree must be preserved')
  assert.ok(
    existsSync(join(h.donorNmDir, 'fake-pkg/index.js')),
    'donor node_modules must remain intact after prune',
  )
})

test('single trunk feat/v5-aurora-rewrite works while commercial/* guards & protected live directory guards block forbidden operations', (t) => {
  const h = createIsolatedHarness(t)
  assert.equal(h.run(['init']).status, 0)

  // Single trunk feat/v5-aurora-rewrite MUST work for sync and create --base
  const syncTrunk = h.run(['sync', '--branch', 'feat/v5-aurora-rewrite'])
  assert.equal(syncTrunk.status, 0, syncTrunk.stderr)

  const createFromTrunkBase = h.run([
    'create',
    'trunk-feature',
    '--base',
    'origin/feat/v5-aurora-rewrite',
  ])
  assert.equal(createFromTrunkBase.status, 0, createFromTrunkBase.stderr)
  assert.ok(existsSync(join(h.wtRoot, 'wt-trunk-feature')))

  // Direct checkout of the trunk branch itself in an isolated worktree is still blocked
  const createTrunkCheckout = h.run([
    'create',
    'trunk-checkout',
    '--branch',
    'feat/v5-aurora-rewrite',
  ])
  assert.equal(createTrunkCheckout.status, 3)
  assert.match(createTrunkCheckout.stderr, /主干分支/)

  // Dedicated commercial branches (including feat/v5-aurora & feat/v5-aurora/*) MUST remain blocked
  const syncLegacyAurora = h.run(['sync', '--branch', 'feat/v5-aurora'])
  assert.equal(syncLegacyAurora.status, 3)
  assert.match(syncLegacyAurora.stderr, /商业分支防护拦截/)

  const createLegacyAuroraSub = h.run(['create', 'aurora-sub', '--branch', 'feat/v5-aurora/prod'])
  assert.equal(createLegacyAuroraSub.status, 3)
  assert.match(createLegacyAuroraSub.stderr, /商业分支防护拦截/)

  const createLegacyAuroraBase = h.run(['create', 'aurora-base', '--base', 'origin/feat/v5-aurora'])
  assert.equal(createLegacyAuroraBase.status, 3)
  assert.match(createLegacyAuroraBase.stderr, /商业分支防护拦截/)

  const syncCommercial = h.run(['sync', '--branch', 'commercial/prod'])
  assert.equal(syncCommercial.status, 3)
  assert.match(syncCommercial.stderr, /商业分支防护拦截/)

  const createCommercialPrefix = h.run(['create', 'comm', '--branch', 'commercial/billing'])
  assert.equal(createCommercialPrefix.status, 3)
  assert.match(createCommercialPrefix.stderr, /商业分支防护拦截/)

  const createCommercialBase = h.run(['create', 'comm2', '--base', 'origin/commercial/prod'])
  assert.equal(createCommercialBase.status, 3)
  assert.match(createCommercialBase.stderr, /商业分支防护拦截/)

  const createFeatCommercial = h.run(['create', 'comm3', '--branch', 'feat/commercial-billing'])
  assert.equal(createFeatCommercial.status, 3)
  assert.match(createFeatCommercial.stderr, /商业分支防护拦截/)

  const createReleaseCommercialBase = h.run([
    'create',
    'comm4',
    '--base',
    'release/commercial-v1',
  ])
  assert.equal(createReleaseCommercialBase.status, 3)
  assert.match(createReleaseCommercialBase.stderr, /商业分支防护拦截/)

  const createCommercialSlug = h.run(['create', 'commercial-billing'])
  assert.equal(createCommercialSlug.status, 3)
  assert.match(createCommercialSlug.stderr, /商业分支防护拦截/)

  // Existing local commercial ref in bare repo MUST fail-closed on init without silently deleting it
  git(h.bareDir, ['update-ref', 'refs/heads/commercial/local-wip', h.initialSha], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  const initWithLocalCommercial = h.run(['init'])
  assert.equal(initWithLocalCommercial.status, 3)
  assert.match(initWithLocalCommercial.stderr, /商业分支防护拦截/)
  assert.match(initWithLocalCommercial.stderr, /commercial\/local-wip/)
  const preservedCommercialSha = git(h.bareDir, ['rev-parse', 'refs/heads/commercial/local-wip'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })
  assert.equal(
    preservedCommercialSha,
    h.initialSha,
    'init must fail closed and never silently delete existing local commercial refs',
  )
  git(h.bareDir, ['update-ref', '-d', 'refs/heads/commercial/local-wip'], {
    GIT_CONFIG_GLOBAL: h.globalGitConfig,
  })

  const cleanReservedLive = h.run(['clean', 'openclaude-v5-selfhost-live', '--force'])
  assert.equal(cleanReservedLive.status, 3)

  const seedProtectedLive = h.run([
    'seed-tsc',
    '/opt/openclaude/openclaude-v5-selfhost-live',
    '--donor',
    h.donorDir,
  ])
  assert.equal(seedProtectedLive.status, 3)
  assert.match(seedProtectedLive.stderr, /安全边界拦截/)

  const badRootDeletion = h.run(['clean', 'alpha'], {
    OC_DEV_WT_ROOT: '/opt/openclaude/openclaude-v5-selfhost-live',
  })
  assert.notEqual(badRootDeletion.status, 0)
})

test('create writes relative .git pointer and cross-namespace list/prune/clean never crash or wipe active trees', (t) => {
  const h = createIsolatedHarness(t)
  assert.equal(h.run(['init', '--upstream', h.upstreamDir]).status, 0)

  const cr = h.run(['create', 'dualns'], { OC_DEV_WT_NODE_MODULES: 'none' })
  assert.equal(cr.status, 0, cr.stderr)
  const wtPath = join(h.wtRoot, 'wt-dualns')
  const dotGit = readFileSync(join(wtPath, '.git'), 'utf8').trim()
  assert.match(
    dotGit,
    /^gitdir: \.\.\/\.git-bare\/smart-assistant\.git\/worktrees\/wt-dualns$/,
    `expected relative gitdir in .git, got: ${dotGit}`,
  )

  // Simulate worktree created in alternate namespace (e.g. container view seen from host view)
  const fakeOtherNsRoot = join(h.sandbox, 'other-namespace-workspace')
  const bareWtGitdir = join(h.bareDir, 'worktrees/wt-dualns/gitdir')
  const otherNsGitdirLine = `${join(fakeOtherNsRoot, 'wt-dualns/.git')}\n`
  const otherNsDotGitLine = `gitdir: ${join(fakeOtherNsRoot, '.git-bare/smart-assistant.git/worktrees/wt-dualns')}\n`
  writeFileSync(bareWtGitdir, otherNsGitdirLine)
  writeFileSync(join(wtPath, '.git'), otherNsDotGitLine)

  // list --json translates path and sees existing clean tree without marking prunable
  const ls = h.run(['list', '--json'], {
    OC_DEV_WT_NODE_MODULES: 'none',
    OC_DEV_WT_ALT_ROOT: fakeOtherNsRoot,
  })
  assert.equal(ls.status, 0, ls.stderr)
  const entries = JSON.parse(ls.stdout) as WtListEntry[]
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.path, wtPath)
  assert.equal(entries[0]?.exists, true)
  assert.equal(entries[0]?.prunable, false)
  assert.equal(entries[0]?.dirty, false)

  // Creating a second worktree or running prune from opposite namespace must NOT wipe OR rewrite wt-dualns gitdir pointers!
  const cr2 = h.run(['create', 'sibling'], {
    OC_DEV_WT_NODE_MODULES: 'none',
    OC_DEV_WT_ALT_ROOT: fakeOtherNsRoot,
  })
  assert.equal(cr2.status, 0, cr2.stderr)
  assert.equal(readFileSync(bareWtGitdir, 'utf8'), otherNsGitdirLine)
  assert.equal(readFileSync(join(wtPath, '.git'), 'utf8'), otherNsDotGitLine)

  // Active .oc-wt-lease.json must protect even an old backdated tree during prune without rewriting its cross-ns pointers
  backdateTree(wtPath, 15)
  const futureExp = new Date(Date.now() + 72 * 3_600_000).toISOString()
  writeFileSync(join(wtPath, '.oc-wt-lease.json'), `${JSON.stringify({ expiresAt: futureExp })}\n`)
  const oldDate = new Date(Date.now() - 15 * 86_400_000)
  utimesSync(join(wtPath, '.oc-wt-lease.json'), oldDate, oldDate)
  utimesSync(wtPath, oldDate, oldDate)

  const prProtected = h.run(['prune', '--older-than-days', '7'], {
    OC_DEV_WT_NODE_MODULES: 'none',
    OC_DEV_WT_ALT_ROOT: fakeOtherNsRoot,
  })
  assert.equal(prProtected.status, 0, prProtected.stderr)
  assert.match(prProtected.stdout, /skip wt-dualns: active worktree lease/)
  assert.equal(existsSync(wtPath), true)
  assert.equal(readFileSync(bareWtGitdir, 'utf8'), otherNsGitdirLine)
  assert.equal(readFileSync(join(wtPath, '.git'), 'utf8'), otherNsDotGitLine)

  // Clean works cleanly across namespaces and removes both checkout and bare metadata
  const cl = h.run(['clean', 'dualns'], {
    OC_DEV_WT_NODE_MODULES: 'none',
    OC_DEV_WT_ALT_ROOT: fakeOtherNsRoot,
  })
  assert.equal(cl.status, 0, cl.stderr)
  assert.equal(existsSync(wtPath), false)
  assert.equal(existsSync(join(h.bareDir, 'worktrees/wt-dualns')), false)
  assert.equal(existsSync(join(h.bareDir, 'worktrees/wt-sibling/gitdir')), true)
})

