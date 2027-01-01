import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readMediaEvidence, type MediaChunk, type MediaSearchHit } from '@openclaude/storage'
import { mediaProbeEnvironment } from '@openclaude/storage/launch'
import type { MediaEvidence } from './taskMediaDelivery.js'

const run = promisify(execFile)
type Preview = MediaEvidence['preview']

function pageIn(text: string) {
  return [...text.matchAll(/(?:第\s*(\d+)\s*(?:页|张幻灯片)|\b(?:page|slide)\s*(\d+)\b)/giu)]
    .map(m => Number(m[1] ?? m[2]))
}

function secondsIn(text: string) {
  const offsets: number[] = []
  for (const m of text.matchAll(/(?<![\d:])(?:(\d+):)?(\d{1,2}):([0-5]\d(?:\.\d+)?)(?!\d)|(?:(\d+)\s*分(?:钟)?\s*)?(\d+(?:\.\d+)?)\s*秒/gu)) {
    offsets.push(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? m[4] ?? 0) * 60 + Number(m[3] ?? m[5]))
  }
  return offsets
}

// Observations name *source* positions. The converters only see the matched
// slice, so normalize to its local page/second, never seek in the full file.
export function previewPoint(chunk: MediaChunk, raw: string, facts = '') {
  const query = raw.normalize('NFKC')
  const tail = /末页|最后一页|最后一张幻灯片|片尾|结尾|末尾|最后一帧|last (?:frame|page|slide)/iu.test(query)
  const head = /首页|第一页|第一张幻灯片|片头|开头|第一帧|first (?:frame|page|slide)/iu.test(query)
  if (chunk.mimeType === 'application/pdf') {
    const { pageStart: first, pageEnd: last } = chunk
    if (!first || !last || first > last) return
    const pages = pageIn(query)
    const pick = (xs: number[]) => xs.find(n => n >= first && n <= last)
    const page = pages.length ? pick(pages) : tail ? last : head ? first : pick(pageIn(facts)) ?? first
    if (!page) return
    return { page, local: page - first + 1 } as const
  }
  if (!chunk.mimeType.startsWith('video/')) return
  const start = chunk.startSec ?? 0
  const end = chunk.endSec
  const pick = (xs: number[]) => xs.find(n => Number.isFinite(n) && n >= start && (end == null || n < end))
  const times = secondsIn(query)
  const at = times.length ? pick(times) : tail && end != null ? Math.max(start, end - 0.2)
    : head ? start : pick(secondsIn(facts)) ?? (end == null ? start : (start + end) / 2)
  if (at == null || (end != null && end <= start)) return
  return { at, local: at - start } as const
}

/** One temporary image, not a new user upload, cache item or authority.
 * The caller rechecks the source before using the bytes on every attempt. */
export async function mediaPreview(
  hit: MediaSearchHit, query: string, facts: string | undefined, signal: AbortSignal, verified?: MediaChunk,
): Promise<Preview> {
  if (signal.aborted || !(hit.mimeType.startsWith('video/') || hit.pageStart)) return
  let dir: string | undefined
  try {
    // The caller may reuse this exact hit's already hash-verified in-turn
    // conversion. Never replace a stale slice with one of a similar type.
    const chunk = verified ?? await readMediaEvidence(hit, signal)
    if (!chunk || signal.aborted || chunk.pageStart !== hit.pageStart || chunk.pageEnd !== hit.pageEnd ||
      chunk.startSec !== hit.startSec || chunk.endSec !== hit.endSec) return
    const video = hit.mimeType.startsWith('video/')
    if (video ? !chunk.mimeType.startsWith('video/') : chunk.mimeType !== 'application/pdf') return
    const point = previewPoint(chunk, query, facts)
    if (!point) return
    dir = await mkdtemp(join(tmpdir(), 'oc-memory-preview-'))
    const options = {
      signal, cwd: dir, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' as const,
      env: { ...mediaProbeEnvironment(), HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8' },
    }
    // No user path, filename, metadata or inherited provider credentials in
    // converter arguments/environment. Only a fixed, private local input.
    await writeFile(join(dir, 'input'), chunk.data, { mode: 0o600, signal })
    let data: Buffer
    let caption: string
    if ('page' in point) {
      const n = String(point.local)
      data = (await run('pdftoppm', [
        '-singlefile', '-f', n, '-l', n, '-scale-to', '1536', '-png', 'input',
      ], options)).stdout
      const type = hit.mimeType === 'application/pdf' ? 'PDF' : '文档转 PDF 后'
      caption = `${type}第 ${point.page} 页渲染图，仅此页`
    } else {
      const frame = async (second: number) => (await run('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
        '-threads', '1', '-ss', String(second), '-i', 'input', '-map', '0:v:0',
        '-an', '-sn', '-frames:v', '1', '-map_metadata', '-1', '-vf',
        "scale='min(iw,1280)':'min(ih,1280)':force_original_aspect_ratio=decrease",
        '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
      ], options)).stdout
      let offset = point.local
      data = await frame(offset)
      // A low frame-rate clip may have no frame strictly after its requested
      // tail offset. Step back inside the same slice, never into another hit.
      if (!data.length && offset > 0 && !signal.aborted) {
        offset = Math.max(0, offset - 1)
        data = await frame(offset)
      }
      caption = `视频约 ${Number(((chunk.startSec ?? 0) + offset).toFixed(2))} 秒处的单帧，不代表整段视频或音轨`
    }
    if (!signal.aborted && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
      return { mime: 'image/png', data, caption }
    }
  } catch {
    // Missing converter, cancellation or broken material: keep any verified
    // text evidence; never drop the user's turn or emit paths in diagnostics.
    return
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
