import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  MEDIA_DEFAULT_MAX_FILE_BYTES, MEDIA_PDF_MAX_PAGES_PER_CHUNK, type MediaChunk, OFFICE_MIME,
  defaultPdfChunkSplitter, isSupportedMediaMime,
} from './mediaChunker.js'
import { mediaProbeEnvironment } from './storageRuntimeSettings.js'
import { TIMELINE_BYTES, timeline, timelineChunks } from './mediaTimeline.js'
import type { IndexMediaOptions, MediaSearchHit } from './mediaVectorStore.js'

type Locator = Pick<MediaSearchHit, 'filePath' | 'sha256' | 'mimeType' | 'pageStart' | 'pageEnd' | 'startSec' | 'endSec'>
const run = promisify(execFile)

// Only render native OOXML packages, not renamed files, macros, embedded
// objects, or documents that would require opening external resources.
const inspect = String.raw`
import io,sys,zipfile,xml.etree.ElementTree as ET
remaining=128*1024*1024
def verify(src,workbook=False):
    global remaining
    with zipfile.ZipFile(src) as archive:
        items=archive.infolist()
        remaining-=sum(i.file_size for i in items)
        if len(items)>10000 or remaining<0:
            sys.exit(1)
        names=set()
        for item in items:
            name=item.filename.lower()
            if name in names or '..' in name or name.startswith('/') or 'vbaproject' in name or '/externallinks/' in name:
                sys.exit(1)
            names.add(name)
            if '/embeddings/' in name and not item.is_dir():
                # A native chart often includes a spreadsheet, but never
                # execute opaque OLE objects, macros or nested packages.
                if workbook or not name.endswith('.xlsx'):
                    sys.exit(1)
                verify(io.BytesIO(archive.read(item)),True)
            if name.endswith(('.xml','.rels')):
                raw=archive.read(item)
                if b'<!DOCTYPE' in raw or b'<!ENTITY' in raw or b'\x00' in raw:
                    sys.exit(1)
                if name.endswith('.rels'):
                    for child in ET.fromstring(raw):
                        if child.get('TargetMode','').lower()=='external' and not child.get('Type','').endswith('/hyperlink'):
                            sys.exit(1)
        if '[content_types].xml' not in names or (workbook and 'xl/workbook.xml' not in names):
            sys.exit(1)
verify(sys.argv[1])
`

async function renderOffice(src: string, dir: string, signal?: AbortSignal) {
  const opts = { cwd: dir, env: { ...mediaProbeEnvironment(), HOME: dir, LANG: 'C.UTF-8' }, signal, timeout: 90_000 }
  await run('python3', ['-I', '-S', '-c', inspect, src], opts)
  await run('libreoffice', [
    `-env:UserInstallation=${pathToFileURL(join(dir, 'profile')).href}`,
    '--headless', '--convert-to', 'pdf', '--outdir', dir, src,
  ], opts)
  return join(dir, 'source.pdf')
}

export function mediaBytes(mime: string) {
  return timeline(mime) ? TIMELINE_BYTES : MEDIA_DEFAULT_MAX_FILE_BYTES
}

/** Never re-open an untrusted path while a converter is running. */
export async function prepareMedia(
  path: string, mime: string, data: Buffer, opts?: IndexMediaOptions, only?: Locator,
): Promise<{ ok: true; chunks: MediaChunk[] } | { ok: false; reason: string }> {
  if (mime.startsWith('image/')) return { ok: true, chunks: [{ data, mimeType: mime, pageStart: null, pageEnd: null }] }
  const dir = await mkdtemp(join(tmpdir(), 'oc-media-'))
  try {
    const office = Object.entries(OFFICE_MIME).find(([, value]) => value === mime)?.[0]
    const src = join(dir, `source${office ?? (mime === 'application/pdf' ? '.pdf' : '.bin')}`)
    await writeFile(src, data, { signal: opts?.signal })
    if (timeline(mime)) {
      const probe = opts?.videoDurationProbe
      const chunks = await timelineChunks(src, dir, mime, data, {
        signal: opts?.signal, maxSec: opts?.maxVideoDurationSec, only,
        probe: probe && (() => probe(path, mime)),
      })
      if (!chunks) return { ok: false, reason: mime.startsWith('video/') ? 'video_duration_exceeded' : 'audio_split_unavailable' }
      return { ok: true, chunks }
    }
    const pdf = office ? await renderOffice(src, dir, opts?.signal) : src
    const split = await (opts?.pdfSplitter ?? defaultPdfChunkSplitter)(pdf, MEDIA_PDF_MAX_PAGES_PER_CHUNK, opts?.signal)
    if (!split) return { ok: false, reason: 'pdf_split_unavailable' }
    if (!split.chunks.length) return { ok: false, reason: 'empty_pdf' }
    return { ok: true, chunks: split.chunks }
  } catch {
    return { ok: false, reason: opts?.signal?.aborted ? 'cancelled' : 'media_conversion_failed' }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function snapshot(path: string, limit: number, signal?: AbortSignal) {
  if (await realpath(path) !== path) return null
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile() || !before.size || before.size > limit) return null
    const data = Buffer.alloc(before.size)
    for (let offset = 0; offset < before.size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(data, offset, before.size - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    const after = await stat(path)
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeMs !== after.ctimeMs || await realpath(path) !== path) return null
    return data
  } finally {
    await file.close()
  }
}

/** Materialize only a verified source. Caller must check current scope both
 * before reading and before forwarding the result to a provider. */
export async function readMediaEvidence(hit: Locator, signal?: AbortSignal): Promise<MediaChunk | null> {
  if (signal?.aborted || !isSupportedMediaMime(hit.mimeType)) return null
  try {
    const data = await snapshot(hit.filePath, mediaBytes(hit.mimeType), signal)
    if (!data || createHash('sha256').update(data).digest('hex') !== hit.sha256) return null
    const result = await prepareMedia(hit.filePath, hit.mimeType, data, { signal }, hit)
    if (!result.ok || signal?.aborted) return null
    return result.chunks.find(chunk => chunk.pageStart === hit.pageStart && chunk.pageEnd === hit.pageEnd &&
      chunk.startSec === hit.startSec && chunk.endSec === hit.endSec) ?? null
  } catch {
    return null
  }
}
