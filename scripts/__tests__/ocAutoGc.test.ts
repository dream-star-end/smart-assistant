import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import type { LimitHitEvent } from '../../packages/kernel/src/index.js'
import {
  GC_LIMITS,
  GC_LIMIT_IDS,
  assertNoSymlinkEscape,
  createAutoGcLimitRegistry,
  parseAutoGcArgs,
  runAutoGc,
  main as runAutoGcCliMain,
} from '../oc-auto-gc.js'

const DAY_MS = 86_400_000

function touchFile(filePath: string, content: string | Buffer, mtimeMs: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  const d = new Date(mtimeMs)
  utimesSync(filePath, d, d)
}

describe('oc-auto-gc safe disk governance', () => {
  test('registers all GC limits in LimitRegistry with non-empty engineering rationale', () => {
    const reg = createAutoGcLimitRegistry()
    assert.equal(GC_LIMITS.length, 6)
    assert.equal(reg.resolve(GC_LIMIT_IDS.tempLogsRetentionDays), 7)
    assert.equal(reg.resolve(GC_LIMIT_IDS.staleArtifactsRetentionDays), 14)
    assert.equal(reg.resolve(GC_LIMIT_IDS.buildCacheRetentionDays), 7)
    for (const decl of reg.list()) {
      assert.equal(decl.tier, 'L0_physical')
      assert.ok(decl.rationale.length >= 20)
    }
  })

  test('defaults strictly to dry-run and deletes nothing until explicit --apply', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-dry-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const parsed = parseAutoGcArgs(['--root', root])
    assert.equal(parsed.apply, false)

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const oldLog = path.join(root, 'logs', 'old.log')
    const freshLog = path.join(root, 'logs', 'fresh.log')
    touchFile(oldLog, 'x'.repeat(200), nowMs - 10 * DAY_MS)
    touchFile(freshLog, 'y'.repeat(100), nowMs - 1 * DAY_MS)

    const dry = runAutoGc({ root, nowMs })
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.plannedDeletions.length, 1)
    assert.equal(dry.plannedDeletions[0]?.path, oldLog)
    assert.equal(dry.deletedPaths.length, 0)
    assert.equal(dry.reclaimedBytes, 0)
    assert.equal(dry.reclaimableBytes, 200)
    assert.equal(existsSync(oldLog), true)
    assert.equal(existsSync(freshLog), true)
    assert.ok(dry.limitHits.some((h) => h.limitId === GC_LIMIT_IDS.tempLogsRetentionDays))

    const asyncHits: LimitHitEvent[] = []
    const applied = runAutoGc({
      root,
      apply: true,
      nowMs,
      onLimitHit: (ev) => {
        asyncHits.push(ev)
      },
    })
    assert.equal(applied.mode, 'apply')
    assert.deepEqual(applied.deletedPaths, [oldLog])
    assert.equal(applied.reclaimedBytes, 200)
    assert.equal(existsSync(oldLog), false)
    assert.equal(existsSync(freshLog), true)
    return new Promise<void>((resolve) => {
      queueMicrotask(() => {
        assert.ok(asyncHits.some((h) => h.limitId === GC_LIMIT_IDS.tempLogsRetentionDays))
        resolve()
      })
    })
  })

  test('enforces byte cap by evicting oldest eligible build cache files first', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-bytes-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const oldest = path.join(root, '.cache', 'a-oldest.bin')
    const middle = path.join(root, '.cache', 'b-middle.bin')
    const newest = path.join(root, '.cache', 'c-newest.bin')
    touchFile(oldest, Buffer.alloc(600), nowMs - 3 * DAY_MS)
    touchFile(middle, Buffer.alloc(600), nowMs - 2 * DAY_MS)
    touchFile(newest, Buffer.alloc(600), nowMs - 1 * DAY_MS)

    const report = runAutoGc({
      root,
      apply: true,
      nowMs,
      limitOverrides: { [GC_LIMIT_IDS.buildCacheMaxBytes]: 1000 },
    })

    assert.equal(report.deletedPaths.length, 2)
    assert.equal(existsSync(oldest), false)
    assert.equal(existsSync(middle), false)
    assert.equal(existsSync(newest), true)
    assert.equal(report.reclaimedBytes, 1200)
    assert.ok(report.limitHits.some((h) => h.limitId === GC_LIMIT_IDS.buildCacheMaxBytes))
  })

  test('NEVER deletes dirty git worktrees, active live/donor release dirs, or database files', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-protect-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const oldMtime = nowMs - 30 * DAY_MS

    // 1. Dirty git worktree inside a target directory
    const dirtyRepo = path.join(root, 'artifacts', 'wt-dirty')
    mkdirSync(dirtyRepo, { recursive: true })
    execFileSync('git', ['init', '-q', dirtyRepo])
    const dirtyFile = path.join(dirtyRepo, 'untracked-work.log')
    touchFile(dirtyFile, 'important-uncommitted-change', oldMtime)

    // 2. Active release directories (live & donor symlinks + real target dirs)
    const relLiveTarget = path.join(root, 'artifacts', 'rel-active-live')
    const relDonorTarget = path.join(root, 'artifacts', 'rel-active-donor')
    const liveFile = path.join(relLiveTarget, 'server.js')
    const donorFile = path.join(relDonorTarget, 'server.js')
    touchFile(liveFile, 'live-release-code', oldMtime)
    touchFile(donorFile, 'donor-release-code', oldMtime)
    symlinkSync(relLiveTarget, path.join(root, 'live'))
    symlinkSync(relDonorTarget, path.join(root, 'donor'))

    // 3. Database files and pgdata directory inside logs/artifacts
    const sqliteDb = path.join(root, 'logs', 'sessions.sqlite')
    const sqliteWal = path.join(root, 'logs', 'sessions.sqlite-wal')
    const sqlDump = path.join(root, 'artifacts', 'backup.sql')
    const pgFile = path.join(root, 'artifacts', 'pgdata', 'PG_VERSION')
    touchFile(sqliteDb, 'SQLite format 3', oldMtime)
    touchFile(sqliteWal, 'wal-bytes', oldMtime)
    touchFile(sqlDump, 'CREATE TABLE t(id int);', oldMtime)
    touchFile(pgFile, '16\n', oldMtime)

    // 4. One genuinely disposable stale artifact file
    const disposable = path.join(root, 'artifacts', 'old-bundle.tar.gz')
    touchFile(disposable, 'stale-tar', oldMtime)

    const report = runAutoGc({ root, apply: true, nowMs })

    // Only the genuinely disposable stale artifact is removed
    assert.deepEqual(report.deletedPaths, [disposable])
    assert.equal(existsSync(disposable), false)

    // All protected assets survive intact
    assert.equal(existsSync(dirtyFile), true)
    assert.equal(existsSync(liveFile), true)
    assert.equal(existsSync(donorFile), true)
    assert.equal(existsSync(sqliteDb), true)
    assert.equal(existsSync(sqliteWal), true)
    assert.equal(existsSync(sqlDump), true)
    assert.equal(existsSync(pgFile), true)

    const reasons = new Set(report.protectedSkipped.map((s) => s.reason))
    assert.ok(reasons.has('dirty_git_worktree'))
    assert.ok(reasons.has('active_release_dir'))
    assert.ok(reasons.has('database_file'))
  })

  test('rejects targets that escape the governed root directory', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-escape-'))
    const outside = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-outside-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    })

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const outsideFile = path.join(outside, 'victim.log')
    touchFile(outsideFile, 'must-not-delete', nowMs - 30 * DAY_MS)

    const report = runAutoGc({
      root,
      apply: true,
      nowMs,
      targets: [{ category: 'temp-logs', dir: outside }],
    })
    assert.equal(report.deletedPaths.length, 0)
    assert.equal(existsSync(outsideFile), true)
    assert.ok(report.protectedSkipped.some((s) => s.reason === 'outside_root'))
  })

  test('P0 #01: rejects intermediate symlink segments so external files and empty dirs are never deleted', (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-p01-root-'))
    const outside = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-p01-outside-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    })

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const outsideOldLog = path.join(outside, 'logs', 'old.log')
    const outsideEmptyDir = path.join(outside, 'logs', 'empty-sub')
    touchFile(outsideOldLog, 'external-valuable-log', nowMs - 30 * DAY_MS)
    mkdirSync(outsideEmptyDir, { recursive: true })

    // root/tmp is a symlink pointing outside root; default target is root/tmp/logs
    symlinkSync(outside, path.join(root, 'tmp'))

    const directCheck = assertNoSymlinkEscape(root, path.join(root, 'tmp', 'logs', 'old.log'))
    assert.equal(directCheck.ok, false)
    if (!directCheck.ok) {
      assert.equal(directCheck.reason, 'symlink_skipped')
    }

    const report = runAutoGc({ root, apply: true, nowMs })
    assert.equal(report.deletedPaths.length, 0)
    assert.equal(report.plannedDeletions.length, 0)
    assert.equal(existsSync(outsideOldLog), true)
    assert.equal(existsSync(outsideEmptyDir), true)
    assert.ok(report.protectedSkipped.some((s) => s.reason === 'symlink_skipped'))
  })

  test('P0 #02: protects PG data dirs, .git metadata, and live/rel-* release roots via ancestor chain', (t) => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-p02-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const oldMtime = nowMs - 30 * DAY_MS

    // 1. Custom target pointing directly inside pgdata/global & postgresql.conf cluster
    const pgGlobalFile = path.join(base, 'pgdata', 'global', '1262')
    touchFile(path.join(base, 'pgdata', 'PG_VERSION'), '16\n', oldMtime)
    touchFile(pgGlobalFile, 'pg-catalog-binary', oldMtime)

    const customPgClusterFile = path.join(base, 'db-cluster', 'global', '16384')
    touchFile(path.join(base, 'db-cluster', 'postgresql.conf'), 'port = 5432\n', oldMtime)
    touchFile(customPgClusterFile, 'pg-table-binary', oldMtime)

    const pgReport = runAutoGc({
      root: base,
      apply: true,
      nowMs,
      targets: [
        { category: 'stale-artifacts', dir: path.join(base, 'pgdata', 'global') },
        { category: 'stale-artifacts', dir: path.join(base, 'db-cluster', 'global') },
      ],
    })
    assert.equal(pgReport.deletedPaths.length, 0)
    assert.equal(existsSync(pgGlobalFile), true)
    assert.equal(existsSync(customPgClusterFile), true)
    assert.ok(pgReport.protectedSkipped.some((s) => s.reason === 'database_file'))

    // 2. Custom target pointing directly inside a clean git repository's .git/objects
    const cleanRepo = path.join(base, 'clean-repo')
    mkdirSync(cleanRepo, { recursive: true })
    execFileSync('git', ['init', '-q', cleanRepo])
    const gitObjFile = path.join(cleanRepo, '.git', 'objects', 'aa', 'deadbeef')
    touchFile(gitObjFile, 'git-object-bytes', oldMtime)

    const gitReport = runAutoGc({
      root: base,
      apply: true,
      nowMs,
      targets: [{ category: 'build-cache', dir: path.join(cleanRepo, '.git', 'objects') }],
    })
    assert.equal(gitReport.deletedPaths.length, 0)
    assert.equal(existsSync(gitObjFile), true)
    assert.ok(gitReport.protectedSkipped.some((s) => s.reason === 'git_metadata'))

    // 3. root itself is a `live` symlink, its resolved release dir, or a `rel-*` directory
    const deployHost = path.join(base, 'deploy-host')
    const activeTargetDir = path.join(deployHost, 'releases', 'slot-alpha')
    const activeLog = path.join(activeTargetDir, 'logs', 'server.log')
    touchFile(activeLog, 'active-release-log', oldMtime)
    const liveLink = path.join(deployHost, 'live')
    symlinkSync(activeTargetDir, liveLink)

    const liveRootReport = runAutoGc({ root: liveLink, apply: true, nowMs })
    assert.equal(liveRootReport.deletedPaths.length, 0)
    assert.equal(existsSync(activeLog), true)
    assert.ok(liveRootReport.protectedSkipped.some((s) => s.reason === 'active_release_dir'))

    const resolvedTargetRootReport = runAutoGc({ root: activeTargetDir, apply: true, nowMs })
    assert.equal(resolvedTargetRootReport.deletedPaths.length, 0)
    assert.equal(existsSync(activeLog), true)
    assert.ok(
      resolvedTargetRootReport.protectedSkipped.some((s) => s.reason === 'active_release_dir'),
    )

    const relNamedDir = path.join(deployHost, 'releases', 'rel-20261216-abc')
    const relNamedLog = path.join(relNamedDir, 'logs', 'server.log')
    touchFile(relNamedLog, 'rel-dir-log', oldMtime)
    const relNamedReport = runAutoGc({ root: relNamedDir, apply: true, nowMs })
    assert.equal(relNamedReport.deletedPaths.length, 0)
    assert.equal(existsSync(relNamedLog), true)
    assert.ok(relNamedReport.protectedSkipped.some((s) => s.reason === 'active_release_dir'))
  })

  test('P0 #03: skips deletion with skipped_toctou on post-scan log rotation, git dirtying, or live switch', (t) => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-p03-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))

    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    const oldMtime = nowMs - 20 * DAY_MS

    // 1. Log rotated/replaced in-place after scan, before unlink
    const rotateRoot = path.join(base, 'rotate-root')
    const rotatedLog = path.join(rotateRoot, 'logs', 'app.log')
    touchFile(rotatedLog, 'old-log-payload', oldMtime)

    const rotateReport = runAutoGc({
      root: rotateRoot,
      apply: true,
      nowMs,
      beforeApplyDelete: (candidate) => {
        if (candidate.path === rotatedLog) {
          unlinkSync(rotatedLog)
          touchFile(rotatedLog, 'fresh-rotated-log-payload', nowMs - 1000)
        }
      },
    })
    assert.equal(rotateReport.deletedPaths.length, 0)
    assert.equal(existsSync(rotatedLog), true)
    assert.equal(readFileSync(rotatedLog, 'utf8'), 'fresh-rotated-log-payload')
    assert.ok(rotateReport.protectedSkipped.some((s) => s.reason === 'skipped_toctou'))

    // 2. Clean git repo becomes dirty after scan, before unlink
    const repoRoot = path.join(base, 'repo-toctou')
    mkdirSync(repoRoot, { recursive: true })
    execFileSync('git', ['init', '-q', repoRoot])
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'Test'])
    writeFileSync(path.join(repoRoot, '.gitignore'), 'logs/\n')
    execFileSync('git', ['-C', repoRoot, 'add', '.gitignore'])
    execFileSync('git', ['-C', repoRoot, 'commit', '-q', '-m', 'init'])
    const repoLog = path.join(repoRoot, 'logs', 'old.log')
    touchFile(repoLog, 'stale-ignored-log', oldMtime)

    const dirtyToctouReport = runAutoGc({
      root: repoRoot,
      apply: true,
      nowMs,
      beforeApplyDelete: (candidate) => {
        if (candidate.path === repoLog) {
          writeFileSync(path.join(repoRoot, 'uncommitted-feature.ts'), 'export const x = 1\n')
        }
      },
    })
    assert.equal(dirtyToctouReport.deletedPaths.length, 0)
    assert.equal(existsSync(repoLog), true)
    assert.ok(dirtyToctouReport.protectedSkipped.some((s) => s.reason === 'skipped_toctou'))

    // 3. live symlink switches onto candidate's directory after scan, before unlink
    const liveSwitchRoot = path.join(base, 'live-switch-root')
    const bundleDir = path.join(liveSwitchRoot, 'artifacts', 'candidate-slot')
    const bundleFile = path.join(bundleDir, 'old-bundle.tar.gz')
    touchFile(bundleFile, 'bundle-bytes', oldMtime)

    const liveSwitchReport = runAutoGc({
      root: liveSwitchRoot,
      apply: true,
      nowMs,
      beforeApplyDelete: (candidate) => {
        if (candidate.path === bundleFile) {
          symlinkSync(bundleDir, path.join(liveSwitchRoot, 'live'))
        }
      },
    })
    assert.equal(liveSwitchReport.deletedPaths.length, 0)
    assert.equal(existsSync(bundleFile), true)
    assert.ok(liveSwitchReport.protectedSkipped.some((s) => s.reason === 'skipped_toctou'))
  })

  test('reports missingTargets count and emits zero-target warning when all targets are not_found', (t) => {
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'oc-auto-gc-missing-'))
    t.after(() => rmSync(emptyRoot, { recursive: true, force: true }))

    const report = runAutoGc({ root: emptyRoot })
    assert.equal(report.scannedFiles, 0)
    assert.equal(report.targetCount, 7)
    assert.equal(report.missingTargets.length, 7)
    assert.equal(report.protectedSkipped.length, 0)

    const logs: string[] = []
    const warns: string[] = []
    const origLog = console.log
    const origWarn = console.warn
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
    console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '))
    try {
      const code = runAutoGcCliMain(['--dry-run', '--root', emptyRoot])
      assert.equal(code, 0)
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
    assert.equal(logs.length, 1)
    assert.match(logs[0]!, /scanned=0 .* missingTargets=7/)
    assert.equal(warns.length, 1)
    assert.match(warns[0]!, /WARN: zero target directories matched .* \(missingTargets=7\/7\)/)

    // Partial match: 1 existing target + 1 missing target -> logs missingTargets=1 without zero-target WARN
    touchFile(
      path.join(emptyRoot, 'host-memory', 'sample.jsonl'),
      '{"ok":true}\n',
      Date.now() - DAY_MS,
    )
    logs.length = 0
    warns.length = 0
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
    console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '))
    try {
      const code = runAutoGcCliMain([
        '--dry-run',
        '--root',
        emptyRoot,
        '--target',
        'temp-logs:host-memory',
        '--target',
        'temp-logs:missing-dir',
      ])
      assert.equal(code, 0)
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
    assert.equal(logs.length, 1)
    assert.match(logs[0]!, /scanned=1 .* missingTargets=1/)
    assert.equal(warns.length, 0)
  })
})
