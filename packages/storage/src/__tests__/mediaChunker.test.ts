import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'

import {
  MEDIA_DEFAULT_MAX_FILE_BYTES,
  MEDIA_PDF_MAX_PAGES_PER_CHUNK,
  MEDIA_VIDEO_MAX_DURATION_SEC,
  defaultPdfChunkSplitter,
  inferMediaMimeFromPath,
  isSupportedMediaMime,
  normalizeMediaMime,
  parseMp4DurationSeconds,
} from '../mediaChunker.js'

const execFileAsync = promisify(execFile)

function makeBox(type: string, payload: Buffer, useExtendedSize = false): Buffer {
  if (useExtendedSize) {
    const header = Buffer.alloc(16)
    header.writeUInt32BE(1, 0)
    header.write(type, 4, 4, 'ascii')
    header.writeBigUInt64BE(BigInt(16 + payload.byteLength), 8)
    return Buffer.concat([header, payload])
  }
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.byteLength, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function buildMp4WithMvhdV0(timescale: number, duration: number, extendedMoov = false): Buffer {
  const ftyp = makeBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isommp41', 'binary'))
  const mvhdPayload = Buffer.alloc(100)
  mvhdPayload.writeUInt8(0, 0) // version 0
  mvhdPayload.writeUInt32BE(timescale, 12)
  mvhdPayload.writeUInt32BE(duration, 16)
  const mvhd = makeBox('mvhd', mvhdPayload)
  const moov = makeBox('moov', mvhd, extendedMoov)
  return Buffer.concat([ftyp, moov])
}

function buildMp4WithMvhdV1(timescale: number, duration: bigint): Buffer {
  const ftyp = makeBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isommp41', 'binary'))
  const mvhdPayload = Buffer.alloc(112)
  mvhdPayload.writeUInt8(1, 0) // version 1
  mvhdPayload.writeUInt32BE(timescale, 20)
  mvhdPayload.writeBigUInt64BE(duration, 24)
  const mvhd = makeBox('mvhd', mvhdPayload)
  const moov = makeBox('moov', mvhd)
  return Buffer.concat([ftyp, moov])
}

async function createSyntheticPdf(filePath: string, pageCount: number): Promise<void> {
  const script = `
import sys
from pypdf import PdfWriter
out_path, pages = sys.argv[1], int(sys.argv[2])
w = PdfWriter()
for _ in range(pages):
    w.add_blank_page(width=200, height=200)
with open(out_path, "wb") as f:
    w.write(f)
`
  await execFileAsync('python3', ['-c', script, filePath, String(pageCount)])
}

async function countPdfPages(buf: Buffer, workDir: string, name: string): Promise<number> {
  const p = join(workDir, name)
  await writeFile(p, buf)
  const { stdout } = await execFileAsync('python3', [
    '-c',
    'import sys; from pypdf import PdfReader; print(len(PdfReader(sys.argv[1]).pages))',
    p,
  ])
  return Number.parseInt(stdout.trim(), 10)
}

describe('mediaChunker', () => {
  it('exports gemini-embedding-2 media limit constants', () => {
    assert.equal(MEDIA_PDF_MAX_PAGES_PER_CHUNK, 6)
    assert.equal(MEDIA_VIDEO_MAX_DURATION_SEC, 120)
    assert.equal(MEDIA_DEFAULT_MAX_FILE_BYTES, 20 * 1024 * 1024)
  })

  it('normalizes MIME aliases, casing, and parameters', () => {
    assert.equal(normalizeMediaMime('IMAGE/JPG'), 'image/jpeg')
    assert.equal(normalizeMediaMime('image/png; charset=binary'), 'image/png')
    assert.equal(normalizeMediaMime('audio/mp3'), 'audio/mpeg')
    assert.equal(normalizeMediaMime('audio/x-wav'), 'audio/wav')
    assert.equal(normalizeMediaMime('audio/m4a'), 'audio/mp4')
    assert.equal(normalizeMediaMime('audio/x-m4a'), 'audio/mp4')
    assert.equal(normalizeMediaMime('audio/ogg; codecs=opus'), 'audio/ogg')
    assert.equal(normalizeMediaMime('   '), '')
  })

  it('validates supported MIME types and rejects unsupported formats', () => {
    for (const supported of [
      'image/png',
      'image/jpeg',
      'image/jpg',
      'application/pdf',
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/ogg',
      'audio/mp4',
      'audio/m4a',
      'audio/x-m4a',
      'video/mp4',
      'video/quicktime',
    ]) {
      assert.equal(isSupportedMediaMime(supported), true, `expected ${supported} to be supported`)
    }

    for (const unsupported of [
      'image/webp',
      'image/gif',
      'video/webm',
      'text/plain',
      'application/octet-stream',
      '',
    ]) {
      assert.equal(
        isSupportedMediaMime(unsupported),
        false,
        `expected ${unsupported} to be unsupported`,
      )
    }
  })

  it('infers canonical MIME types from file paths', () => {
    assert.equal(inferMediaMimeFromPath('/uploads/photo.PNG'), 'image/png')
    assert.equal(inferMediaMimeFromPath('/uploads/photo.jpg'), 'image/jpeg')
    assert.equal(inferMediaMimeFromPath('/uploads/photo.jpeg'), 'image/jpeg')
    assert.equal(inferMediaMimeFromPath('/uploads/report.pdf'), 'application/pdf')
    assert.equal(inferMediaMimeFromPath('/uploads/clip.mp3'), 'audio/mpeg')
    assert.equal(inferMediaMimeFromPath('/uploads/clip.wav'), 'audio/wav')
    assert.equal(inferMediaMimeFromPath('/uploads/clip.ogg'), 'audio/ogg')
    assert.equal(inferMediaMimeFromPath('/uploads/clip.m4a'), 'audio/mp4')
    assert.equal(inferMediaMimeFromPath('/uploads/video.mp4'), 'video/mp4')
    assert.equal(inferMediaMimeFromPath('/uploads/video.mov'), 'video/quicktime')
    assert.equal(inferMediaMimeFromPath('/uploads/readme.txt'), null)
    assert.equal(inferMediaMimeFromPath('/uploads/anim.webp'), null)
  })

  it('parses MP4/MOV duration from ISO BMFF moov->mvhd v0 (32-bit) and v1 (64-bit)', () => {
    const v0Short = buildMp4WithMvhdV0(1000, 45_500)
    assert.equal(parseMp4DurationSeconds(v0Short), 45.5)

    const v0Long = buildMp4WithMvhdV0(600, 600 * 185, true)
    assert.equal(parseMp4DurationSeconds(v0Long), 185)

    // v1 with 64-bit duration exceeding 32-bit uint max (4_294_967_295)
    const timescale = 90_000
    const duration64 = BigInt(timescale) * 50_000n
    const v1Large = buildMp4WithMvhdV1(timescale, duration64)
    assert.equal(parseMp4DurationSeconds(v1Large), 50_000)

    const v1Short = buildMp4WithMvhdV1(1000, 95_000n)
    assert.equal(parseMp4DurationSeconds(v1Short), 95)

    // Invalid / malformed / sentinel buffers fail-soft to null
    assert.equal(parseMp4DurationSeconds(Buffer.alloc(0)), null)
    assert.equal(parseMp4DurationSeconds(Buffer.from('not an mp4 file')), null)
    assert.equal(parseMp4DurationSeconds(buildMp4WithMvhdV0(0, 1000)), null)
    assert.equal(parseMp4DurationSeconds(buildMp4WithMvhdV0(1000, 0xffffffff)), null)
  })

  it('splits a real 13-page PDF into 6-page lossless chunks (1-6, 7-12, 13-13)', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'oc-pdf-chunker-test-'))
    try {
      const pdf13 = join(workDir, 'thirteen.pdf')
      await createSyntheticPdf(pdf13, 13)

      const res = await defaultPdfChunkSplitter(pdf13, MEDIA_PDF_MAX_PAGES_PER_CHUNK)
      assert.ok(res !== null, 'expected splitter to succeed on valid 13-page PDF')
      assert.equal(res.totalPages, 13)
      assert.equal(res.chunks.length, 3)

      assert.deepEqual(
        res.chunks.map((c) => [c.mimeType, c.pageStart, c.pageEnd]),
        [
          ['application/pdf', 1, 6],
          ['application/pdf', 7, 12],
          ['application/pdf', 13, 13],
        ],
      )

      const pageCounts = await Promise.all([
        countPdfPages(res.chunks[0].data, workDir, 'verify-1.pdf'),
        countPdfPages(res.chunks[1].data, workDir, 'verify-2.pdf'),
        countPdfPages(res.chunks[2].data, workDir, 'verify-3.pdf'),
      ])
      assert.deepEqual(pageCounts, [6, 6, 1])

      // Small PDF (<= 6 pages) passes through as a single chunk [1..4]
      const pdf4 = join(workDir, 'four.pdf')
      await createSyntheticPdf(pdf4, 4)
      const small = await defaultPdfChunkSplitter(pdf4, MEDIA_PDF_MAX_PAGES_PER_CHUNK)
      assert.ok(small !== null)
      assert.equal(small.totalPages, 4)
      assert.equal(small.chunks.length, 1)
      assert.equal(small.chunks[0].pageStart, 1)
      assert.equal(small.chunks[0].pageEnd, 4)

      // Corrupt PDF fails soft with null
      const corrupt = join(workDir, 'corrupt.pdf')
      await writeFile(corrupt, Buffer.from('not-a-valid-pdf'))
      const bad = await defaultPdfChunkSplitter(corrupt, MEDIA_PDF_MAX_PAGES_PER_CHUNK)
      assert.equal(bad, null)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})
