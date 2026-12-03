import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_BROKER_SPILL_MAX_AGE_MS,
  DEFAULT_BROKER_WAL_DANGLING_ATTEMPT_MAX_AGE_MS,
  DEFAULT_BROKER_WAL_MAX_AGE_MS,
  DEFAULT_CRON_NEEDS_CONFIRMATION_TAPE_MAX_AGE_MS,
  DEFAULT_TOOL_FAILURE_TMP_MAX_AGE_MS,
  gcCronOccurrenceTapes,
  gcExecEnvBrokerWal,
  gcToolFailureReportOrphanTmps,
  runRuntimeHygieneGc,
} from '../runtimeHygieneGc.js'

const HOUR_MS = 3600_000
const DAY_MS = 24 * HOUR_MS

async function setMtime(filepath: string, mtimeMs: number): Promise<void> {
  const sec = mtimeMs / 1000
  await utimes(filepath, sec, sec)
}

async function exists(filepath: string): Promise<boolean> {
  try {
    await stat(filepath)
    return true
  } catch {
    return false
  }
}

describe('runtimeHygieneGc: gcExecEnvBrokerWal', () => {
  it('reclaims expired closed WAL pairs, standalone results, >7d dangling attempts, and >48h spill/spill-owners while protecting fresh/in-flight files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-hygiene-wal-'))
    try {
      const nowMs = 1_800_000_000_000
      const walDir = join(root, 'exec-env-broker-wal')
      const spillDir = join(walDir, 'spill')
      const ownersDir = join(walDir, 'spill-owners')
      await mkdir(spillDir, { recursive: true })
      await mkdir(ownersDir, { recursive: true })

      // 1. Closed pair (>48h both) -> DELETE BOTH
      const oldPairAtt = join(walDir, 'idem-oldpair.attempt.json')
      const oldPairRes = join(walDir, 'idem-oldpair.result.json')
      await writeFile(oldPairAtt, '{"status":"started"}')
      await writeFile(oldPairRes, '{"status":"ok"}')
      await setMtime(oldPairAtt, nowMs - DEFAULT_BROKER_WAL_MAX_AGE_MS - HOUR_MS)
      await setMtime(oldPairRes, nowMs - DEFAULT_BROKER_WAL_MAX_AGE_MS - HOUR_MS)

      // 2. Closed pair where attempt is >48h but result is fresh (<48h) -> KEEP BOTH
      const mixedPairAtt = join(walDir, 'idem-mixed.attempt.json')
      const mixedPairRes = join(walDir, 'idem-mixed.result.json')
      await writeFile(mixedPairAtt, '{"status":"started"}')
      await writeFile(mixedPairRes, '{"status":"ok"}')
      await setMtime(mixedPairAtt, nowMs - DEFAULT_BROKER_WAL_MAX_AGE_MS - 2 * HOUR_MS)
      await setMtime(mixedPairRes, nowMs - 2 * HOUR_MS)

      // 3. Standalone expired result (>48h) -> DELETE
      const orphanRes = join(walDir, 'idem-orphanres.result.json')
      await writeFile(orphanRes, '{"status":"ok"}')
      await setMtime(orphanRes, nowMs - DEFAULT_BROKER_WAL_MAX_AGE_MS - HOUR_MS)

      // 4. Unclosed dangling attempt (3d old: >48h, <7d) -> KEEP (in-flight safety window)
      const recentDanglingAtt = join(walDir, 'idem-inflight.attempt.json')
      await writeFile(recentDanglingAtt, '{"status":"started"}')
      await setMtime(recentDanglingAtt, nowMs - 3 * DAY_MS)

      // 5. Unclosed dangling attempt (8d old: >7d) -> DELETE & count
      const staleDanglingAtt = join(walDir, 'idem-dangling-old.attempt.json')
      await writeFile(staleDanglingAtt, '{"status":"started"}')
      await setMtime(staleDanglingAtt, nowMs - DEFAULT_BROKER_WAL_DANGLING_ATTEMPT_MAX_AGE_MS - DAY_MS)

      // 6. spill/ and spill-owners/ (>48h -> DELETE; <48h -> KEEP)
      const oldSpillBin = join(spillDir, 'a'.repeat(64) + '.bin')
      const oldSpillMeta = join(spillDir, 'a'.repeat(64) + '.meta.json')
      const freshSpillBin = join(spillDir, 'b'.repeat(64) + '.bin')
      const oldOwners = join(ownersDir, 'blob_' + 'a'.repeat(64) + '.owners.json')
      const freshOwners = join(ownersDir, 'blob_' + 'b'.repeat(64) + '.owners.json')
      await writeFile(oldSpillBin, 'x'.repeat(512))
      await writeFile(oldSpillMeta, '{"bytes":512}')
      await writeFile(freshSpillBin, 'y'.repeat(512))
      await writeFile(oldOwners, '["session-1"]')
      await writeFile(freshOwners, '["session-2"]')
      await setMtime(oldSpillBin, nowMs - DEFAULT_BROKER_SPILL_MAX_AGE_MS - HOUR_MS)
      await setMtime(oldSpillMeta, nowMs - DEFAULT_BROKER_SPILL_MAX_AGE_MS - HOUR_MS)
      await setMtime(freshSpillBin, nowMs - HOUR_MS)
      await setMtime(oldOwners, nowMs - DEFAULT_BROKER_SPILL_MAX_AGE_MS - HOUR_MS)
      await setMtime(freshOwners, nowMs - HOUR_MS)

      // dryRun must mutate nothing
      const dry = await gcExecEnvBrokerWal({ homeDir: root, nowMs, dryRun: true })
      assert.equal(dry.errors.length, 0)
      assert.equal(dry.deletedWalClosedFiles, 3)
      assert.equal(dry.deletedDanglingAttempts, 1)
      assert.equal(dry.deletedSpillFiles, 3)
      assert.equal(dry.deletedFiles, 7)
      assert.equal(dry.skippedOpenAttempts, 1)
      assert.equal(dry.skippedFresh, 4)
      assert.equal(await exists(oldPairAtt), true)
      assert.equal(await exists(oldSpillBin), true)

      // Real run
      const res = await gcExecEnvBrokerWal({ homeDir: root, nowMs, dryRun: false })
      assert.equal(res.errors.length, 0)
      assert.equal(res.deletedWalClosedFiles, 3)
      assert.equal(res.deletedDanglingAttempts, 1)
      assert.equal(res.deletedSpillFiles, 3)
      assert.equal(res.deletedFiles, 7)
      assert.equal(res.skippedOpenAttempts, 1)
      assert.equal(res.skippedFresh, 4)
      assert.ok(res.reclaimedBytes > 512)

      assert.equal(await exists(oldPairAtt), false)
      assert.equal(await exists(oldPairRes), false)
      assert.equal(await exists(orphanRes), false)
      assert.equal(await exists(staleDanglingAtt), false)
      assert.equal(await exists(oldSpillBin), false)
      assert.equal(await exists(oldSpillMeta), false)
      assert.equal(await exists(oldOwners), false)

      assert.equal(await exists(mixedPairAtt), true)
      assert.equal(await exists(mixedPairRes), true)
      assert.equal(await exists(recentDanglingAtt), true)
      assert.equal(await exists(freshSpillBin), true)
      assert.equal(await exists(freshOwners), true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects symlinked exec-env-broker-wal, spill subdir, and symlinked WAL files without touching outside targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-hygiene-wal-sym-root-'))
    const outside = await mkdtemp(join(tmpdir(), 'oc-hygiene-wal-sym-out-'))
    try {
      const nowMs = 1_800_000_000_000
      const oldMs = nowMs - 30 * DAY_MS

      // Case 1: entire exec-env-broker-wal is a symlink -> reject & keep outside victim
      const outWal = join(outside, 'wal-target')
      await mkdir(outWal, { recursive: true })
      const outVictim = join(outWal, 'idem-victim.result.json')
      await writeFile(outVictim, '{"secret":true}')
      await setMtime(outVictim, oldMs)
      await symlink(outWal, join(root, 'exec-env-broker-wal'))

      const r1 = await gcExecEnvBrokerWal({ homeDir: root, nowMs })
      assert.equal(r1.deletedFiles, 0)
      assert.ok(r1.errors.length >= 1)
      assert.equal(await exists(outVictim), true)

      // Case 2: real wal dir, symlinked spill subdir + symlinked file inside wal dir
      await rm(join(root, 'exec-env-broker-wal'))
      const realWal = join(root, 'exec-env-broker-wal')
      await mkdir(realWal, { recursive: true })
      const outSpill = join(outside, 'spill-target')
      await mkdir(outSpill, { recursive: true })
      const outSpillVictim = join(outSpill, 'victim.bin')
      await writeFile(outSpillVictim, 'precious')
      await setMtime(outSpillVictim, oldMs)
      await symlink(outSpill, join(realWal, 'spill'))
      await symlink(outVictim, join(realWal, 'idem-link.result.json'))

      const r2 = await gcExecEnvBrokerWal({ homeDir: root, nowMs })
      assert.equal(r2.deletedFiles, 0)
      assert.ok(r2.errors.length >= 1)
      assert.equal(await exists(outSpillVictim), true)
      assert.equal(await exists(outVictim), true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('runtimeHygieneGc: cron needs_confirmation zombie tapes (>14d)', () => {
  it('reclaims >14d non-active needs_confirmation tapes while preserving <=14d confirmations and active occurrences', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-hygiene-cron-confirm-'))
    try {
      const nowMs = 1_800_000_000_000
      const tapesDir = join(root, 'cron', 'occurrence-tapes')
      const occDir = join(root, 'cron', 'occurrences')
      const settledDir = join(root, 'cron', 'occurrences-settled')
      await mkdir(tapesDir, { recursive: true })
      await mkdir(occDir, { recursive: true })
      await mkdir(settledDir, { recursive: true })

      // 1. Settled needs_confirmation >14d (20d old, absent from active occurrences/) -> RECLAIM
      await writeFile(
        join(settledDir, 'cron.zombie-20d.json'),
        JSON.stringify({ version: 1, deliveryId: 'cron.zombie-20d', state: 'needs_confirmation' }),
      )
      const fZombie = join(tapesDir, 'cron.zombie-20d.jsonl')
      await writeFile(fZombie, `${JSON.stringify({ ts: nowMs - 20 * DAY_MS, kind: 'text' })}\n`)
      await setMtime(fZombie, nowMs - DEFAULT_CRON_NEEDS_CONFIRMATION_TAPE_MAX_AGE_MS - 6 * DAY_MS)

      // 2. Settled needs_confirmation <=14d (10d old) -> KEEP
      await writeFile(
        join(settledDir, 'cron.recent-10d.json'),
        JSON.stringify({ version: 1, deliveryId: 'cron.recent-10d', state: 'needs_confirmation' }),
      )
      const fRecent = join(tapesDir, 'cron.recent-10d.jsonl')
      await writeFile(fRecent, `${JSON.stringify({ ts: nowMs - 10 * DAY_MS, kind: 'text' })}\n`)
      await setMtime(fRecent, nowMs - 10 * DAY_MS)

      // 3. Active occurrences/ needs_confirmation even at 30d -> MUST KEEP
      await writeFile(
        join(occDir, 'cron.active-30d.json'),
        JSON.stringify({ version: 1, deliveryId: 'cron.active-30d', state: 'needs_confirmation' }),
      )
      const fActive = join(tapesDir, 'cron.active-30d.jsonl')
      await writeFile(fActive, `${JSON.stringify({ ts: nowMs - 30 * DAY_MS, kind: 'text' })}\n`)
      await setMtime(fActive, nowMs - 30 * DAY_MS)

      // 4. Standalone needs_confirmation >14d -> RECLAIM; standalone delivered >14d -> KEEP
      const fStandaloneConfirm = join(tapesDir, 'cron.standalone-confirm-20d.jsonl')
      await writeFile(fStandaloneConfirm, `${JSON.stringify({ state: 'needs_confirmation' })}\n`)
      await setMtime(fStandaloneConfirm, nowMs - 20 * DAY_MS)

      const fStandaloneDelivered = join(tapesDir, 'cron.standalone-delivered-20d.jsonl')
      await writeFile(fStandaloneDelivered, `${JSON.stringify({ state: 'delivered' })}\n`)
      await setMtime(fStandaloneDelivered, nowMs - 20 * DAY_MS)

      const res = await gcCronOccurrenceTapes({ homeDir: root, nowMs })
      assert.equal(res.errors.length, 0)
      assert.equal(res.deletedFiles, 2)
      assert.equal(res.skippedActive, 2)
      assert.equal(res.skippedUnknown, 1)

      assert.equal(await exists(fZombie), false)
      assert.equal(await exists(fStandaloneConfirm), false)
      assert.equal(await exists(fRecent), true)
      assert.equal(await exists(fActive), true)
      assert.equal(await exists(fStandaloneDelivered), true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('runtimeHygieneGc: gcToolFailureReportOrphanTmps + runRuntimeHygieneGc', () => {
  it('cleans >1h orphan *.tmp-* across top-level, turn-observation, and diagnostics while keeping fresh/active files and rejecting symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-hygiene-tf-root-'))
    const outside = await mkdtemp(join(tmpdir(), 'oc-hygiene-tf-out-'))
    try {
      const nowMs = 1_800_000_000_000
      const staleMs = nowMs - DEFAULT_TOOL_FAILURE_TMP_MAX_AGE_MS - 60_000
      const freshMs = nowMs - 10 * 60_000

      const baseDir = join(root, 'tool-failure-report.d')
      const turnDir = join(baseDir, 'turn-observation')
      const diagDir = join(baseDir, 'diagnostics')
      await mkdir(turnDir, { recursive: true })
      await mkdir(diagDir, { recursive: true })

      const staleRootTmp = join(baseDir, 'rollup-1790738404390-434d9162.json.tmp-86-bb360cc8')
      const freshRootTmp = join(baseDir, 'rollup-1790738404391-99999999.json.tmp-86-11112222')
      const activeJson = join(baseDir, 'rollup-1790738404392-aaaa1111.json')
      const staleTurnTmp = join(turnDir, 'turn-1790738191961-e4e77456.json.tmp-86-fa04cbf3')
      const staleDiagTmp = join(diagDir, 'diag-1790738191961-deadbeef.json.tmp-86-12345678')
      const activeDiag = join(diagDir, 'diag-1790738191962-cafebabe.json')

      await writeFile(staleRootTmp, '')
      await writeFile(freshRootTmp, '')
      await writeFile(activeJson, '{"ok":true}')
      await writeFile(staleTurnTmp, '')
      await writeFile(staleDiagTmp, 'partial')
      await writeFile(activeDiag, '{"ok":true}')

      await setMtime(staleRootTmp, staleMs)
      await setMtime(freshRootTmp, freshMs)
      await setMtime(activeJson, staleMs)
      await setMtime(staleTurnTmp, staleMs)
      await setMtime(staleDiagTmp, staleMs)
      await setMtime(activeDiag, staleMs)

      // Symlinked tmp pointing outside must NOT be deleted
      const outsideVictim = join(outside, 'outside.json.tmp-1-abcd')
      await writeFile(outsideVictim, 'keep')
      await setMtime(outsideVictim, staleMs)
      await symlink(outsideVictim, join(baseDir, 'evil.json.tmp-1-abcd'))

      // End-to-end via unified runRuntimeHygieneGc
      const unified = await runRuntimeHygieneGc({ homeDir: root, nowMs })
      assert.equal(unified.errors.length, 0)
      assert.equal(unified.toolFailureOrphanTmps.deletedFiles, 3)
      assert.equal(unified.toolFailureOrphanTmps.skippedFresh, 1)
      assert.equal(unified.totalDeletedFiles, 3)

      assert.equal(await exists(staleRootTmp), false)
      assert.equal(await exists(staleTurnTmp), false)
      assert.equal(await exists(staleDiagTmp), false)
      assert.equal(await exists(freshRootTmp), true)
      assert.equal(await exists(activeJson), true)
      assert.equal(await exists(activeDiag), true)
      assert.equal(await exists(outsideVictim), true)

      // Direct symlinked diagnostics dir must fail closed and report error
      await rm(diagDir, { recursive: true, force: true })
      const outDiag = join(outside, 'diag-target')
      await mkdir(outDiag, { recursive: true })
      const outDiagVictim = join(outDiag, 'diag-victim.json.tmp-1-aaaa')
      await writeFile(outDiagVictim, '')
      await setMtime(outDiagVictim, staleMs)
      await symlink(outDiag, diagDir)

      const symRes = await gcToolFailureReportOrphanTmps({ homeDir: root, nowMs })
      assert.equal(symRes.deletedFiles, 0)
      assert.ok(symRes.errors.length >= 1)
      assert.equal(await exists(outDiagVictim), true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})
