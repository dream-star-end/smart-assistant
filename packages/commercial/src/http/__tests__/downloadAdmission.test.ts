import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'
import { containerFileProxy, type ContainerFileProxyDeps } from '../containerFileProxy.js'
import { withThumbnailCapacity } from '../downloadAdmission.js'
import type { RequestContext } from '../routes/routeContext.js'

class Reply extends EventEmitter {
  status = 0
  retryAfter?: string
  code?: string
  destroyed = false
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status
    this.retryAfter = headers['Retry-After']
    return this
  }
  end(body: string) {
    this.code = JSON.parse(body).error.code
  }
  close() {
    this.destroyed = true
    this.emit('close')
  }
  asResponse() {
    return this as unknown as ServerResponse
  }
}

// Hold real proxy transfers at their database boundary, after admission. A
// cancelled request must not touch the database or consume a later free slot.
function fixture(isSelfhostV5: boolean) {
  let resolve!: (v: null) => void
  const status = new Promise<null>((done) => { resolve = done })
  const started: number[] = []
  const replies: Reply[] = []
  const work: Promise<void>[] = []
  const start = (uid: bigint, prefetch = false, reply = new Reply()) => {
    const index = replies.push(reply) - 1
    const req = { headers: prefetch ? { 'sec-purpose': 'prefetch' } : {} } as IncomingMessage
    work.push(containerFileProxy(
      req, reply.asResponse(), { requestId: 'test' } as RequestContext,
      {
        v3: {} as ContainerFileProxyDeps['v3'],
        bridgeSecret: '',
        isSelfhostV5,
        getStatus: () => { started.push(index); return status },
      },
      uid,
    ))
    return reply
  }
  const stop = async () => {
    for (const reply of [...replies].reverse()) reply.close()
    resolve(null)
    await Promise.all(work)
  }
  return { started, start, stop, work }
}

test('personal: 16 live + 32 pending; cancellation frees a queue place; interactive beats prefetch', async () => {
  const f = fixture(true)
  try {
    const active = Array.from({ length: 16 }, () => f.start(3n))
    const queued = Array.from({ length: 32 }, () => f.start(3n, true))
    assert.equal(f.started.length, 16)
    const full = f.start(3n)
    assert.equal(full.status, 429)
    assert.equal(full.retryAfter, '2')
    assert.equal(full.code, 'TOO_MANY_DOWNLOADS')
    f.start(4n)
    assert.equal(f.started.at(-1), 49)
    queued[0]!.close()
    await f.work[16]
    assert.equal(queued[0]!.listenerCount('close'), 0)
    assert.equal(f.start(3n).status, 0)
    active[0]!.close()
    await Promise.resolve()
    assert.equal(f.started.at(-1), 50)
    active[0]!.close() // release is idempotent
    active[1]!.close()
    await Promise.resolve()
    assert.deepEqual(f.started.slice(16), [49, 50, 17])
  } finally {
    await f.stop()
  }
})

test('personal: bounded wait expires and removes the waiter before a slot is returned', async () => {
  const f = fixture(true)
  try {
    for (let i = 0; i < 16; i++) f.start(5n)
    const extra = f.start(5n)
    assert.equal(extra.status, 0)
    await f.work[16]
    assert.equal(extra.status, 429)
    assert.equal(extra.listenerCount('close'), 0)
    assert.equal(f.started.length, 16)
  } finally {
    await f.stop()
  }
})

test('commercial: seventh request is still rejected immediately, without a queue', async () => {
  const f = fixture(false)
  try {
    for (let i = 0; i < 6; i++) f.start(8n)
    assert.equal(f.start(8n).status, 429)
    assert.equal(f.started.length, 6)
  } finally {
    await f.stop()
  }
})

test('thumbnail buffering is globally bounded; captures share transfer slots until rendering finishes', async () => {
  const f = fixture(true)
  let done!: () => void
  const rendering = new Promise<void>((resolve) => { done = resolve })
  const render = (uid: string, reply: Reply) => withThumbnailCapacity(
    true, uid, reply.asResponse(), 'thumb', async (markSink) => {
      const sink = new Reply()
      markSink(sink.asResponse())
      f.start(BigInt(uid), false, sink)
      sink.close()
      await rendering
      return 'complete'
    },
  )
  const tasks = Array.from({ length: 4 }, () => render('9', new Reply()))
  try {
    await Promise.resolve()
    assert.equal(f.started.length, 4)
    const other = new Reply()
    const cancelled = render('10', other)
    other.close()
    assert.equal(await cancelled, undefined)
    assert.equal(f.started.length, 4)
    for (let i = 0; i < 13; i++) f.start(9n)
    assert.equal(f.started.length, 16)
    done()
    assert.deepEqual(await Promise.all(tasks), Array(4).fill('complete'))
    assert.equal(f.started.length, 17)
  } finally {
    done()
    await Promise.all(tasks)
    await f.stop()
  }
})
