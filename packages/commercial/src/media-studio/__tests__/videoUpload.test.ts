import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { test } from 'node:test'
import { projectVideo } from '../httpUploads.js'

function video(chunks: Iterable<Buffer>, size: number) {
  return projectVideo({
    headers: { 'content-length': String(size) },
    async *[Symbol.asyncIterator]() { yield* chunks },
  } as unknown as IncomingMessage, 'video/mp4')!
}

async function digest(source: AsyncIterable<Buffer>) {
  const hash = createHash('sha256')
  for await (const part of source) hash.update(part)
  return hash.digest('hex')
}

test('video streams past 25 MiB without losing split headers or overlapping payload', async () => {
  const head = Buffer.from('0000ftypmp42test')
  const body = Buffer.alloc(1024 * 1024, 3)
  const chunks = [head.subarray(0, 3), head.subarray(3), ...Array<Buffer>(42).fill(body)]
  const upload = video(chunks, head.length + body.length * 42)
  const hash = createHash('sha256')
  for (const part of chunks) hash.update(part)
  assert.equal(upload.maxBytes, head.length + 42 * 1024 * 1024)
  assert.equal(await digest(upload.source), hash.digest('hex'))
})

test('only project videos use the larger limit; spoofed, short or long streams never settle', async () => {
  assert.equal(projectVideo({} as IncomingMessage, 'image/png'), undefined)
  assert.equal(projectVideo({} as IncomingMessage, 'audio/wav'), undefined)
  assert.throws(() => video([], 128 * 1024 * 1024 + 1), { code: 'STUDIO_UPLOAD_TOO_LARGE' })
  assert.throws(() => video([], 0), { code: 'LENGTH_REQUIRED' })
  await assert.rejects(digest(video([Buffer.alloc(220)], 220).source), { code: 'STUDIO_UNSUPPORTED_MEDIA' })
  for (const length of [15, 17]) {
    await assert.rejects(digest(video([Buffer.from('0000ftypmp42test')], length).source), { code: 'BAD_REQUEST' })
  }
})
