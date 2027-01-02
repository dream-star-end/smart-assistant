// OCV5-823: Sandbox unit tests for scripts/v5-worktree-new.sh --gc-stale
// Proves default dry-run safety, cleanliness + no-unpushed guards, sessions/main/branch whitelists,
// and atomic worktrees-registry.json cleanup under --apply.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runner = path.join(root, 'scripts/v5-worktree-new.sh')
const NOW = 1_800_000_000
const OLD_EPOCH = NOW - 25 * 86400
const RECENT_EPOCH = NOW - 3 * 86400

// Never inherit a caller's Git directory, index, credentials or live GC overrides.
const sandboxEnv = {
  PATH: process.env.PATH,
  TMPDIR: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  OC_GC_DISABLE_GH: '1',
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...sandboxEnv, ...env },
  })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function runGc(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync('bash', [runner, '--gc-stale', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...sandboxEnv,
      // Repeated dry-runs must not refresh the backdated index mtime via git status.
      GIT_OPTIONAL_LOCKS: '0',
      OC_V5_GC_NOW_EPOCH: String(NOW),
      ...env,
    },
  })
}

function setOldTimes(wtPath: string, epoch: number) {
  utimesSync(wtPath, epoch, epoch)
  const gitdir = git(wtPath, ['rev-parse', '--absolute-git-dir'])
  const idx = path.join(gitdir, 'index')
  if (existsSync(idx)) utimesSync(idx, epoch, epoch)
  // Model real old events, not merely an old log inode.
  const log = path.join(gitdir, 'logs/HEAD')
  if (existsSync(log)) {
    writeFileSync(log, readFileSync(log, 'utf8').replace(/> \d+ ([+-]\d{4})/g, `> ${epoch} $1`))
  }
}

function makeSandbox() {
  const sandbox = mkdtempSync(path.join(tmpdir(), 'ocv5-823-wt-gc-'))
  const remote = path.join(sandbox, 'origin.git')
  const base = path.join(sandbox, 'workspace')
  const mainRepo = path.join(base, 'openclaude-v5-main')
  mkdirSync(remote, { recursive: true })
  mkdirSync(base, { recursive: true })

  git(remote, ['init', '--bare', '-b', 'feat/v5-aurora-rewrite'])
  mkdirSync(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'feat/v5-aurora-rewrite'])
  git(mainRepo, ['config', 'user.name', 'gc-test'])
  git(mainRepo, ['config', 'user.email', 'gc-test@example.invalid'])
  git(mainRepo, ['remote', 'add', 'origin', remote])

  writeFileSync(path.join(mainRepo, 'README.md'), 'main repo\n')
  git(mainRepo, ['add', 'README.md'])
  git(mainRepo, ['commit', '-m', 'init'], {
    GIT_AUTHOR_DATE: `${OLD_EPOCH} +0000`,
    GIT_COMMITTER_DATE: `${OLD_EPOCH} +0000`,
  })
  git(mainRepo, ['push', '-u', 'origin', 'feat/v5-aurora-rewrite'])

  const addWorktree = (
    dirName: string,
    branch: string,
    opts: {
      push?: boolean
      extraCommitUnpushed?: boolean
      epoch?: number
      dirtyModified?: boolean
      dirtyUntracked?: boolean
      stampOnly?: boolean
      lock?: boolean
    } = {},
  ) => {
    const wt = path.join(base, dirName)
    git(mainRepo, ['worktree', 'add', '-b', branch, wt, 'feat/v5-aurora-rewrite'])
    const commitEpoch = opts.epoch ?? OLD_EPOCH
    writeFileSync(path.join(wt, `${dirName}.txt`), 'x'.repeat(4096))
    git(wt, ['add', `${dirName}.txt`])
    git(wt, ['commit', '-m', `work on ${dirName}`], {
      GIT_AUTHOR_DATE: `${commitEpoch} +0000`,
      GIT_COMMITTER_DATE: `${commitEpoch} +0000`,
    })
    if (opts.push) {
      git(wt, ['push', '-u', 'origin', branch])
    }
    if (opts.extraCommitUnpushed) {
      writeFileSync(path.join(wt, 'unpushed.txt'), 'local only\n')
      git(wt, ['add', 'unpushed.txt'])
      git(wt, ['commit', '-m', 'unpushed commit'], {
        GIT_AUTHOR_DATE: `${commitEpoch} +0000`,
        GIT_COMMITTER_DATE: `${commitEpoch} +0000`,
      })
    }
    if (opts.stampOnly) {
      writeFileSync(path.join(wt, '.v5-worktree-cache.json'), '{"donor":"test"}\n')
    }
    if (opts.dirtyModified) {
      writeFileSync(path.join(wt, 'README.md'), 'modified uncommitted\n')
    }
    if (opts.dirtyUntracked) {
      writeFileSync(path.join(wt, 'scratch.tmp'), 'untracked\n')
    }
    if (opts.lock) {
      git(mainRepo, ['worktree', 'lock', wt])
    }
    setOldTimes(wt, commitEpoch)
    return wt
  }

  return {
    sandbox,
    base,
    mainRepo,
    addWorktree,
    cleanup: () => rmSync(sandbox, { recursive: true, force: true }),
  }
}

test('--gc-stale rejects conflicting --dry-run and --apply flags and bad --days', () => {
  const sb = makeSandbox()
  try {
    const conflict = runGc(['--base-dir', sb.base, '--donor', sb.mainRepo, '--dry-run', '--apply'])
    assert.equal(conflict.status, 2)
    assert.match(conflict.stderr, /不能同时指定/)

    const badDays = runGc(['--base-dir', sb.base, '--donor', sb.mainRepo, '--days', 'abc'])
    assert.equal(badDays.status, 2)
    assert.match(badDays.stderr, /非负整数/)
  } finally {
    sb.cleanup()
  }
})

test('--gc-stale defaults to dry-run, enforces every safety guard, and --apply deletes only eligible stale worktrees + syncs registry', () => {
  const sb = makeSandbox()
  try {
    // Whitelisted sessions/ folder with old mtime
    const sessionsDir = path.join(sb.base, 'sessions')
    mkdirSync(path.join(sessionsDir, 'abc'), { recursive: true })
    writeFileSync(path.join(sessionsDir, 'abc/data.txt'), 'session data\n')
    utimesSync(sessionsDir, OLD_EPOCH, OLD_EPOCH)

    // 1. Eligible stale clean pushed worktree (with only .v5-worktree-cache.json untracked)
    const wtStaleOk = sb.addWorktree('ocv5-stale-ok', 'feat/v5-stale-ok', {
      push: true,
      epoch: OLD_EPOCH,
      stampOnly: true,
    })
    // 2. Dirty modified worktree (stale + pushed, but dirty) -> MUST SKIP
    const wtDirtyMod = sb.addWorktree('ocv5-dirty-mod', 'feat/v5-dirty-mod', {
      push: true,
      epoch: OLD_EPOCH,
      dirtyModified: true,
    })
    // 3. Dirty untracked worktree -> MUST SKIP
    const wtDirtyUntracked = sb.addWorktree('ocv5-dirty-untracked', 'feat/v5-dirty-untracked', {
      push: true,
      epoch: OLD_EPOCH,
      dirtyUntracked: true,
    })
    // 4. Local unpushed worktree (never pushed) -> MUST SKIP
    const wtUnpushedNoRemote = sb.addWorktree('ocv5-unpushed-local', 'feat/v5-unpushed-local', {
      push: false,
      epoch: OLD_EPOCH,
    })
    // 5. Tracked branch ahead of upstream by 1 commit -> MUST SKIP
    const wtAhead = sb.addWorktree('ocv5-unpushed-ahead', 'feat/v5-unpushed-ahead', {
      push: true,
      extraCommitUnpushed: true,
      epoch: OLD_EPOCH,
    })
    // 6. Recent clean pushed worktree (3 days < 14 days, no registry entry) -> MUST SKIP as recent
    const wtRecent = sb.addWorktree('ocv5-recent-ok', 'feat/v5-recent-ok', {
      push: true,
      epoch: RECENT_EPOCH,
    })
    // 6b. Registry-active recent worktree -> MUST SKIP as registry-active-recent
    const wtRegActive = sb.addWorktree('ocv5-reg-active', 'feat/v5-reg-active', {
      push: true,
      epoch: OLD_EPOCH,
    })
    // 7. Protected branch worktree -> MUST SKIP
    const wtProtectedBranch = sb.addWorktree('ocv5-protected-br', 'feat/v5-keep-branch', {
      push: true,
      epoch: OLD_EPOCH,
    })
    // 8. Protected name worktree -> MUST SKIP
    const wtProtectedName = sb.addWorktree('ocv5-822-ui-redesign', 'feat/v5-ui-redesign', {
      push: true,
      epoch: OLD_EPOCH,
    })
    // 9. Locked worktree -> MUST SKIP
    const wtLocked = sb.addWorktree('ocv5-locked', 'feat/v5-locked', {
      push: true,
      epoch: OLD_EPOCH,
      lock: true,
    })

    // Create worktrees-registry.json with 0600 permissions
    const regPath = path.join(sb.base, 'worktrees-registry.json')
    const ghostPath = path.join(sb.base, 'ocv5-already-gone')
    const externalPath = '/opt/external-other-root/keep-me'
    writeFileSync(
      regPath,
      `${JSON.stringify(
        {
          worktrees: {
            [wtStaleOk]: {
              branch: 'feat/v5-stale-ok',
              status: 'retired',
              updated: '2026-07-01T00:00:00Z',
            },
            [wtRegActive]: {
              branch: 'feat/v5-reg-active',
              status: 'active',
              updated: '2027-01-12T00:00:00Z',
            },
            [wtDirtyMod]: {
              branch: 'feat/v5-dirty-mod',
              status: 'active',
              updated: '2026-07-01T00:00:00Z',
            },
            [ghostPath]: {
              branch: 'feat/v5-ghost',
              status: 'removed',
              updated: '2026-07-01T00:00:00Z',
            },
            [externalPath]: {
              branch: 'feat/external',
              status: 'active',
              updated: '2026-07-01T00:00:00Z',
            },
          },
        },
        null,
        1,
      )}\n`,
    )
    chmodSync(regPath, 0o600)

    const commonArgs = [
      '--base-dir',
      sb.base,
      '--donor',
      sb.mainRepo,
      '--days',
      '14',
      '--registry',
      regPath,
      '--protected-branch',
      'feat/v5-keep-branch',
      '--protected-name',
      'ocv5-822-ui-redesign',
    ]

    // Step 1: Default invocation (implicit --dry-run) must NOT delete anything or touch registry
    const dryRes = runGc([...commonArgs, '--json'])
    assert.equal(dryRes.status, 0, dryRes.stderr + dryRes.stdout)
    const dry = JSON.parse(dryRes.stdout)
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.candidateCount, 1)
    assert.equal(dry.candidates[0].path, wtStaleOk)
    assert.ok(
      dry.estimatedReclaimBytes >= 4096,
      `expected >= 4096 bytes, got ${dry.estimatedReclaimBytes}`,
    )
    assert.equal(dry.deletedCount, 0)
    assert.equal(dry.registryCleaned.length, 0)
    assert.ok(existsSync(wtStaleOk), 'dry-run must never delete worktree')

    const skipByName = Object.fromEntries(
      dry.skipped.map((s: { name: string; reason: string }) => [s.name, s.reason]),
    )
    assert.equal(skipByName.sessions, 'whitelisted-name')
    assert.equal(skipByName['openclaude-v5-main'], 'main-repository')
    assert.match(skipByName['ocv5-dirty-mod'], /^dirty-working-tree:/)
    assert.match(skipByName['ocv5-dirty-untracked'], /^dirty-working-tree:/)
    assert.equal(skipByName['ocv5-unpushed-local'], 'unpushed-commits:no-remote-ref')
    assert.equal(skipByName['ocv5-unpushed-ahead'], 'unpushed-commits:1')
    assert.match(skipByName['ocv5-recent-ok'], /^recent:/)
    assert.equal(skipByName['ocv5-reg-active'], 'registry-active-recent')
    assert.equal(skipByName['ocv5-protected-br'], 'protected-branch:feat/v5-keep-branch')
    assert.equal(skipByName['ocv5-822-ui-redesign'], 'whitelisted-name')
    assert.equal(skipByName['ocv5-locked'], 'worktree-locked')

    // Human-readable output also works in default dry-run mode
    const humanDry = runGc(commonArgs)
    assert.equal(humanDry.status, 0, humanDry.stderr)
    assert.match(humanDry.stdout, /DRY-RUN\(只列不删\)/)
    assert.match(humanDry.stdout, /CANDIDATE/)
    assert.match(humanDry.stdout, /reclaimable_bytes=/)

    // Step 2: --apply deletes ONLY wtStaleOk and syncs worktrees-registry.json
    const applyRes = runGc([...commonArgs, '--apply', '--json'])
    assert.equal(applyRes.status, 0, applyRes.stderr + applyRes.stdout)
    const applied = JSON.parse(applyRes.stdout)
    assert.equal(applied.mode, 'apply')
    assert.equal(applied.deletedCount, 1)
    assert.deepEqual(applied.deletedPaths, [wtStaleOk])
    assert.ok(applied.reclaimedBytes >= 4096)
    assert.equal(existsSync(wtStaleOk), false, 'eligible stale worktree must be removed')

    // Every single protected/unsafe/recent directory MUST still exist!
    for (const keep of [
      sessionsDir,
      sb.mainRepo,
      wtDirtyMod,
      wtDirtyUntracked,
      wtUnpushedNoRemote,
      wtAhead,
      wtRecent,
      wtRegActive,
      wtProtectedBranch,
      wtProtectedName,
      wtLocked,
    ]) {
      assert.ok(existsSync(keep), `must NOT delete ${keep}`)
    }

    // Registry synced cleanly, permissions preserved (0600)
    assert.equal(statSync(regPath).mode & 0o777, 0o600)
    const updatedReg = JSON.parse(readFileSync(regPath, 'utf8'))
    assert.equal(
      updatedReg.worktrees[wtStaleOk],
      undefined,
      'deleted worktree must be removed from registry',
    )
    assert.equal(
      updatedReg.worktrees[ghostPath],
      undefined,
      'missing worktree under base-dir must be pruned from registry',
    )
    assert.ok(
      updatedReg.worktrees[wtRegActive],
      'surviving recent active worktree stays in registry',
    )
    assert.ok(updatedReg.worktrees[wtDirtyMod], 'surviving dirty worktree stays in registry')
    assert.ok(
      updatedReg.worktrees[externalPath],
      'external registry entry outside base-dir must not be touched',
    )

    // git worktree list no longer references wtStaleOk
    const wtList = git(sb.mainRepo, ['worktree', 'list', '--porcelain'])
    assert.ok(!wtList.includes(wtStaleOk), 'git worktree metadata must be pruned')
  } finally {
    sb.cleanup()
  }
})

test('gc-merged-worktrees.sh defaults --target-branch to origin/feat/v5-aurora-rewrite with feat/v5-aurora-rewrite fallback', () => {
  const gcMergedScript = path.join(root, 'scripts/gc-merged-worktrees.sh')
  const helpRes = spawnSync('bash', [gcMergedScript, '--help'], { cwd: root, encoding: 'utf8', env: sandboxEnv })
  assert.equal(helpRes.status, 0, helpRes.stderr)
  assert.match(helpRes.stdout, /origin\/feat\/v5-aurora-rewrite, fallback feat\/v5-aurora-rewrite/)

  const sb = makeSandbox()
  try {
    const pastEpoch = Math.floor(Date.now() / 1000) - 48 * 3600
    // Add an already-merged clean worktree at feat/v5-aurora-rewrite HEAD and an unmerged worktree
    const mergedWt = path.join(sb.base, 'wt-merged-ok')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/merged-ok',
      mergedWt,
      'feat/v5-aurora-rewrite',
    ])
    setOldTimes(mergedWt, pastEpoch)
    const mergedGitDir = git(mergedWt, ['rev-parse', '--absolute-git-dir'])
    for (const f of ['HEAD', 'index', 'logs/HEAD']) {
      const p = path.join(mergedGitDir, f)
      if (existsSync(p)) utimesSync(p, pastEpoch, pastEpoch)
    }

    const unmergedWt = sb.addWorktree('wt-unmerged', 'feat/unmerged-work', { epoch: pastEpoch })

    const dryRemote = spawnSync(
      'bash',
      [gcMergedScript, '--dry-run', '--repo', sb.mainRepo, '--min-age-hours', '24'],
      { cwd: root, encoding: 'utf8', env: sandboxEnv },
    )
    assert.equal(dryRemote.status, 0, dryRemote.stderr)
    assert.match(dryRemote.stdout, /target=origin\/feat\/v5-aurora-rewrite/)
    assert.match(dryRemote.stdout, /\[DRY-RUN\]\s+.*wt-merged-ok/)
    assert.match(dryRemote.stdout, /\[SKIP:unmerged\]\s+.*wt-unmerged/)
    assert.ok(existsSync(mergedWt))
    assert.ok(existsSync(unmergedWt))

    // Remove origin/feat/v5-aurora-rewrite ref to verify fallback to local feat/v5-aurora-rewrite
    git(sb.mainRepo, ['update-ref', '-d', 'refs/remotes/origin/feat/v5-aurora-rewrite'])
    const dryLocal = spawnSync(
      'bash',
      [gcMergedScript, '--dry-run', '--repo', sb.mainRepo, '--min-age-hours', '24'],
      { cwd: root, encoding: 'utf8', env: sandboxEnv },
    )
    assert.equal(dryLocal.status, 0, dryLocal.stderr)
    assert.match(dryLocal.stdout, /target=feat\/v5-aurora-rewrite/)
    assert.match(dryLocal.stdout, /\[DRY-RUN\]\s+.*wt-merged-ok/)
    assert.match(dryLocal.stdout, /\[SKIP:unmerged\]\s+.*wt-unmerged/)
  } finally {
    sb.cleanup()
  }
})

test('gc-merged-worktrees.sh reclaims squash-merged ocv5-*/wt-* worktrees with gitignored donor symlinks while protecting unmerged, post-PR commits, and sessions/*', () => {
  const gcMergedScript = path.join(root, 'scripts/gc-merged-worktrees.sh')
  const sb = makeSandbox()
  try {
    const pastEpoch = Math.floor(Date.now() / 1000) - 48 * 3600
    const backdateWorktree = (wtPath: string) => {
      setOldTimes(wtPath, pastEpoch)
      const wtGitDir = git(wtPath, ['rev-parse', '--absolute-git-dir'])
      for (const f of ['HEAD', 'index', 'logs/HEAD']) {
        const p = path.join(wtGitDir, f)
        if (existsSync(p)) utimesSync(p, pastEpoch, pastEpoch)
      }
    }

    // Add .gitignore on main branch so node_modules (incl. symlinks) and dist/ are gitignored (matching real V5 repo)
    writeFileSync(path.join(sb.mainRepo, '.gitignore'), 'node_modules\nnode_modules/\ndist/\n')
    git(sb.mainRepo, ['add', '.gitignore'])
    git(sb.mainRepo, ['commit', '-m', 'chore: add gitignore'])
    git(sb.mainRepo, ['push', 'origin', 'feat/v5-aurora-rewrite'])

    // Donor node_modules directory outside worktree — must never be modified or unlinked
    const donorModules = path.join(sb.sandbox, 'donor-node-modules')
    mkdirSync(path.join(donorModules, 'pkg-a'), { recursive: true })
    writeFileSync(path.join(donorModules, 'pkg-a', 'index.js'), 'module.exports = 42;\n')

    // 1) Pure-Git squash-merged `ocv5-*` worktree with gitignored node_modules symlink, dist/, and cache stamp
    const squashOcv5Wt = path.join(sb.base, 'ocv5-1317-squash')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/ocv5-1317-squash',
      squashOcv5Wt,
      'feat/v5-aurora-rewrite',
    ])
    writeFileSync(
      path.join(squashOcv5Wt, 'squash-feature.ts'),
      'export const squashMerged = true;\n',
    )
    git(squashOcv5Wt, ['add', 'squash-feature.ts'])
    git(squashOcv5Wt, ['commit', '-m', 'feat: add squash feature'])
    symlinkSync(donorModules, path.join(squashOcv5Wt, 'node_modules'))
    mkdirSync(path.join(squashOcv5Wt, 'dist'), { recursive: true })
    writeFileSync(path.join(squashOcv5Wt, 'dist', 'out.js'), '// built\n')
    writeFileSync(path.join(squashOcv5Wt, '.v5-worktree-cache.json'), '{"donor":"sandbox"}\n')
    // Squash-merge into feat/v5-aurora-rewrite so squashOcv5Wt HEAD is NOT a commit ancestor
    git(sb.mainRepo, ['merge', '--squash', 'feat/ocv5-1317-squash'])
    git(sb.mainRepo, ['commit', '-m', 'feat: squash merge ocv5-1317 (#9901)'])
    git(sb.mainRepo, ['push', 'origin', 'feat/v5-aurora-rewrite'])
    backdateWorktree(squashOcv5Wt)

    // 2) Conflict-adjusted PR merged via exact 40-char headRefOid (patch-id differs from main)
    const prOidExactWt = path.join(sb.base, 'wt-pr-oid-exact')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/pr-oid-exact',
      prOidExactWt,
      'feat/v5-aurora-rewrite',
    ])
    writeFileSync(path.join(prOidExactWt, 'conflict-feature.ts'), 'export const v = 1;\n')
    git(prOidExactWt, ['add', 'conflict-feature.ts'])
    git(prOidExactWt, ['commit', '-m', 'feat: original PR head'])
    const exactMergedSha = git(prOidExactWt, ['rev-parse', 'HEAD'])
    // Land a conflict-adjusted commit on main so patch-id is intentionally different
    writeFileSync(
      path.join(sb.mainRepo, 'conflict-feature.ts'),
      'export const v = 2; // resolved on merge\n',
    )
    git(sb.mainRepo, ['add', 'conflict-feature.ts'])
    git(sb.mainRepo, ['commit', '-m', 'feat: conflict-resolved merge (#9902)'])
    git(sb.mainRepo, ['push', 'origin', 'feat/v5-aurora-rewrite'])
    backdateWorktree(prOidExactWt)

    // 3) Safety counterexample A: branch had a merged PR headRefOid, THEN added a local unpushed commit
    const prOidAheadWt = path.join(sb.base, 'wt-pr-oid-ahead')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/pr-oid-ahead',
      prOidAheadWt,
      'feat/v5-aurora-rewrite',
    ])
    writeFileSync(path.join(prOidAheadWt, 'ahead.ts'), 'export const step = 1;\n')
    git(prOidAheadWt, ['add', 'ahead.ts'])
    git(prOidAheadWt, ['commit', '-m', 'feat: merged step 1'])
    const staleMergedSha = git(prOidAheadWt, ['rev-parse', 'HEAD'])
    writeFileSync(
      path.join(prOidAheadWt, 'ahead.ts'),
      'export const step = 2; // unpushed follow-up\n',
    )
    git(prOidAheadWt, ['add', 'ahead.ts'])
    git(prOidAheadWt, ['commit', '-m', 'feat: unpushed follow-up after PR merge'])
    backdateWorktree(prOidAheadWt)

    // 4) Safety counterexample B: worktree nested inside workspace/sessions/* must NEVER be touched
    const sessionsDir = path.join(sb.base, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const sessionPrivateWt = path.join(sessionsDir, 'wt-session-private')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/session-private',
      sessionPrivateWt,
      'feat/v5-aurora-rewrite',
    ])
    backdateWorktree(sessionPrivateWt)

    // 5) Safety counterexample C: dirty squash-merged worktree must NEVER be deleted
    const dirtySquashWt = path.join(sb.base, 'ocv5-1317-dirty')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/ocv5-1317-dirty',
      dirtySquashWt,
      'feat/v5-aurora-rewrite',
    ])
    writeFileSync(path.join(dirtySquashWt, 'local-wip.ts'), 'wip\n')
    backdateWorktree(dirtySquashWt)

    const mergedOidsFile = path.join(sb.sandbox, 'merged-prs.json')
    writeFileSync(
      mergedOidsFile,
      JSON.stringify([{ headRefOid: exactMergedSha }, { headRefOid: staleMergedSha }]),
    )

    const applyRes = spawnSync(
      'bash',
      [gcMergedScript, '--apply', '--repo', sb.mainRepo, '--min-age-hours', '24'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...sandboxEnv, OC_GC_MERGED_OIDS_FILE: mergedOidsFile },
      },
    )
    assert.equal(applyRes.status, 0, `${applyRes.stdout}\n${applyRes.stderr}`)

    // Business outcomes:
    assert.equal(
      existsSync(squashOcv5Wt),
      false,
      'squash-merged ocv5-* worktree with donor symlink must be reclaimed',
    )
    assert.equal(
      existsSync(prOidExactWt),
      false,
      'exact headRefOid merged worktree must be reclaimed',
    )
    assert.equal(
      readFileSync(path.join(donorModules, 'pkg-a', 'index.js'), 'utf8'),
      'module.exports = 42;\n',
      'donor node_modules files must remain completely untouched',
    )

    // Protected / unsafe counterexamples must survive intact:
    assert.equal(
      existsSync(prOidAheadWt),
      true,
      'branch with post-PR local commit must NOT be deleted',
    )
    assert.match(applyRes.stdout, /\[SKIP:unmerged\]\s+.*wt-pr-oid-ahead/)
    assert.equal(
      existsSync(sessionPrivateWt),
      true,
      'workspace/sessions/* worktree must NEVER be touched',
    )
    assert.equal(existsSync(dirtySquashWt), true, 'dirty worktree must NEVER be deleted')
    assert.match(applyRes.stdout, /\[SKIP:dirty\]\s+.*ocv5-1317-dirty/)
  } finally {
    sb.cleanup()
  }
})

test('gc-merged-worktrees.sh ignores regular .egress-hash/.remote-relay-hash stamps, rejects symlink stamps, and tightens default min-age-hours from 24h to 6h when root disk >= 85%', () => {
  const gcMergedScript = path.join(root, 'scripts/gc-merged-worktrees.sh')
  const sb = makeSandbox()
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const tenHoursAgo = nowSec - 10 * 3600
    const threeHoursAgo = nowSec - 3 * 3600
    const thirtyHoursAgo = nowSec - 30 * 3600

    const backdate = (wtPath: string, epoch: number) => {
      setOldTimes(wtPath, epoch)
      const wtGitDir = git(wtPath, ['rev-parse', '--absolute-git-dir'])
      for (const f of ['HEAD', 'index', 'logs/HEAD']) {
        const p = path.join(wtGitDir, f)
        if (existsSync(p)) utimesSync(p, epoch, epoch)
      }
    }

    // 1) Merged worktree aged 10h containing untracked .egress-hash + .remote-relay-hash regular files
    const hashStampWt = path.join(sb.base, 'wt-hash-stamps-10h')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/hash-stamps-10h',
      hashStampWt,
      'feat/v5-aurora-rewrite',
    ])
    writeFileSync(path.join(hashStampWt, '.egress-hash'), 'aaa111\n')
    writeFileSync(path.join(hashStampWt, '.remote-relay-hash'), 'bbb222\n')
    utimesSync(path.join(hashStampWt, '.egress-hash'), tenHoursAgo, tenHoursAgo)
    utimesSync(path.join(hashStampWt, '.remote-relay-hash'), tenHoursAgo, tenHoursAgo)
    backdate(hashStampWt, tenHoursAgo)

    // 2) Merged worktree aged 3h (< 6h) — must remain protected as recent even under >= 85% disk pressure
    const young3hWt = path.join(sb.base, 'wt-young-3h')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/young-3h',
      young3hWt,
      'feat/v5-aurora-rewrite',
    ])
    backdate(young3hWt, threeHoursAgo)

    // 3) Safety counterexample: merged worktree aged 30h where .egress-hash is a symlink
    const externalTarget = path.join(sb.sandbox, 'must-not-unlink.txt')
    writeFileSync(externalTarget, 'precious-external-data\n')
    const symlinkStampWt = path.join(sb.base, 'wt-symlink-stamp')
    git(sb.mainRepo, [
      'worktree',
      'add',
      '-b',
      'feat/symlink-stamp',
      symlinkStampWt,
      'feat/v5-aurora-rewrite',
    ])
    symlinkSync(externalTarget, path.join(symlinkStampWt, '.egress-hash'))
    backdate(symlinkStampWt, thirtyHoursAgo)

    // A) Root disk 70% (< 85%), no --min-age-hours -> default 24h:
    //    hashStampWt is NOT dirty (stamps ignored), skipped as recent (10h < 24h); symlinkStampWt is dirty
    const lowDiskRes = spawnSync('bash', [gcMergedScript, '--dry-run', '--repo', sb.mainRepo], {
      cwd: root,
      encoding: 'utf8',
      env: { ...sandboxEnv, OC_GC_ROOT_DISK_USE_PCT: '70' },
    })
    assert.equal(lowDiskRes.status, 0, `${lowDiskRes.stdout}\n${lowDiskRes.stderr}`)
    assert.match(lowDiskRes.stdout, /minAgeHours=24 rootDiskPct=70/)
    assert.match(lowDiskRes.stdout, /\[SKIP:recent\]\s+.*wt-hash-stamps-10h/)
    assert.match(lowDiskRes.stdout, /\[SKIP:dirty\]\s+.*wt-symlink-stamp/)

    // B) Root disk 85% (>= 85%), explicit --min-age-hours 24 -> explicit flag still wins
    const explicitOverrideRes = spawnSync(
      'bash',
      [gcMergedScript, '--dry-run', '--repo', sb.mainRepo, '--min-age-hours', '24'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...sandboxEnv, OC_GC_ROOT_DISK_USE_PCT: '93' },
      },
    )
    assert.equal(explicitOverrideRes.status, 0, explicitOverrideRes.stderr)
    assert.match(explicitOverrideRes.stdout, /minAgeHours=24 rootDiskPct=93/)
    assert.match(explicitOverrideRes.stdout, /\[SKIP:recent\]\s+.*wt-hash-stamps-10h/)

    // C) Root disk 85% (>= 85%), no --min-age-hours -> auto-tightens to 6h and reclaims 10h worktree with hash stamps
    const highDiskApply = spawnSync('bash', [gcMergedScript, '--apply', '--repo', sb.mainRepo], {
      cwd: root,
      encoding: 'utf8',
      env: { ...sandboxEnv, OC_GC_ROOT_DISK_USE_PCT: '85' },
    })
    assert.equal(highDiskApply.status, 0, `${highDiskApply.stdout}\n${highDiskApply.stderr}`)
    assert.match(highDiskApply.stdout, /minAgeHours=6 rootDiskPct=85/)
    assert.equal(
      existsSync(hashStampWt),
      false,
      '10h merged worktree with only .egress-hash/.remote-relay-hash must be reclaimed under >=85% disk',
    )
    assert.equal(existsSync(young3hWt), true, '3h worktree (< 6h) must remain protected')
    assert.match(highDiskApply.stdout, /\[SKIP:recent\]\s+.*wt-young-3h/)
    assert.equal(
      existsSync(symlinkStampWt),
      true,
      'worktree with symlink .egress-hash must fail closed as dirty',
    )
    assert.equal(readFileSync(externalTarget, 'utf8'), 'precious-external-data\n')
  } finally {
    sb.cleanup()
  }
})

test('merged GC uses HEAD events, protects ignored data, open files, inbound links and reviewed identity', () => {
  const sb = makeSandbox()
  const gc = path.join(root, 'scripts/gc-merged-worktrees.sh')
  const run = (...args: string[]) => {
    const r = spawnSync('bash', [gc, '--repo', sb.mainRepo, '--min-age-hours', '6', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: sandboxEnv,
    })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    return r.stdout
  }
  try {
    writeFileSync(path.join(sb.mainRepo, '.gitignore'), '.env\nnode_modules/\n')
    git(sb.mainRepo, ['add', '.gitignore'])
    git(sb.mainRepo, ['commit', '-m', 'test ignore'])
    git(sb.mainRepo, ['push', 'origin', 'feat/v5-aurora-rewrite'])
    const add = (name: string, setup?: (wt: string) => void) => {
      const wt = path.join(sb.base, 'wt-' + name)
      git(sb.mainRepo, ['worktree', 'add', '-b', 'feat/' + name, wt])
      setup?.(wt)
      const old = Math.floor(Date.now() / 1000) - 48 * 3600
      setOldTimes(wt, old)
      const gd = git(wt, ['rev-parse', '--absolute-git-dir'])
      utimesSync(path.join(gd, 'HEAD'), old, old)
      // Rewriting the reflog during Git maintenance must not renew the TTL.
      utimesSync(path.join(gd, 'logs/HEAD'), new Date(), new Date())
      return wt
    }
    const ok = add('maintenance')
    const env = add('private', wt => writeFileSync(path.join(wt, '.env'), 'private'))
    const keep = add('donor')
    symlinkSync(keep, path.join(sb.mainRepo, 'node_modules'))
    const locked = add('locked')
    git(sb.mainRepo, ['worktree', 'lock', locked])
    const badLease = add('malformed', wt => writeFileSync(path.join(wt, '.oc-wt-lease.json'), '{'))
    const recent = add('event')
    const event = path.join(git(recent, ['rev-parse', '--absolute-git-dir']), 'logs/HEAD')
    writeFileSync(event, readFileSync(event, 'utf8').replace(/> \d+ /g, `> ${Math.floor(Date.now() / 1000)} `))
    const bad = add('badlog')
    writeFileSync(path.join(git(bad, ['rev-parse', '--absolute-git-dir']), 'logs/HEAD'), 'invalid\n')
    const unreviewed = add('unreviewed')
    const dry = run('--dry-run')
    assert.match(dry, /\[SKIP:recent\].*wt-event/)
    assert.match(dry, /\[SKIP:reflog\].*wt-badlog/)
    assert.match(dry, /\[SKIP:referenced\].*wt-donor/)
    assert.match(dry, /\[SKIP:ignored\].*wt-private/)
    const token = dry.match(/review=(wt-maintenance:\S+)/)?.[1]
    assert.ok(token)
    run('--apply', '--reviewed', token + '0')
    assert.ok(existsSync(ok))
    run('--apply', '--reviewed', token)
    assert.ok(!existsSync(ok))
    for (const w of [env, keep, locked, badLease, recent, bad, unreviewed]) assert.ok(existsSync(w))
    assert.equal(readFileSync(path.join(env, '.env'), 'utf8'), 'private')
  } finally {
    sb.cleanup()
  }
})

test('personal disk pressure, ticket, process, cache and release guards', () => {
  const tests = path.join(root, 'scripts/__tests__/test_merged_worktree_gc.py')
  const res = spawnSync('python3', ['-IB', tests], { encoding: 'utf8', cwd: root, env: sandboxEnv })
  assert.equal(res.status, 0, res.stderr + res.stdout)
})
