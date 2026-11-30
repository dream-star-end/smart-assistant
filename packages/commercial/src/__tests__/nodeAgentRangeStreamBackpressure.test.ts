/**
 * Steward-R5-B1 regression: `pipeNodeAgentGetResponse` (`streamFileTo` range slicer)
 * must deliver the complete requested window under slow downstream backpressure
 * across multi-chunk (65,536 B) 200 and 206 upstream responses, and reject on
 * premature upstream truncation instead of resolving `"ok"`.
 */
import assert from 'node:assert/strict'
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import {
  buildNodeAgentGetPathAndHeaders,
  type NodeAgentByteRange,
  pipeNodeAgentGetResponse,
} from '../compute-pool/nodeAgentRangeStream.js'

function createSlowCollectorWritable(highWaterMark = 4096, delayMs = 6) {
  const received: Buffer[] = []
  let finished = false
  const stream = new Writable({
    highWaterMark,
    write(chunk: Buffer, _encoding, callback) {
      received.push(Buffer.from(chunk))
      setTimeout(callback, delayMs)
    },
    final(callback) {
      setTimeout(() => {
        finished = true
        callback()
      }, delayMs)
    },
  })
  return {
    stream,
    isFinished: () => finished,
    toBuffer: () => Buffer.concat(received),
  }
}

async function withLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    await fn(port)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function requestRangeViaPipeHelper(
  port: number,
  remotePath: string,
  range: NodeAgentByteRange,
  dest: NodeJS.WritableStream,
): Promise<'ok'> {
  const headers: Record<string, string | number | string[] | undefined> = {}
  const reqPath = buildNodeAgentGetPathAndHeaders(remotePath, headers, range)
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path: reqPath, headers }, (res) => {
      res.pause()
      pipeNodeAgentGetResponse(res, dest, range, (err, val) => {
        if (err) reject(err)
        else resolve(val ?? 'ok')
      })
    })
    req.once('error', reject)
  })
}

test('Steward-R5-B1: multi-chunk 65536B range stream delivers full 99991B window under slow backpressure (200 & 206) and rejects truncation', async () => {
  const totalSize = 180_000
  const fullPayload = Buffer.allocUnsafe(totalSize)
  for (let i = 0; i < totalSize; i += 1) {
    fullPayload[i] = (i * 31 + 7) & 0xff
  }
  const range: NodeAgentByteRange = { start: 10, end: 100_000 }
  const expectedSlice = fullPayload.subarray(range.start, range.end + 1)
  assert.equal(expectedSlice.byteLength, 99_991)

  const writeIn64kChunks = (res: ServerResponse, body: Buffer) => {
    const chunkSize = 65_536
    let offset = 0
    const pump = () => {
      while (offset < body.length && !res.destroyed) {
        const next = body.subarray(offset, Math.min(body.length, offset + chunkSize))
        offset += next.length
        if (!res.write(next)) {
          res.once('drain', pump)
          return
        }
      }
      if (!res.destroyed) res.end()
    }
    pump()
  }

  await withLoopbackServer(
    (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const mode = url.searchParams.get('path')
      if (mode === '/full-200.bin') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(fullPayload.byteLength),
        })
        writeIn64kChunks(res, fullPayload)
        return
      }
      if (mode === '/partial-206.bin') {
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${range.start}-${range.end}/${fullPayload.byteLength}`,
          'content-length': String(expectedSlice.byteLength),
        })
        writeIn64kChunks(res, expectedSlice)
        return
      }
      if (mode === '/eof-truncated-206.bin') {
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${range.start}-${range.end}/${fullPayload.byteLength}`,
        })
        res.end(expectedSlice.subarray(0, 65_526))
        return
      }
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${range.start}-${range.end}/${fullPayload.byteLength}`,
        'content-length': String(expectedSlice.byteLength),
      })
      res.write(expectedSlice.subarray(0, 65_526))
      setTimeout(() => res.destroy(), 10)
    },
    async (port) => {
      // 1. Upstream 200 full-body response with slow backpressured Writable
      const slow200 = createSlowCollectorWritable(4096, 6)
      const out200 = await requestRangeViaPipeHelper(port, '/full-200.bin', range, slow200.stream)
      assert.equal(out200, 'ok')
      assert.equal(slow200.isFinished(), true)
      const buf200 = slow200.toBuffer()
      assert.equal(buf200.byteLength, 99_991)
      assert.equal(buf200.equals(expectedSlice), true)

      // 2. Upstream 206 partial response with slow backpressured Writable
      const slow206 = createSlowCollectorWritable(4096, 6)
      const out206 = await requestRangeViaPipeHelper(port, '/partial-206.bin', range, slow206.stream)
      assert.equal(out206, 'ok')
      assert.equal(slow206.isFinished(), true)
      const buf206 = slow206.toBuffer()
      assert.equal(buf206.byteLength, 99_991)
      assert.equal(buf206.equals(expectedSlice), true)

      // 3. Graceful short EOF truncation must reject with NODE_AGENT_RANGE_TRUNCATED
      const slowEofTrunc = createSlowCollectorWritable(4096, 6)
      await assert.rejects(
        () => requestRangeViaPipeHelper(port, '/eof-truncated-206.bin', range, slowEofTrunc.stream),
        /NODE_AGENT_RANGE_TRUNCATED:65526\/99991/,
      )

      // 4. Abrupt upstream socket reset mid-window must reject rather than returning "ok"
      const slowTrunc = createSlowCollectorWritable(4096, 6)
      await assert.rejects(
        () => requestRangeViaPipeHelper(port, '/truncated-206.bin', range, slowTrunc.stream),
        /NODE_AGENT_RANGE_TRUNCATED|NODE_AGENT_UPSTREAM_PREMATURE_CLOSE|Premature close|aborted/,
      )
    },
  )
})
