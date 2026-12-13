/**
 * Multimodal Media Chunker & Format Helpers (OCV5-1225 Phase 1.2)
 *
 * Enforces gemini-embedding-2 modality rules:
 * - Images: image/png, image/jpeg (image/jpg normalized to image/jpeg)
 * - PDF: application/pdf, split into <= 6-page lossless chunks (1-based closed intervals)
 * - Audio: audio/mpeg (mp3), audio/wav (x-wav), audio/ogg, audio/mp4 (m4a/x-m4a)
 * - Short video: video/mp4, video/quicktime, duration <= 120s
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MEDIA_PDF_MAX_PAGES_PER_CHUNK = 6
export const MEDIA_VIDEO_MAX_DURATION_SEC = 120
export const MEDIA_DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024

export interface MediaChunk {
  mimeType: string
  data: Buffer
  pageStart: number | null
  pageEnd: number | null
}

export type PdfChunkSplitter = (
  filePath: string,
  maxPagesPerChunk: number,
) => Promise<{ chunks: MediaChunk[]; totalPages: number } | null>

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'video/x-quicktime': 'video/quicktime',
}

const SUPPORTED_MEDIA_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'application/pdf',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'video/mp4',
  'video/quicktime',
])

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
}

export function normalizeMediaMime(mimeType: string): string {
  const semi = mimeType.indexOf(';')
  const base = (semi >= 0 ? mimeType.slice(0, semi) : mimeType).trim().toLowerCase()
  if (!base) return ''
  return MIME_ALIASES[base] ?? base
}

export function isSupportedMediaMime(mimeType: string): boolean {
  const normalized = normalizeMediaMime(mimeType)
  return SUPPORTED_MEDIA_MIMES.has(normalized)
}

export function inferMediaMimeFromPath(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase()
  return EXT_TO_MIME[ext] ?? null
}

export function isVideoMediaMime(mimeType: string): boolean {
  const normalized = normalizeMediaMime(mimeType)
  return normalized === 'video/mp4' || normalized === 'video/quicktime'
}

// ── ISO BMFF / QuickTime MP4 mvhd Duration Parser ────────

interface IsoBoxHeader {
  type: string
  headerSize: number
  boxEnd: number
}

function readIsoBoxHeader(buf: Buffer, offset: number, limit: number): IsoBoxHeader | null {
  if (offset + 8 > limit) return null
  const size32 = buf.readUInt32BE(offset)
  const type = buf.toString('ascii', offset + 4, offset + 8)
  if (size32 === 0) {
    return { type, headerSize: 8, boxEnd: limit }
  }
  if (size32 === 1) {
    if (offset + 16 > limit) return null
    const size64 = buf.readBigUInt64BE(offset + 8)
    if (size64 < 16n || size64 > BigInt(Number.MAX_SAFE_INTEGER)) return null
    const boxEnd = offset + Number(size64)
    if (boxEnd > limit) return null
    return { type, headerSize: 16, boxEnd }
  }
  if (size32 < 8) return null
  const boxEnd = offset + size32
  if (boxEnd > limit) return null
  return { type, headerSize: 8, boxEnd }
}

function parseMvhdPayload(buf: Buffer, payloadStart: number, payloadEnd: number): number | null {
  if (payloadStart + 4 > payloadEnd) return null
  const version = buf.readUInt8(payloadStart)
  if (version === 0) {
    if (payloadStart + 20 > payloadEnd) return null
    const timescale = buf.readUInt32BE(payloadStart + 12)
    const duration = buf.readUInt32BE(payloadStart + 16)
    if (timescale === 0 || duration === 0xffffffff) return null
    return duration / timescale
  }
  if (version === 1) {
    if (payloadStart + 32 > payloadEnd) return null
    const timescale = buf.readUInt32BE(payloadStart + 20)
    const duration = buf.readBigUInt64BE(payloadStart + 24)
    if (timescale === 0 || duration === 0xffffffffffffffffn) return null
    const seconds = Number(duration) / timescale
    return Number.isFinite(seconds) ? seconds : null
  }
  return null
}

/**
 * Parse duration (in seconds) from an ISO BMFF (MP4 / QuickTime MOV) buffer
 * by locating `moov -> mvhd` (supports version 0 32-bit and version 1 64-bit).
 * Returns null if the buffer does not contain a valid `moov/mvhd` box.
 */
export function parseMp4DurationSeconds(buf: Buffer): number | null {
  let offset = 0
  const limit = buf.byteLength
  while (offset + 8 <= limit) {
    const box = readIsoBoxHeader(buf, offset, limit)
    if (!box || box.boxEnd <= offset) break
    if (box.type === 'moov') {
      let childOffset = offset + box.headerSize
      while (childOffset + 8 <= box.boxEnd) {
        const child = readIsoBoxHeader(buf, childOffset, box.boxEnd)
        if (!child || child.boxEnd <= childOffset) break
        if (child.type === 'mvhd') {
          return parseMvhdPayload(buf, childOffset + child.headerSize, child.boxEnd)
        }
        childOffset = child.boxEnd
      }
      return null
    }
    offset = box.boxEnd
  }
  return null
}

export async function probeVideoDurationWithFfprobe(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
    )
    const parsed = Number.parseFloat(stdout.trim())
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  } catch {
    return null
  }
}

// ── PDF Chunking (pypdf primary, Ghostscript fallback) ───

const PYPDF_SPLIT_SCRIPT = `
import json, os, sys
from pypdf import PdfReader, PdfWriter

src, max_pages_s, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
max_pages = int(max_pages_s)
reader = PdfReader(src)
total = len(reader.pages)
if total == 0:
    print(json.dumps({"totalPages": 0, "chunks": []}))
    sys.exit(0)
if total <= max_pages:
    print(json.dumps({"totalPages": total, "passthrough": True}))
    sys.exit(0)
chunks = []
for start in range(0, total, max_pages):
    end = min(start + max_pages, total)
    writer = PdfWriter()
    for idx in range(start, end):
        writer.add_page(reader.pages[idx])
    out_path = os.path.join(out_dir, f"chunk_{start + 1}_{end}.pdf")
    with open(out_path, "wb") as f:
        writer.write(f)
    chunks.append({"file": out_path, "pageStart": start + 1, "pageEnd": end})
print(json.dumps({"totalPages": total, "chunks": chunks}))
`.trim()

interface PyPdfSplitManifest {
  totalPages: number
  passthrough?: boolean
  chunks?: Array<{ file: string; pageStart: number; pageEnd: number }>
}

async function splitPdfWithPyPdf(
  filePath: string,
  maxPagesPerChunk: number,
  outDir: string,
): Promise<{ chunks: MediaChunk[]; totalPages: number } | null> {
  try {
    const { stdout } = await execFileAsync(
      'python3',
      ['-c', PYPDF_SPLIT_SCRIPT, filePath, String(maxPagesPerChunk), outDir],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    )
    const manifest = JSON.parse(stdout.trim()) as PyPdfSplitManifest
    if (!Number.isInteger(manifest.totalPages) || manifest.totalPages < 0) return null
    if (manifest.totalPages === 0) {
      return { chunks: [], totalPages: 0 }
    }
    if (manifest.passthrough) {
      const data = await readFile(filePath)
      return {
        totalPages: manifest.totalPages,
        chunks: [
          {
            mimeType: 'application/pdf',
            data,
            pageStart: 1,
            pageEnd: manifest.totalPages,
          },
        ],
      }
    }
    const entries = manifest.chunks ?? []
    const chunks: MediaChunk[] = []
    for (const entry of entries) {
      const data = await readFile(entry.file)
      chunks.push({
        mimeType: 'application/pdf',
        data,
        pageStart: entry.pageStart,
        pageEnd: entry.pageEnd,
      })
    }
    return { chunks, totalPages: manifest.totalPages }
  } catch {
    return null
  }
}

async function countPdfPagesWithGs(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'gs',
      [
        '-q',
        '-dNODISPLAY',
        '-dBATCH',
        '-dNOPAUSE',
        `--permit-file-read=${filePath}`,
        `-sPDFNAME=${filePath}`,
        '-c',
        'PDFNAME (r) file runpdfbegin pdfpagecount = quit',
      ],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
    )
    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const last = lines[lines.length - 1]
    if (!last || !/^\d+$/.test(last)) return null
    const count = Number.parseInt(last, 10)
    return Number.isInteger(count) && count > 0 ? count : null
  } catch {
    return null
  }
}

async function splitPdfWithGs(
  filePath: string,
  maxPagesPerChunk: number,
  outDir: string,
): Promise<{ chunks: MediaChunk[]; totalPages: number } | null> {
  const totalPages = await countPdfPagesWithGs(filePath)
  if (totalPages === null) return null
  if (totalPages === 0) return { chunks: [], totalPages: 0 }
  if (totalPages <= maxPagesPerChunk) {
    const data = await readFile(filePath)
    return {
      totalPages,
      chunks: [
        {
          mimeType: 'application/pdf',
          data,
          pageStart: 1,
          pageEnd: totalPages,
        },
      ],
    }
  }

  const chunks: MediaChunk[] = []
  try {
    for (let pageStart = 1; pageStart <= totalPages; pageStart += maxPagesPerChunk) {
      const pageEnd = Math.min(pageStart + maxPagesPerChunk - 1, totalPages)
      const outPath = join(outDir, `gs_chunk_${pageStart}_${pageEnd}.pdf`)
      await execFileAsync(
        'gs',
        [
          '-q',
          '-dNOPAUSE',
          '-dBATCH',
          '-sDEVICE=pdfwrite',
          `-dFirstPage=${pageStart}`,
          `-dLastPage=${pageEnd}`,
          `-sOutputFile=${outPath}`,
          filePath,
        ],
        { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      )
      const data = await readFile(outPath)
      chunks.push({
        mimeType: 'application/pdf',
        data,
        pageStart,
        pageEnd,
      })
    }
    return { chunks, totalPages }
  } catch {
    return null
  }
}

async function hasPdfHeaderSignature(filePath: string): Promise<boolean> {
  try {
    const buf = await readFile(filePath)
    const head = buf.subarray(0, Math.min(1024, buf.byteLength)).toString('latin1')
    return head.includes('%PDF-')
  } catch {
    return false
  }
}

/**
 * Default lossless PDF splitter: tries `python3` + `pypdf` first, then falls
 * back to Ghostscript (`gs -sDEVICE=pdfwrite`). Always cleans up temp files
 * in `finally`. Returns null if neither tool can process the PDF.
 */
export const defaultPdfChunkSplitter: PdfChunkSplitter = async (
  filePath: string,
  maxPagesPerChunk = MEDIA_PDF_MAX_PAGES_PER_CHUNK,
) => {
  if (!(await hasPdfHeaderSignature(filePath))) return null
  const safeMax =
    Number.isInteger(maxPagesPerChunk) && maxPagesPerChunk > 0
      ? maxPagesPerChunk
      : MEDIA_PDF_MAX_PAGES_PER_CHUNK
  const outDir = await mkdtemp(join(tmpdir(), 'oc-media-pdf-'))
  try {
    const pyResult = await splitPdfWithPyPdf(filePath, safeMax, outDir)
    if (pyResult !== null) return pyResult
    return await splitPdfWithGs(filePath, safeMax, outDir)
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
