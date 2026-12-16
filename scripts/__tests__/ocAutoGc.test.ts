import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import type { LimitHitEvent } from '../../packages/kernel/src/index.js'
import {
  GC_LIMITS,
  GC_LIMIT_IDS,
  createAutoGcLimitRegistry,
  parseAutoGcArgs,
  runAutoGc,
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
})
