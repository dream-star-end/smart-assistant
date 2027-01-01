/** Bounded browser and container uploads: common byte and blob policy, distinct metadata and ownership checks. */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { sendJson } from '../http/primitives.js'
import { HttpError } from '../transport/requestBody.js'
import { StudioBlobTooLargeError, StudioQuotaError } from './blobs.js'
import { type StudioRequest, isHttpDisconnected, notFound } from './httpContext.js'
import { audioDurationMs } from './music/audioLength.js'
import { STUDIO_UPLOAD_MAX_BYTES } from './studioCapabilities.js'

export const UPLOAD_TYPES: Record<string, (b: Buffer) => boolean> = {
  'video/mp4': (b) =>
    b.length >= 16 &&
    b.toString('ascii', 4, 8) === 'ftyp' &&
    /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(b.toString('ascii', 8, 12)),
  'video/webm': (b) =>
    b.length >= 12 && b.readUInt32BE(0) === 0x1a45dfa3 && b.subarray(0, 128).includes('webm'),
  'image/png': (b) => b.length >= 8 && b.readUInt32BE(0) === 0x89504e47,
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) =>
    b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'audio/mpeg': (b) =>
    b.length >= 3 &&
    (b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)),
  'audio/wav': (b) =>
    b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE',
}
const MUSIC_AUDIO_TYPES = new Set(['audio/mpeg', 'audio/wav'])

const VIDEO_UPLOAD_MAX_BYTES = 128 * 1024 * 1024

function declaredSize(req: IncomingMessage, limit: number) {
  const declared = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(declared) || declared <= 0)
    throw new HttpError(411, 'LENGTH_REQUIRED', 'Content-Length is required')
  if (declared > limit)
    throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', `upload exceeds ${limit / 1024 / 1024} MB`)
  return declared
}

async function* exactBody(req: IncomingMessage, declared: number) {
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > declared) throw new HttpError(400, 'BAD_REQUEST', 'body longer than Content-Length')
    yield buf
  }
  if (total !== declared)
    throw new HttpError(400, 'BAD_REQUEST', 'body shorter than Content-Length')
}

async function readUpload(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const buf of exactBody(req, declaredSize(req, STUDIO_UPLOAD_MAX_BYTES))) chunks.push(buf)
  return Buffer.concat(chunks)
}

// The blob store reserves the exact Content-Length before consuming the first
// chunk. Never materialize a video in the gateway, even if its header is split.
export function projectVideo(req: IncomingMessage, mime: string) {
  if (mime !== 'video/mp4' && mime !== 'video/webm') return
  const maxBytes = declaredSize(req, VIDEO_UPLOAD_MAX_BYTES)
  async function* checked() {
    const head = Buffer.alloc(Math.min(128, maxBytes))
    let offset = 0
    let valid = false
    for await (const buf of exactBody(req, maxBytes)) {
      if (offset === head.length) {
        if (valid) yield buf
        continue
      }
      const copied = buf.copy(head, offset)
      offset += copied
      if (offset === head.length && UPLOAD_TYPES[mime]!(head)) {
        valid = true
        yield head
        if (buf.length > copied) yield buf.subarray(copied)
      }
    }
    if (!valid) throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'content does not match its type')
  }
  return { maxBytes, source: checked() }
}

function mapStoreError(err: unknown): never {
  if (err instanceof StudioQuotaError)
    throw new HttpError(413, 'STUDIO_QUOTA', 'media studio storage is full')
  if (err instanceof StudioBlobTooLargeError)
    throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', err.message)
  throw err
}

function uploadMime(req: IncomingMessage): string {
  return String(req.headers['content-type'] ?? '')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase()
}

function uploadName(req: IncomingMessage): string {
  const rawName = String(req.headers['x-filename'] ?? '')
  try {
    return (
      decodeURIComponent(rawName)
        .replace(/\p{Cc}/gu, '')
        .slice(0, 200) || 'upload'
    )
  } catch {
    return 'upload'
  }
}

function putUpload({ studio, user }: StudioRequest, mime: string, source: Buffer, id: string) {
  return studio.blobs
    .put({
      userId: BigInt(user.id),
      mime,
      maxBytes: source.length,
      source,
      ref: { kind: 'upload', id },
    })
    .catch(mapStoreError)
}

type UploadRequest = Pick<StudioRequest, 'req' | 'res' | 'studio' | 'tracker'> & {
  user: Pick<StudioRequest['user'], 'id'>
}

async function discardUpload(
  { studio, user }: UploadRequest,
  id: string,
  err: unknown,
): Promise<never> {
  // No row holds the upload then: give the bytes back without masking the original error.
  await studio.blobs.dropRefs(BigInt(user.id), { kind: 'upload', id }).catch(() => {})
  throw err
}

export async function uploadMusic(ctx: StudioRequest): Promise<void> {
  const {
    req,
    res,
    studio,
    tracker,
    url,
    user: { id: uid },
  } = ctx
  // My Music (0329): the uploader states they own the music or are licensed to use it.
  if (url.searchParams.get('rights') !== 'own_or_licensed')
    throw new HttpError(
      400,
      'MUSIC_RIGHTS_REQUIRED',
      'confirm you own this music or are licensed to use it',
    )
  const title = (url.searchParams.get('title') ?? '').trim()
  if (!title || title.length > 200)
    throw new HttpError(400, 'BAD_REQUEST', 'title must be 1..200 chars')
  const note = (url.searchParams.get('note') ?? '').trim().slice(0, 300)
  const mime = uploadMime(req)
  if (!MUSIC_AUDIO_TYPES.has(mime) || !UPLOAD_TYPES[mime])
    throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'upload an MP3 or WAV file')
  if (isHttpDisconnected(req, res)) return
  const release = tracker.begin('studio', res)
  try {
    const body = await readUpload(req)
    if (!UPLOAD_TYPES[mime]!(body))
      throw new HttpError(
        415,
        'STUDIO_UNSUPPORTED_MEDIA',
        'the file is not the audio type it claims',
      )
    const trackId = randomUUID()
    const stored = await putUpload(ctx, mime, body, trackId)
    const track = await studio.store
      .addUserTrack(uid, {
        id: trackId,
        title,
        blobSha: stored.sha,
        mime,
        rights: {
          statement: 'own_or_licensed',
          acceptedAt: new Date().toISOString(),
          ...(note ? { note } : {}),
        },
        // M1 follow-up: the real length, so length filters, the editor and compose can use it.
        durationMs: audioDurationMs(mime, body),
      })
      .catch((err) => discardUpload(ctx, trackId, err))
    sendJson(res, 201, { track })
  } finally {
    release()
  }
}

export async function uploadProjectAsset(ctx: UploadRequest, projectId: string): Promise<void> {
  const {
    req,
    res,
    studio,
    tracker,
    user: { id: uid },
  } = ctx
  if (!(await studio.store.projectOwned(uid, projectId))) throw notFound()
  const mime = uploadMime(req)
  const sniff = Object.hasOwn(UPLOAD_TYPES, mime) && UPLOAD_TYPES[mime]
  if (!sniff) throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'unsupported upload type')
  if (isHttpDisconnected(req, res)) return
  const release = tracker.begin('studio', res)
  try {
    const video = projectVideo(req, mime)
    const source = video?.source ?? (await readUpload(req))
    if (Buffer.isBuffer(source) && !sniff(source))
      throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'content does not match its type')
    const name = uploadName(req)
    const assetId = randomUUID()
    const stored = await studio.blobs.put({
      userId: BigInt(uid), mime, source, maxBytes: Number(req.headers['content-length']),
      ref: { kind: 'upload', id: assetId },
    }).catch(mapStoreError)
    try {
      const asset = await studio.store.addUploadAsset(uid, projectId, {
        assetId,
        name,
        blobSha: stored.sha,
        mime,
        bytes: stored.bytes,
      })
      sendJson(res, 201, { asset })
    } catch (err) {
      await discardUpload(ctx, assetId, err)
    }
  } finally {
    release()
  }
}
