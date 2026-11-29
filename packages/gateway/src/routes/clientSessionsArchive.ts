/**
 * Client session archive, immutable payload streaming, tape records, and live-frames route handlers.
 * Split out of routes/clientSessions.ts (OCV5-928).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isClientMessageId, isLiveUnitsEnabled } from '@openclaude/protocol'
import {
  listTurnTapeRecords,
  readArchivedMessages,
  readClientSessionLiveFrames,
  readClientSessionLiveUnits,
  readLiveOrTapeFramePayload,
  type readTapeRecordPayloadChunk,
  type readUserMessagePayload,
} from '@openclaude/storage'
import { parseByteRange } from '../httpRange.js'
import type { ClientSessionsHttpIo } from './clientSessions.js'

interface ImmutablePayloadHead {
  msgId: string
  role: string
  contentSha256: string
  totalBytes: number
}

interface ImmutablePayloadSlice {
  bytes: Buffer | string
  nextOffset: number
}

function waitForStreamDrain(res: ServerResponse): Promise<boolean> {
  return new Promise<boolean>((resolveDrain) => {
    const finish = (value: boolean) => {
      res.off('drain', onDrain)
      res.off('close', onClose)
      res.off('error', onClose)
      resolveDrain(value)
    }
    const onDrain = () => finish(true)
    const onClose = () => finish(false)
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
  })
}

async function streamImmutablePayload(opts: {
  io: ClientSessionsHttpIo
  req: IncomingMessage
  res: ServerResponse
  readHead: () => Promise<ImmutablePayloadHead | null>
  readSlice: (
    head: ImmutablePayloadHead,
    offset: number,
    maxBytes: number,
  ) => Promise<ImmutablePayloadSlice | null>
  changedError: string
}): Promise<void> {
  const { io, req, res } = opts
  const head = await opts.readHead()
  if (!head) {
    io.sendJson(res, 404, { error: 'not found' })
    return
  }
  const rawRange = req.headers.range
  const rangeHeader = Array.isArray(rawRange) ? rawRange[0] : rawRange
  const range = parseByteRange(rangeHeader, head.totalBytes)
  const start = range?.start ?? 0
  const endExclusive = range ? range.end + 1 : head.totalBytes
  const contentLength = Math.max(0, endExclusive - start)
  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': contentLength,
    'Accept-Ranges': 'bytes',
    ETag: `"${head.contentSha256}"`,
    ..._immutableRecordIdHeaders(head.msgId),
    'X-OpenClaude-Record-Role': head.role,
    'X-OpenClaude-Content-Sha256': head.contentSha256,
    ...(range
      ? { 'Content-Range': `bytes ${start}-${endExclusive - 1}/${head.totalBytes}` }
      : {}),
  })
  if (req.method === 'HEAD' || contentLength === 0) {
    res.end()
    return
  }
  let offset = start
  while (offset < endExclusive && !res.destroyed) {
    const slice = await opts.readSlice(head, offset, Math.min(1024 * 1024, endExclusive - offset))
    if (!slice) {
      res.destroy(new Error(opts.changedError))
      return
    }
    offset = slice.nextOffset
    if (!res.write(slice.bytes)) {
      if (res.destroyed || !(await waitForStreamDrain(res))) return
    }
  }
  if (!res.destroyed) res.end()
}

export function handleTapePayloadRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  sessId: string,
  tapeId: string,
  ordinalRaw: string,
  readChunk: typeof readTapeRecordPayloadChunk,
): boolean {
  const recordOrdinal = Number(ordinalRaw)
  const userId = io.getUserId(req)
  const isReadMethod = req.method === 'GET' || req.method === 'HEAD'
  if (!isReadMethod || !Number.isSafeInteger(recordOrdinal)) {
    io.sendJson(res, isReadMethod ? 400 : 405, {
      error: isReadMethod ? 'invalid ordinal' : 'method not allowed',
    })
    return true
  }
  streamImmutablePayload({
    io,
    req,
    res,
    readHead: () => readChunk(sessId, userId, tapeId, recordOrdinal, 0, 1),
    readSlice: async (head, offset, maxBytes) => {
      const part = await readChunk(sessId, userId, tapeId, recordOrdinal, offset, maxBytes)
      if (
        !part ||
        part.start !== offset ||
        part.endExclusive <= offset ||
        part.contentSha256 !== head.contentSha256 ||
        part.totalBytes !== head.totalBytes
      ) {
        return null
      }
      return { bytes: part.chunk, nextOffset: part.endExclusive }
    },
    changedError: 'immutable tape payload changed during stream',
  }).catch((error: unknown) => {
    if (!res.headersSent) io.sendJson(res, 500, { error: 'tape payload read failed' })
    else res.destroy(error instanceof Error ? error : new Error(String(error)))
  })
  return true
}

export function handleUserMessagePayloadRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  sessId: string,
  userId: string,
  msgId: string,
  readHead: () => ReturnType<typeof readUserMessagePayload>,
  readSliceChunk: typeof readUserMessagePayload,
): boolean {
  streamImmutablePayload({
    io,
    req,
    res,
    readHead,
    readSlice: async (head, offset, maxBytes) => {
      const part = await readSliceChunk(sessId, userId, msgId, offset, maxBytes)
      if (
        !part ||
        part.offset !== offset ||
        part.payload.length === 0 ||
        part.msgId !== head.msgId ||
        part.role !== head.role ||
        part.contentSha256 !== head.contentSha256 ||
        part.totalBytes !== head.totalBytes
      ) {
        return null
      }
      return { bytes: part.payload, nextOffset: offset + part.payload.length }
    },
    changedError: 'immutable user payload changed during stream',
  }).catch((error: unknown) => {
    if (!res.headersSent) io.sendJson(res, 500, { error: 'user payload read failed' })
    else res.destroy(error instanceof Error ? error : new Error(String(error)))
  })
  return true
}

export function handleTapeRecordsRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
  tapeId: string,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const cursorRaw = Number(url.searchParams.get('cursor'))
  const limitRaw = Number(url.searchParams.get('limit'))
  const cursor = Number.isSafeInteger(cursorRaw) && cursorRaw > 0 ? cursorRaw : 0
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 200
  const beforeRaw = url.searchParams.get('before')
  let before: number | null | undefined
  if (beforeRaw !== null) {
    if (beforeRaw === 'tail') before = null
    else {
      const parsed = Number(beforeRaw)
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        io.sendJson(res, 400, { error: 'before must be tail or a positive ordinal' })
        return true
      }
      before = parsed
    }
  }
  listTurnTapeRecords(sessId, userId, tapeId, cursor, limit, before)
    .then((result) =>
      result ? io.sendJson(res, 200, result) : io.sendJson(res, 404, { error: 'not found' }),
    )
    .catch(() => io.sendJson(res, 500, { error: 'tape records read failed' }))
  return true
}

export function handleArchivePageRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const { beforeSeq, limit } = _parseArchiveQuery(
    url.searchParams.get('before'),
    url.searchParams.get('limit'),
  )
  readArchivedMessages(sessId, userId, beforeSeq, limit, { view: 'timeline' })
    .then((r) => io.sendJson(res, 200, r))
    .catch(() => io.sendJson(res, 500, { error: 'archive read failed' }))
  return true
}

export function handleLiveFramePayloadRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const recordId = url.searchParams.get('recordId')
  const sha256 = url.searchParams.get('sha256')
  readLiveOrTapeFramePayload(sessId, userId, { recordId, sha256 })
    .then((row) =>
      row ? io.sendJson(res, 200, row) : io.sendJson(res, 404, { error: 'not found' }),
    )
    .catch(() => io.sendJson(res, 500, { error: 'live frame payload read failed' }))
  return true
}

function handleLiveUnitsView(
  io: ClientSessionsHttpIo,
  res: ServerResponse,
  url: URL,
  sessId: string,
  userId: string,
): boolean {
  const nRaw = url.searchParams.get('n')
  const n = nRaw === null ? 20 : Number(nRaw)
  if (!Number.isSafeInteger(n) || n < 1 || n > 80) {
    io.sendJson(res, 400, { error: 'invalid live units window' })
    return true
  }
  readClientSessionLiveUnits(sessId, userId, {
    n,
    before: url.searchParams.get('before'),
    group: url.searchParams.get('group'),
    nestedBefore: url.searchParams.get('nestedBefore'),
  })
    .then((page) =>
      page ? io.sendJson(res, 200, page) : io.sendJson(res, 404, { error: 'not found' }),
    )
    .catch(() => io.sendJson(res, 500, { error: 'live units read failed' }))
  return true
}

function parseLiveFramesQuery(url: URL):
  | {
      ok: true
      after: number
      limit: number
      seekTail: boolean
      afterSeq: number
      clientMessageId?: string
      streamKey?: string
    }
  | { ok: false; error: string } {
  const afterSeqRaw = url.searchParams.get('afterSeq')
  const afterSeq = afterSeqRaw === null ? 0 : Number(afterSeqRaw)
  const clientMessageId = url.searchParams.get('dispatch') ?? undefined
  const streamKey = url.searchParams.get('streamKey') ?? undefined
  if (
    !Number.isSafeInteger(afterSeq) ||
    afterSeq < 0 ||
    (clientMessageId !== undefined && !isClientMessageId(clientMessageId)) ||
    (streamKey !== undefined && !/^dispatch:[0-9a-f-]{36}:[1-9][0-9]*$/i.test(streamKey))
  ) {
    return { ok: false, error: 'invalid session snapshot cursor' }
  }
  const afterRaw = url.searchParams.get('after')
  const limitRaw = url.searchParams.get('limit')
  const seekRaw = url.searchParams.get('seek')
  const after = afterRaw === null ? 0 : Number(afterRaw)
  const limit = limitRaw === null ? 200 : Number(limitRaw)
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 500 ||
    (seekRaw !== null && seekRaw !== 'tail')
  ) {
    return { ok: false, error: 'invalid live frame cursor' }
  }
  return { ok: true, after, limit, seekTail: seekRaw === 'tail', afterSeq, clientMessageId, streamKey }
}

export function handleLiveFramesRoute(
  io: ClientSessionsHttpIo,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessId: string,
): boolean {
  const userId = io.getUserId(req)
  if (req.method !== 'GET') {
    io.sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  if (url.searchParams.get('view') === 'units' && isLiveUnitsEnabled()) {
    return handleLiveUnitsView(io, res, url, sessId, userId)
  }
  const parsed = parseLiveFramesQuery(url)
  if (!parsed.ok) {
    io.sendJson(res, 400, { error: parsed.error })
    return true
  }
  const { after, limit, seekTail, afterSeq, clientMessageId, streamKey } = parsed
  readClientSessionLiveFrames(sessId, userId, after, limit, {
    seekTail,
    afterSeq,
    clientMessageId,
    streamKey,
  })
    .then((page) =>
      page ? io.sendJson(res, 200, page) : io.sendJson(res, 404, { error: 'not found' }),
    )
    .catch(() => io.sendJson(res, 500, { error: 'live frame read failed' }))
  return true
}

export function _parseArchiveQuery(
  beforeRaw: string | null,
  limitRaw: string | null,
): { beforeSeq: number; limit: number } {
  const b = beforeRaw !== null ? Number(beforeRaw) : 0
  const beforeSeq = Number.isFinite(b) && b >= 0 ? Math.floor(b) : 0
  const l = limitRaw !== null ? Number(limitRaw) : 100
  const limit = Number.isFinite(l) && l > 0 ? Math.min(Math.floor(l), 200) : 100
  return { beforeSeq, limit }
}

export function _immutableRecordIdHeaders(recordId: string): Record<string, string> {
  if (/^[\x21-\x7e]{1,1024}$/.test(recordId)) {
    return { 'X-OpenClaude-Record-Id': recordId }
  }
  return {
    'X-OpenClaude-Record-Id-Base64url': Buffer.from(recordId, 'utf8').toString('base64url'),
  }
}
