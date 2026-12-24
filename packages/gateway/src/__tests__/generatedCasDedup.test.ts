/**
 * Tests for cold generated/ <-> uploads/ same-filesystem hardlink deduplication (OCV5-1587).
 * Run: npx tsx --test packages/gateway/src/__tests__/generatedCasDedup.test.ts
 */
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  COLD_DEDUP_DEFAULT_MIN_AGE_MS,
  COLD_DEDUP_DEFAULT_MIN_BYTES,
  deduplicateColdGeneratedCasFiles,
} from '../generatedCasDedup.js'

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')

describe('deduplicateColdGeneratedCasFiles (OCV5-1587)', () => {
  it('hardlinks cold immutable deliverables onto matching uploads/<sha>.<ext> with zero 404 and skips steady-state reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-cold-dedup-'))
    const generatedDir = join(root, 'generated')
    const casDir = join(root, 'uploads')
    await mkdir(join(generatedDir, 'releases'), { recursive: true })
    await mkdir(casDir, { recursive: true })

    try {
      const nowMs = Date.now()
      const coldDate = new Date(nowMs - COLD_DEDUP_DEFAULT_MIN_AGE_MS - 60_000)
      const freshDate = new Date(nowMs - 60_000)

      const payload = Buffer.alloc(COLD_DEDUP_DEFAULT_MIN_BYTES + 4096, 0x41)
      const digest = sha(payload)

      const casExe = join(casDir, `${digest}.exe`)
      const coldExe = join(generatedDir, 'releases', 'Clarvy-0.6.0.exe')
      const freshExe = join(generatedDir, 'releases', 'Clarvy-fresh.exe')
      const coldMd = join(generatedDir, 'report.md')
      const casMd = join(casDir, `${digest}.md`)
      const smallPayload = Buffer.from('tiny-pdf-content')
      const smallDigest = sha(smallPayload)
      const smallPdf = join(generatedDir, 'tiny.pdf')
      const casSmallPdf = join(casDir, `${smallDigest}.pdf`)

      await writeFile(casExe, payload)
      await writeFile(coldExe, payload)
      await writeFile(freshExe, payload)
      await writeFile(casMd, payload)
      await writeFile(coldMd, payload)
      await writeFile(casSmallPdf, smallPayload)
      await writeFile(smallPdf, smallPayload)

      await utimes(coldExe, coldDate, coldDate)
      await utimes(freshExe, freshDate, freshDate)
      await utimes(coldMd, coldDate, coldDate)
      await utimes(smallPdf, coldDate, coldDate)

      const casBefore = await lstat(casExe)
      const coldBefore = await lstat(coldExe)
      assert.notEqual(coldBefore.ino, casBefore.ino, 'initially distinct physical inodes')

      const pass1 = await deduplicateColdGeneratedCasFiles({
        generatedDir,
        casDir,
        nowMs,
      })

      assert.equal(pass1.deduplicatedFiles, 1)
      assert.equal(pass1.bytesFreed, payload.length)
      assert.equal(pass1.candidatesHashed, 1)

      const coldAfter = await lstat(coldExe)
      const casAfter = await lstat(casExe)
      assert.equal(coldAfter.ino, casAfter.ino, 'cold immutable .exe must now share CAS inode')
      assert.equal(coldAfter.nlink, 2)
      assert.equal(sha(await readFile(coldExe)), digest)

      // Fresh file, mutable .md, and below-minBytes file must remain independent inodes.
      assert.notEqual((await lstat(freshExe)).ino, casAfter.ino, 'fresh file must stay isolated')
      assert.notEqual((await lstat(coldMd)).ino, (await lstat(casMd)).ino, 'mutable .md must stay isolated')
      assert.notEqual((await lstat(smallPdf)).ino, (await lstat(casSmallPdf)).ino, 'small file below threshold skipped')

      // No leftover .tmp-dedup-* files.
      assert.equal((await readdir(join(generatedDir, 'releases'))).filter((n) => n.startsWith('.tmp-dedup-')).length, 0)

      // Second pass on already-hardlinked steady state must do ZERO file hashing.
      const pass2 = await deduplicateColdGeneratedCasFiles({
        generatedDir,
        casDir,
        nowMs,
      })
      assert.equal(pass2.deduplicatedFiles, 0)
      assert.equal(pass2.candidatesHashed, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('never links a corrupted CAS file over a healthy generated file and skips symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-cold-dedup-safety-'))
    const generatedDir = join(root, 'generated')
    const casDir = join(root, 'uploads')
    await mkdir(generatedDir, { recursive: true })
    await mkdir(casDir, { recursive: true })

    try {
      const nowMs = Date.now()
      const coldDate = new Date(nowMs - COLD_DEDUP_DEFAULT_MIN_AGE_MS - 60_000)

      const realPayload = Buffer.alloc(COLD_DEDUP_DEFAULT_MIN_BYTES + 128, 0x52)
      const digest = sha(realPayload)
      const corruptPayload = Buffer.alloc(realPayload.length, 0x00)

      const genPdf = join(generatedDir, 'paper.pdf')
      const corruptCasPdf = join(casDir, `${digest}.pdf`)
      const linkPdf = join(generatedDir, 'alias.pdf')

      await writeFile(genPdf, realPayload)
      await writeFile(corruptCasPdf, corruptPayload)
      await symlink(genPdf, linkPdf)
      await utimes(genPdf, coldDate, coldDate)

      const genBefore = await lstat(genPdf)
      const res = await deduplicateColdGeneratedCasFiles({
        generatedDir,
        casDir,
        nowMs,
      })

      assert.equal(res.deduplicatedFiles, 0)
      assert.equal(res.skippedErrors, 1)
      assert.equal((await lstat(genPdf)).ino, genBefore.ino)
      assert.equal(sha(await readFile(genPdf)), digest, 'healthy generated file must remain intact')
      assert.equal((await lstat(linkPdf)).isSymbolicLink(), true, 'symlink must not be touched')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('cleans up stale .tmp-dedup-* leftovers and respects shouldAbort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-cold-dedup-abort-'))
    const generatedDir = join(root, 'generated')
    const casDir = join(root, 'uploads')
    await mkdir(generatedDir, { recursive: true })
    await mkdir(casDir, { recursive: true })

    try {
      const nowMs = Date.now()
      const oldDate = new Date(nowMs - 2 * 60 * 60 * 1000)
      const payload = Buffer.alloc(COLD_DEDUP_DEFAULT_MIN_BYTES + 64, 0x33)
      const digest = sha(payload)
      await writeFile(join(casDir, `${digest}.png`), payload)
      const staleTmp = join(generatedDir, '.tmp-dedup-999-abc12345')
      await writeFile(staleTmp, 'orphan')
      await utimes(staleTmp, oldDate, oldDate)

      const aborted = await deduplicateColdGeneratedCasFiles({
        generatedDir,
        casDir,
        nowMs,
        shouldAbort: () => true,
      })
      assert.equal(aborted.staleTmpCleaned, 0)
      assert.equal(aborted.scannedFiles, 0)

      const cleaned = await deduplicateColdGeneratedCasFiles({
        generatedDir,
        casDir,
        nowMs,
      })
      assert.equal(cleaned.staleTmpCleaned, 1)
      assert.equal((await readdir(generatedDir)).includes('.tmp-dedup-999-abc12345'), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
