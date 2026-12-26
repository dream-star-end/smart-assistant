// Muse media bridge (OCV5-561): hub state machine, chunk/result verification, bridge HTTP.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type Server, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { Logger } from '../logging/logger.js'
import { makeMuseBridgeHttpHandler, parseByteRange } from '../muse/bridgeHttp.js'
import { MuseBridgeHub, type MuseWireJob, deterministicMuseJobId } from '../muse/hub.js'
import {
  INLINE_SOURCE_MAX_BYTES,
  MAX_DISPATCH_ATTEMPTS,
  MUSE_RETRY_INTERVAL_MS,
  MUSE_LIMITS,
  MuseError,
  POLL_HOLD_SEC,
  base64DecodedBytes,
  bridgeFetchesSources,
  supportsSourceRefs,
  parseAllowedUids,
  parseSubmission,
} from '../muse/protocol.js'
import type { MuseJobFinish, MuseStore } from '../muse/store.js'

const TOKEN = `mbr_${'x'.repeat(43)}`
const WEBP = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'), Buffer.alloc(200, 7)])
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(50),
])
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

class MemStore implements MuseStore {
  rows = new Map<
    string,
    { status: string; error: string | null; userId: string; kind: 'image' | 'video' }
  >()
  running: string[] = []
  finished: Array<[string, MuseJobFinish]> = []
  recent = { hour: 0, day: 0 }
  creds = new Map<string, string>([[sha(Buffer.from(TOKEN)), '1']])
  async insertJob(r: { id: string; userId: string; kind: 'image' | 'video' }) {
    this.rows.set(r.id, { status: 'queued', error: null, userId: r.userId, kind: r.kind })
  }
  async markRunning(id: string) {
    this.running.push(id)
    const r = this.rows.get(id)
    if (r) r.status = 'running'
  }
  async finishJob(id: string, fin: MuseJobFinish) {
    this.finished.push([id, fin])
    const r = this.rows.get(id)
    if (r) Object.assign(r, { status: fin.status, error: fin.errorCode })
  }
  async countRecent() {
    return this.recent
  }
  async countSiteToday() {
    return 0
  }
  async failOrphans() {
    return 0
  }
  async findJob(userId: string, id: string) {
    const r = this.rows.get(id)
    return r && r.userId === userId
      ? {
          id,
          kind: r.kind,
          status: r.status as 'queued',
          errorCode: r.error,
          files: null,
          snapshotId: null,
          debitedCredits: null,
        }
      : null
  }
  async openCredits() {
    return 0n
  }
  async findCredential(s: Buffer) {
    const id = this.creds.get(s.toString('hex'))
    return id ? { id } : null
  }
  async touchCredential() {}
}

function makeHub(
  store: MemStore,
  clock: { t: number },
  root: string,
  rate = { imagePerHour: 30, imagePerDay: 200, videoPerHour: 10, videoPerDay: 40 },
  logger?: Logger,
) {
  return new MuseBridgeHub({
    store,
    stateRoot: root,
    allowedUids: new Set(['3']),
    rate,
    cliTimeoutSec: { image: 120, video: 300 },
    now: () => clock.t,
    ...(logger ? { logger } : {}),
  })
}

/** A logger that records warnings (msg + meta). */
function captureLogger(warns: Array<[string, Record<string, unknown>]>): Logger {
  const l = {
    child: () => l,
    debug: () => {},
    info: () => {},
    error: () => {},
    warn: (msg: string, meta?: Record<string, unknown>) => warns.push([msg, meta ?? {}]),
  }
  return l as unknown as Logger
}

/** A PNG-signed buffer of exactly n bytes (the hub only sniffs the magic number). */
const pngOf = (n: number) => Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(n - 8, 3)])

const flush = () => new Promise((r) => setImmediate(r))

describe('muse protocol', () => {
  it('negotiates source refs by SemVer, including prereleases and build metadata', () => {
    for (const v of [null, '', '0.3.2', '0.4.0', '0.5', '0.5.0-rc.1', '0.5.0-01', '00.5.0', 'garbage']) {
      assert.equal(supportsSourceRefs(v), false, String(v))
    }
    for (const v of ['0.5.0', '0.5.0+build.1', '0.5.1-rc.1', '0.6.0', '1.0.0']) {
      assert.equal(supportsSourceRefs(v), true, v)
    }
  })
  it('allowlist defaults to uid 3 and never enables uid 4', () => {
    assert.deepEqual([...parseAllowedUids(undefined)], ['3'])
    assert.deepEqual([...parseAllowedUids(['3', '4', '765'])], ['3', '765'])
    assert.deepEqual([...parseAllowedUids([])], [])
  })
  it('rejects image_format on video, bad base64, non-image sources and >4 sources', () => {
    const bad = [
      { kind: 'video', prompt: 'x', image_format: 'png' },
      { kind: 'image', prompt: 'x', source_images: [{ base64: '!!!' }] },
      {
        kind: 'image',
        prompt: 'x',
        source_images: [{ base64: Buffer.from('GIF89a....').toString('base64') }],
      },
      {
        kind: 'image',
        prompt: 'x',
        source_images: Array(5).fill({ base64: PNG.toString('base64') }),
      },
      { kind: 'image', prompt: '   ' },
      { kind: 'image', prompt: 'x', duration: 10 },
      { kind: 'image', prompt: 'x', resume_snapshot_id: 'a b' },
    ]
    for (const b of bad) {
      assert.throws(
        () => parseSubmission(b),
        (e: unknown) => e instanceof MuseError && e.code === 'MUSE_INVALID_INPUT',
        JSON.stringify(b).slice(0, 80),
      )
    }
    const ok = parseSubmission({
      kind: 'video',
      prompt: 'p',
      source_images: [{ base64: PNG.toString('base64') }],
      resume_snapshot_id: 'abc:v1',
    })
    assert.equal(ok.source_images?.length, 1)
  })
  // INC-20261026-MUSE-SOURCE-CHUNK-256K: hello overrides the bridge defaults, so a smaller master
  // value silently undid the 1 MiB Range chunk of the CDN short-read hardening (bridge 0.5.1).
  it('hello source_chunk_bytes is never below the bridge default and within its hard limit', () => {
    const py = readFileSync(new URL('../../muse-bridge/muse_bridge.py', import.meta.url), 'utf8')
    const limit = (block: string): number => {
      const body = py.match(new RegExp(`^${block} = \\{([^}]*)\\}`, 'm'))?.[1] ?? ''
      const m = body.match(/"source_chunk_bytes":\s*(\d+)\s*\*\s*MIB/)
      assert.ok(m, `${block}.source_chunk_bytes not found in muse_bridge.py`)
      return Number(m[1]) * 1024 * 1024
    }
    const sent = MUSE_LIMITS.source_chunk_bytes
    // Explicit messages: a message-less assert.ok makes node re-read the source and hangs under tsx.
    assert.ok(sent >= limit('DEFAULT_LIMITS'), `hello ${sent} < bridge default ${limit('DEFAULT_LIMITS')}`)
    assert.ok(sent <= limit('HARD_LIMITS'), `hello ${sent} > bridge hard limit ${limit('HARD_LIMITS')}`)
  })
})

describe('muse source references (OCV5-591 ref-A)', () => {
  it('only bridges >= 0.5.0 fetch sources themselves', () => {
    for (const v of ['0.5.0', '0.5.0+build.1', '0.5.1', '0.5.1-rc.1', '0.6.0', '1.0.0', '0.10.0'])
      assert.equal(bridgeFetchesSources(v), true, v)
    for (const v of [
      null,
      '',
      '0.4.0',
      '0.4.9',
      '0.3.2',
      'x',
      '0.5',
      '0.5.0-rc.1',
      '0.5.0-01',
      '00.5.0',
      '0.5.1-01',
    ])
      assert.equal(bridgeFetchesSources(v), false, String(v))
  })
  it('decoded size of canonical base64', () => {
    for (const n of [1, 2, 3, 4, 1000, 524_288]) {
      assert.equal(base64DecodedBytes(Buffer.alloc(n, 9).toString('base64')), n)
    }
  })
  it('byte ranges: none, a-b, a-, suffix, clamped end; invalid ranges 416', () => {
    assert.equal(parseByteRange(undefined, 10), null)
    assert.deepEqual(parseByteRange('bytes=0-3', 10), { start: 0, end: 3 })
    assert.deepEqual(parseByteRange('bytes=4-', 10), { start: 4, end: 9 })
    assert.deepEqual(parseByteRange('bytes=8-99', 10), { start: 8, end: 9 })
    assert.deepEqual(parseByteRange('bytes=-3', 10), { start: 7, end: 9 })
    for (const bad of [
      'bytes=10-',
      'bytes=5-2',
      'bytes=-0',
      'bytes=0-1,4-5',
      'items=0-1',
      'bytes=a-b',
    ]) {
      assert.throws(
        () => parseByteRange(bad, 10),
        (e: MuseError) => e.status === 416,
        bad,
      )
    }
  })
})

describe('muse hub', () => {
  let root: string
  let store: MemStore
  let clock: { t: number }
  let hub: MuseBridgeHub
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'muse-hub-'))
    store = new MemStore()
    clock = { t: 1_000_000 }
    hub = makeHub(store, clock, root)
  })
  afterEach(() => {
    hub.stop()
    rmSync(root, { recursive: true, force: true })
  })

  async function online(): Promise<string> {
    return hub.hello('1', '0.3.0')
  }

  async function runningJob(kind: 'image' | 'video' = 'image'): Promise<MuseWireJob> {
    const sid = await online()
    const id = await hub.submit('3', '9', { kind, prompt: 'red fox' })
    const job = (await hub.poll(sid, 50))!
    assert.equal(job.id, id)
    hub.heartbeat(job.id, job.nonce)
    return job
  }

  function retryReady(target = hub, sid = (target as any).sessions.keys().next().value) {
    clock.t += MUSE_RETRY_INTERVAL_MS
    target.checkSession(sid)
    target.tick()
  }

  async function upload(job: MuseWireJob, data: Buffer) {
    await hub.putChunk(job.id, job.nonce, 0, 0, data, sha(data))
  }

  it('deterministic job ids make submission idempotent (OCV5-591 A0)', async () => {
    await online()
    const id = deterministicMuseJobId('studio:task-1')
    assert.match(id, /^mj_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(deterministicMuseJobId('studio:task-1'), id)
    assert.notEqual(deterministicMuseJobId('studio:task-2'), id)
    const first = await hub.submit('3', null, { kind: 'image', prompt: 'fox' }, { jobId: id })
    assert.equal(first, id)
    const again = await hub.submit('3', null, { kind: 'image', prompt: 'fox' }, { jobId: id })
    assert.equal(again, id)
    assert.equal(store.rows.size, 1, 'a retried submission never inserts or queues a second job')
    // The id is known only in the database (another process admitted it): still no second job.
    const otherProcess = makeHub(store, clock, root)
    otherProcess.hello('1', '0.3.0')
    assert.equal(
      await otherProcess.submit('3', null, { kind: 'image', prompt: 'fox' }, { jobId: id }),
      id,
    )
    assert.equal(store.rows.size, 1)
    otherProcess.stop()
    await assert.rejects(
      hub.submit('3', null, { kind: 'image', prompt: 'x' }, { jobId: 'mj_not-a-uuid' }),
      (e: unknown) => e instanceof MuseError && e.code === 'MUSE_INVALID_INPUT',
    )
  })

  it('a concurrent duplicate insert of the same id returns the existing job (23505)', async () => {
    await online()
    const id = deterministicMuseJobId('studio:race')
    const orig = store.insertJob.bind(store)
    let first = true
    store.insertJob = async (r) => {
      if (first) {
        first = false
        await orig(r)
        throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
      return orig(r)
    }
    assert.equal(await hub.submit('3', null, { kind: 'image', prompt: 'fox' }, { jobId: id }), id)
  })

  it('refuses when not allowed, busy, or rate limited', async () => {
    await online()
    await assert.rejects(
      hub.submit('765', null, { kind: 'image', prompt: 'x' }),
      (e: MuseError) => e.code === 'MUSE_NOT_ENABLED',
    )
    store.recent = { hour: 30, day: 30 }
    await assert.rejects(
      hub.submit('3', null, { kind: 'image', prompt: 'x' }),
      (e: MuseError) => e.code === 'MUSE_RATE_LIMITED',
    )
    store.recent = { hour: 0, day: 0 }
    for (let i = 0; i < 3; i++) await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    await assert.rejects(
      hub.submit('3', null, { kind: 'image', prompt: 'x' }),
      (e: MuseError) => e.code === 'MUSE_BUSY',
    )
  })

  it('un-acked dispatch is requeued with a new nonce; the old nonce gets 410', async () => {
    const sid = await online()
    await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const first = (await hub.poll(sid, 50))!
    clock.t += 21_000
    hub.tick()
    assert.throws(
      () => hub.heartbeat(first.id, first.nonce),
      (e: MuseError) => e.status === 410,
    )
    retryReady()
    const second = (await hub.poll(sid, 50))!
    assert.equal(second.id, first.id)
    assert.notEqual(second.nonce, first.nonce)
    hub.heartbeat(second.id, second.nonce)
    await flush()
    assert.deepEqual(store.running, [first.id])
  })

  it('gives up after four un-acked dispatches, not before (relay drops poll replies)', async () => {
    const sid = await online()
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    assert.equal(MAX_DISPATCH_ATTEMPTS, 4)
    for (let i = 0; i < MAX_DISPATCH_ATTEMPTS; i++) {
      assert.ok(await hub.poll(sid, 50), `dispatch ${i + 1}`)
      clock.t += 21_000
      hub.checkSession(sid)
      hub.tick()
      if (i < MAX_DISPATCH_ATTEMPTS - 1) {
        assert.notEqual((await hub.view('3', id, 0))?.status, 'failed', `alive after ${i + 1}`)
        retryReady()
      }
    }
    const v = await hub.view('3', id, 0)
    assert.equal(v?.status, 'failed')
    assert.equal(v?.error?.code, 'MUSE_BRIDGE_LOST')
  })

  it('the ack-timeout and give-up logs carry the claim size (OCV5-591)', async () => {
    const warns: Array<[string, Record<string, unknown>]> = []
    const logged = makeHub(store, clock, root, undefined, captureLogger(warns))
    const sid = logged.hello('1', '0.4.0')
    await logged.submit('3', null, {
      kind: 'video',
      prompt: 'x',
      source_images: [pngOf(1000).toString('base64')],
    })
    for (let i = 0; i < MAX_DISPATCH_ATTEMPTS; i++) {
      const job = (await logged.poll(sid, 50))!
      assert.ok(job.source_images, `dispatch ${i + 1}`)
      clock.t += 21_000
      logged.checkSession(sid)
      logged.tick()
      if (i < MAX_DISPATCH_ATTEMPTS - 1) retryReady(logged, sid)
    }
    logged.stop()
    const sizes = warns
      .filter(([m]) => m === 'muse_job_ack_timeout_requeued')
      .map(([m, meta]) => [m, meta.claimResponseBytes])
    assert.equal(sizes.length, MAX_DISPATCH_ATTEMPTS)
    assert.equal(sizes[MAX_DISPATCH_ATTEMPTS - 1]![0], 'muse_job_ack_timeout_requeued')
    for (const [, n] of sizes) assert.ok(typeof n === 'number' && n > 1300, String(n))
  })

  it('bridges < 0.5 get sources inline; >= 0.5 get references and download them after the ack', async () => {
    const src = pngOf(2000)
    const spec = { kind: 'video' as const, prompt: 'cat', source_images: [src.toString('base64')] }
    const oldSid = hub.hello('1', '0.4.0')
    await hub.submit('3', null, spec)
    const inline = (await hub.poll(oldSid, 50))!
    assert.deepEqual(inline.source_images, [{ base64: src.toString('base64') }])
    assert.equal(inline.source_refs, undefined)
    // A 0.5 bridge says hello: the dispatched job goes back to the queue and comes out by reference.
    const sid = hub.hello('1', '0.5.0')
    retryReady()
    const byRef = (await hub.poll(sid, 50))!
    assert.equal(byRef.id, inline.id)
    assert.equal(byRef.source_images, null)
    assert.deepEqual(byRef.source_refs, [
      { n: 0, bytes: 2000, sha256: sha(src), mime: 'image/png' },
    ])
    assert.ok(JSON.stringify({ job: byRef }).length < 1000)
    // Not before the ack, never for a stale nonce, never out of range.
    assert.throws(
      () => hub.source(byRef.id, byRef.nonce, 0),
      (e: MuseError) => e.status === 410,
    )
    hub.heartbeat(byRef.id, byRef.nonce)
    assert.throws(
      () => hub.source(byRef.id, inline.nonce, 0),
      (e: MuseError) => e.status === 410,
    )
    assert.throws(
      () => hub.source(byRef.id, byRef.nonce, 1),
      (e: MuseError) => e.status === 404,
    )
    clock.t += 50_000
    const got = hub.source(byRef.id, byRef.nonce, 0)
    assert.ok(got.data.equals(src))
    assert.equal(got.sha256, sha(src))
    // The download counts as a sign of life: 50 s after the ack plus 50 s more is not "lost".
    clock.t += 50_000
    hub.tick()
    assert.equal((await hub.view('3', byRef.id, 0))?.status, 'running')
    // Gone once the job is finished.
    await hub.result(byRef.id, byRef.nonce, {
      ok: false,
      error_code: 'MUSE_SOURCE_FETCH_FAILED',
      retryable: true,
    })
    const v = await hub.view('3', byRef.id, 0)
    assert.equal(v?.status, 'queued')
    assert.equal(v?.retry_count, 2)
    assert.throws(
      () => hub.source(byRef.id, byRef.nonce, 0),
      (e: MuseError) => e.status === 410,
    )
  })

  it('large inline sources are refused up front only while the bridge is older than 0.5', async () => {
    const big = {
      kind: 'video' as const,
      prompt: 'x',
      source_images: [pngOf(INLINE_SOURCE_MAX_BYTES + 1).toString('base64')],
    }
    const atCap = {
      kind: 'video' as const,
      prompt: 'x',
      source_images: [pngOf(INLINE_SOURCE_MAX_BYTES).toString('base64')],
    }
    for (const version of ['0.4.0', null]) {
      hub.hello('1', version)
      await assert.rejects(
        hub.submit('3', null, big),
        (e: MuseError) =>
          e.status === 413 && e.code === 'MUSE_SOURCE_TOO_LARGE' && /0\.5/.test(e.message),
      )
    }
    assert.ok(await hub.submit('3', null, atCap))
    hub.hello('1', '0.5.0')
    assert.ok(await hub.submit('3', null, big))
  })

  it('a poll response that could not be written puts the job back', async () => {
    const sid = await online()
    await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const j = (await hub.poll(sid, 50))!
    hub.undeliverable(j.id, j.nonce)
    retryReady()
    const again = (await hub.poll(sid, 50))!
    assert.equal(again.id, j.id)
    assert.notEqual(again.nonce, j.nonce)
  })

  it('lost heartbeat requeues a running job and gives up only after four dispatches', async () => {
    hub.stop()
    hub = new MuseBridgeHub({
      store,
      stateRoot: root,
      allowedUids: new Set(['3']),
      rate: { imagePerHour: 30, imagePerDay: 200, videoPerHour: 10, videoPerDay: 40 },
      cliTimeoutSec: { image: 120, video: 300 },
      queueWaitMs: { image: 3_600_000, video: 3_600_000 },
      now: () => clock.t,
    })
    const a = await runningJob()
    // 61 s of silence is tolerated (relay-dropped heartbeats); 121 s is lost contact.
    clock.t += 61_000
    hub.checkSession((hub as any).sessions.keys().next().value)
    hub.tick()
    assert.equal((await hub.view('3', a.id, 0))?.status, 'running', 'still running after 61 s')
    for (let i = 0; i < MAX_DISPATCH_ATTEMPTS - 1; i++) {
      clock.t += 121_000
      hub.checkSession((hub as any).sessions.keys().next().value)
      hub.tick()
      assert.notEqual((await hub.view('3', a.id, 0))?.status, 'failed', `alive after gap ${i + 1}`)
      retryReady()
      const again = (await hub.poll((hub as any).sessions.keys().next().value, 50))!
      assert.equal(again.id, a.id)
      hub.heartbeat(again.id, again.nonce)
    }
    clock.t += 121_000
    hub.checkSession((hub as any).sessions.keys().next().value)
    hub.tick()
    const lost = await hub.view('3', a.id, 0)
    assert.equal(lost?.status, 'failed')
    assert.equal(lost?.error?.code, 'MUSE_BRIDGE_LOST')
    assert.equal(lost?.error?.retryable, true)
    assert.equal(
      store.finished.some(([, fin]) => fin.status === 'succeeded'),
      false,
    )
    const b = await runningJob()
    for (let i = 0; i < 20; i++) {
      clock.t += 10_000
      hub.checkSession((hub as any).sessions.keys().next().value)
      if (i < 19) hub.heartbeat(b.id, b.nonce)
      hub.tick()
    }
    const v = await hub.view('3', b.id, 0)
    assert.equal(v?.status, 'queued')
    assert.equal(v?.retry_count, 1)
  })

  it('a new hello requeues a dispatched job and a running one', async () => {
    const sid = await online()
    await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const d = (await hub.poll(sid, 50))!
    const sid2 = await online()
    assert.equal(hub.checkSession(sid), 'superseded')
    assert.equal(hub.checkSession('never-seen'), 'unknown')
    retryReady()
    const again = (await hub.poll(sid2, 50))!
    assert.equal(again.id, d.id)
    assert.notEqual(again.nonce, d.nonce)
    hub.heartbeat(again.id, again.nonce)
    const sid3 = await online()
    assert.equal((await hub.view('3', d.id, 0))?.status, 'queued')
    retryReady()
    const third = (await hub.poll(sid3, 50))!
    assert.equal(third.id, d.id)
    assert.notEqual(third.nonce, again.nonce)
    assert.throws(
      () => hub.heartbeat(again.id, again.nonce),
      (e: MuseError) => e.status === 410,
    )
    assert.equal(store.finished.length, 0)
  })

  it('a quiet bridge accepts jobs but exhausts their offline retries', async () => {
    await online()
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    clock.t += 61_000
    hub.tick()
    const id2 = await hub.submit('3', null, { kind: 'image', prompt: 'y' })
    for (let i = 0; i < 3; i++) {
      assert.equal((await hub.view('3', id, 0))?.status, 'queued')
      clock.t += MUSE_RETRY_INTERVAL_MS
      hub.tick()
    }
    assert.equal((await hub.view('3', id, 0))?.error?.code, 'MUSE_BRIDGE_OFFLINE')
    assert.equal((await hub.view('3', id2, 0))?.error?.code, 'MUSE_BRIDGE_OFFLINE')
  })

  it('a bridge stop requeues the same job, which can still succeed once', async () => {
    const sid = await online()
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const first = (await hub.poll(sid, 50))!
    hub.heartbeat(first.id, first.nonce)
    await hub.result(first.id, first.nonce, {
      ok: false,
      error_code: 'MUSE_BRIDGE_LOST',
      error_message: 'bridge 正在停止',
      retryable: false,
    })
    assert.equal((await hub.view('3', id, 0))?.status, 'queued')
    assert.equal(store.finished.length, 0)
    retryReady()
    const again = (await hub.poll(sid, 50))!
    assert.equal(again.id, id)
    assert.notEqual(again.nonce, first.nonce)
    hub.heartbeat(again.id, again.nonce)
    await hub.putChunk(again.id, again.nonce, 0, 0, WEBP, sha(WEBP))
    await hub.result(again.id, again.nonce, {
      ok: true,
      files: [
        {
          idx: 0,
          filename: 'x.webp',
          mime: 'image/webp',
          bytes: WEBP.length,
          sha256: sha(WEBP),
          chunks: 1,
        },
      ],
    })
    assert.equal((await hub.view('3', id, 0))?.status, 'succeeded')
    assert.equal(
      store.finished.filter(([, fin]) => fin.status !== 'succeeded').length,
      0,
    )
  })

  it('gives up after four bridge-stop reports and still charges nothing', async () => {
    const sid = await online()
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    for (let i = 0; i < MAX_DISPATCH_ATTEMPTS; i++) {
      const job = (await hub.poll(sid, 50))!
      assert.equal(job.id, id)
      hub.heartbeat(job.id, job.nonce)
      await hub.result(job.id, job.nonce, {
        ok: false,
        error_code: 'MUSE_BRIDGE_LOST',
        error_message: 'bridge 正在停止',
        retryable: false,
      })
      if (i < MAX_DISPATCH_ATTEMPTS - 1) {
        assert.equal((await hub.view('3', id, 0))?.status, 'queued', `alive after stop ${i + 1}`)
        retryReady()
      }
    }
    const v = await hub.view('3', id, 0)
    assert.equal(v?.status, 'failed')
    assert.equal(v?.error?.code, 'MUSE_BRIDGE_LOST')
    assert.equal(v?.error?.retryable, true)
    assert.equal(
      store.finished.some(([, fin]) => fin.status === 'succeeded'),
      false,
    )
  })

  it('chunks: sequential, sha-checked, idempotent retry, size cap fails the job', async () => {
    const job = await runningJob()
    const c0 = WEBP.subarray(0, 100)
    const c1 = WEBP.subarray(100)
    await hub.putChunk(job.id, job.nonce, 0, 0, c0, sha(c0))
    await hub.putChunk(job.id, job.nonce, 0, 0, c0, sha(c0)) // lost-response retry
    await assert.rejects(hub.putChunk(job.id, job.nonce, 0, 2, c1, sha(c1)), /sequential/)
    await assert.rejects(hub.putChunk(job.id, job.nonce, 0, 1, c1, sha(c0)), /sha256/)
    await hub.putChunk(job.id, job.nonce, 0, 1, c1, sha(c1))
    await hub.result(job.id, job.nonce, {
      ok: true,
      files: [
        {
          idx: 0,
          filename: '../../etc/x',
          mime: 'image/webp',
          bytes: WEBP.length,
          sha256: sha(WEBP),
          chunks: 2,
        },
      ],
      meta: { snapshot_id: 'c51d:981z14', artifact_ids: ['media-artifact:1'] },
    })
    const v = await hub.view('3', job.id, 0)
    assert.equal(v?.status, 'succeeded')
    assert.equal(v?.snapshot_id, 'c51d:981z14')
    assert.match(v!.files![0]!.filename, /^muse-image-[0-9a-f-]{8}-1\.webp$/)
    const f = (await hub.fileFor('3', job.id, 0))!
    assert.deepEqual(readFileSync(f.path), WEBP)
    assert.equal(await hub.fileFor('765', job.id, 0), null)
    assert.equal(await hub.view('765', job.id, 0), null)

    const big = await runningJob('image')
    const chunk = Buffer.alloc(4 * 1024 * 1024, 1)
    let n = 0
    await assert.rejects(
      async () => {
        for (; n < 8; n++) await hub.putChunk(big.id, big.nonce, 0, n, chunk, sha(chunk))
      },
      (e: MuseError) => e.status === 410,
    )
    assert.equal((await hub.view('3', big.id, 0))?.error?.code, 'MUSE_FILE_TOO_LARGE')
  })

  it('result verification rejects mismatches and non-media content', async () => {
    const job = await runningJob()
    await upload(job, WEBP)
    await assert.rejects(
      hub.result(job.id, job.nonce, {
        ok: true,
        files: [
          { idx: 0, mime: 'image/webp', bytes: WEBP.length, sha256: '0'.repeat(64), chunks: 1 },
        ],
      }),
      /sha256/,
    )
    assert.equal((await hub.view('3', job.id, 0))?.error?.code, 'MUSE_BAD_OUTPUT')
    const txt = await runningJob()
    const junk = Buffer.from('not an image at all')
    await upload(txt, junk)
    await assert.rejects(
      hub.result(txt.id, txt.nonce, {
        ok: true,
        files: [{ idx: 0, mime: 'image/webp', bytes: junk.length, sha256: sha(junk), chunks: 1 }],
      }),
      /allowed image type/,
    )
  })

  it('bridge failures are normalized; unknown codes become MUSE_BAD_OUTPUT', async () => {
    const a = await runningJob('video')
    await hub.result(a.id, a.nonce, {
      ok: false,
      error_code: 'MUSE_VIDEO_REGION_BLOCKED',
      error_message: 'region',
      retryable: false,
      upstream_error_code: 'video_not_available',
    })
    const v = await hub.view('3', a.id, 0)
    assert.deepEqual(v?.error, {
      code: 'MUSE_VIDEO_REGION_BLOCKED',
      message: 'region',
      retryable: false,
      upstream_error_code: 'video_not_available',
    })
    const b = await runningJob()
    await hub.result(b.id, b.nonce, { ok: false, error_code: 'rm -rf', error_message: 'x' })
    assert.equal((await hub.view('3', b.id, 0))?.error?.code, 'MUSE_BAD_OUTPUT')
  })

  it('cancel frees the slot and the bridge sees 410 on its next heartbeat', async () => {
    const job = await runningJob()
    assert.equal(hub.cancel('765', job.id), null)
    assert.equal(hub.cancel('3', job.id)?.status, 'cancelled')
    assert.throws(
      () => hub.heartbeat(job.id, job.nonce),
      (e: MuseError) => e.status === 410,
    )
  })

  it('concurrent submissions cannot overrun the rate limit or the queue (Codex r1 P1)', async () => {
    store.countRecent = async () => {
      await new Promise((r) => setImmediate(r))
      return { hour: 0, day: 0 }
    }
    const limited = makeHub(store, clock, root, {
      imagePerHour: 1,
      imagePerDay: 1,
      videoPerHour: 1,
      videoPerDay: 1,
    })
    limited.hello('1', null)
    const r1 = await Promise.allSettled(
      Array.from({ length: 20 }, () => limited.submit('3', null, { kind: 'image', prompt: 'x' })),
    )
    assert.equal(r1.filter((r) => r.status === 'fulfilled').length, 1)
    limited.stop()
    await online()
    const r2 = await Promise.allSettled(
      Array.from({ length: 20 }, () => hub.submit('3', null, { kind: 'image', prompt: 'x' })),
    )
    assert.equal(r2.filter((r) => r.status === 'fulfilled').length, 3)
    assert.ok(
      r2.every((r) => r.status === 'fulfilled' || (r.reason as MuseError).code === 'MUSE_BUSY'),
    )
  })

  it('no chunk can land while a result is being verified (Codex r1 P1)', async () => {
    const job = await runningJob()
    await upload(job, PNG)
    const verifying = hub.result(job.id, job.nonce, {
      ok: true,
      files: [{ idx: 0, mime: 'image/png', bytes: PNG.length, sha256: sha(PNG), chunks: 1 }],
    })
    const extra = Buffer.alloc(1024, 9)
    await assert.rejects(
      hub.putChunk(job.id, job.nonce, 0, 1, extra, sha(extra)),
      (e: MuseError) => e.status === 429 || e.status === 410,
    )
    await verifying
    const v = await hub.view('3', job.id, 0)
    assert.equal(v?.status, 'succeeded')
    assert.equal(v?.files?.[0]?.bytes, PNG.length)
    assert.deepEqual(readFileSync((await hub.fileFor('3', job.id, 0))!.path), PNG)
  })

  it('view waits for the terminal state and falls back to the audit row', async () => {
    const job = await runningJob()
    const pending = hub.view('3', job.id, 2000)
    await upload(job, WEBP)
    await hub.result(job.id, job.nonce, {
      ok: true,
      files: [{ idx: 0, mime: 'image/webp', bytes: WEBP.length, sha256: sha(WEBP), chunks: 1 }],
    })
    assert.equal((await pending)?.status, 'succeeded')
    store.rows.set('mj_00000000-0000-0000-0000-000000000000', {
      status: 'failed',
      error: 'MUSE_MASTER_RESTARTED',
      userId: '3',
      kind: 'image',
    })
    const old = await hub.view('3', 'mj_00000000-0000-0000-0000-000000000000', 0)
    assert.equal(old?.error?.code, 'MUSE_MASTER_RESTARTED')
    assert.equal(old?.error?.retryable, true)
  })
})

describe('muse bridge http', () => {
  let root: string
  let store: MemStore
  let hub: MuseBridgeHub
  let server: Server
  let base: string
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'muse-http-'))
    store = new MemStore()
    hub = makeHub(
      store,
      {
        get t() {
          return Date.now()
        },
      } as { t: number },
      root,
    )
    await hub.stop()
    hub = new MuseBridgeHub({
      store, stateRoot: root, allowedUids: new Set(['3']), multiBridge: true,
      rate: { imagePerHour: 30, imagePerDay: 200, videoPerHour: 10, videoPerDay: 40 },
      cliTimeoutSec: { image: 120, video: 300 },
    })
    const h = makeMuseBridgeHttpHandler({ hub, store, pollHoldMs: 1500 })
    server = createServer(
      (req, res) => void h(req, res, { clientIp: String(req.headers['x-test-ip'] ?? '1.1.1.1') }),
    )
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/muse-bridge/v1`
  })
  afterEach(async () => {
    hub.stop()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    rmSync(root, { recursive: true, force: true })
  })

  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    const text = await r.text()
    return { status: r.status, json: text ? JSON.parse(text) : null }
  }

  it('source GET requires token, session, nonce and ack; serves ranges only until finish', async () => {
    const sid = (await post('/hello', { bridge_version: '0.5.0' })).json.session_id
    const hdr = { 'x-muse-bridge-session': sid }
    await hub.submit('3', null, { kind: 'image', prompt: 'x', source_images: [PNG.toString('base64')] })
    const job = (await post('/poll', {}, hdr)).json.job
    const get = (extra: Record<string, string> = {}, n = '0') => fetch(`${base}/jobs/${job.id}/sources/${n}`, {
      headers: { authorization: `Bearer ${TOKEN}`, ...hdr, 'x-job-nonce': job.nonce, ...extra },
    })
    assert.equal((await get({ authorization: 'Bearer invalid' })).status, 401)
    assert.equal((await get({ 'x-muse-bridge-session': '' })).status, 400)
    assert.equal((await get()).status, 410)
    await post(`/jobs/${job.id}/heartbeat`, { job_nonce: job.nonce }, hdr)
    assert.equal((await get({ 'x-job-nonce': 'wrong' })).status, 410)
    assert.equal((await get({}, '1')).status, 404)
    const full = await get()
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('cache-control'), 'no-store')
    assert.equal(full.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), PNG)
    for (const [range, start, end] of [['bytes=0-7', 0, 7], ['bytes=8-', 8, PNG.length - 1], ['bytes=-4', PNG.length - 4, PNG.length - 1]] as const) {
      const r = await get({ range })
      assert.equal(r.status, 206)
      assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/${PNG.length}`)
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG.subarray(start, end + 1))
    }
    for (const range of ['bytes=9999-', 'bytes=7-2', 'bytes=0-1,4-5', 'bytes=-0', 'bad']) {
      const r = await get({ range })
      assert.equal(r.status, 416, range)
      assert.equal(r.headers.get('content-range'), `bytes */${PNG.length}`)
    }
    await post(`/jobs/${job.id}/result`, { job_nonce: job.nonce, ok: false, error_code: 'MUSE_INVALID_INPUT' }, hdr)
    assert.equal((await get()).status, 410)
    await post('/hello', { bridge_version: '0.5.0' })
    assert.equal((await get()).status, 409)
  })

  it('401 for a bad token, 429 after repeated failures from one IP', async () => {
    let last = 0
    for (let i = 0; i < 12; i++) {
      last = (
        await post(
          '/hello',
          {},
          { authorization: `Bearer mbr_${'y'.repeat(43)}`, 'x-test-ip': '9.9.9.9' },
        )
      ).status
    }
    assert.equal(last, 429)
    assert.equal((await post('/hello', {}, { 'x-test-ip': '8.8.8.8' })).status, 200)
  })

  it('hello tells the bridge to hold polls 15 s (OCV5-758: a 25 s idle hold was cut in transit)', async () => {
    assert.equal(POLL_HOLD_SEC, 15)
    const hello = (await post('/hello', { bridge_version: '0.5.3' })).json
    assert.equal(hello.poll_hold_sec, 15)
  })

  it('unknown session → 400 (hello again), superseded → 409, empty poll → 204', async () => {
    assert.equal((await post('/poll', {}, { 'x-muse-bridge-session': 'nope' })).status, 400)
    const a = (await post('/hello', { bridge_version: '0.3.0' })).json.session_id
    const b = (await post('/hello', { bridge_version: '0.3.0' })).json.session_id
    assert.equal((await post('/poll', {}, { 'x-muse-bridge-session': a })).status, 409)
    assert.equal((await post('/poll', {}, { 'x-muse-bridge-session': b })).status, 204)
  })

  it('binds independent tokens to sessions and all attempt endpoints to their assigned bridge', async () => {
    const secondToken = `mbr_${'z'.repeat(43)}`
    store.creds.set(sha(Buffer.from(secondToken)), '2')
    const a = (await post('/hello', { bridge_version: '0.5.0' })).json.session_id
    const b = (await post('/hello', { bridge_version: '0.3.0' }, {
      authorization: `Bearer ${secondToken}`,
    })).json.session_id
    const ah = { 'x-muse-bridge-session': a }
    const bh = { authorization: `Bearer ${secondToken}`, 'x-muse-bridge-session': b }
    const id = await hub.submit('3', null, {
      kind: 'image', prompt: 'x', source_images: [PNG.toString('base64')],
    })
    assert.equal((await post('/poll', {}, { ...ah, authorization: `Bearer ${secondToken}` })).status, 400)
    const wire = (await post('/poll', {}, ah)).json.job
    assert.equal(wire.id, id)
    assert.ok(wire.source_refs, 'assigned 0.5 capability survives the later 0.3 hello')
    const payload = { job_nonce: wire.nonce }
    assert.equal((await post(`/jobs/${id}/heartbeat`, payload, bh)).status, 410)
    assert.equal((await post(`/jobs/${id}/heartbeat`, payload, ah)).status, 200)
    assert.equal((await post(`/jobs/${id}/result`, { ...payload, ok: false }, bh)).status, 410)
    const source = await fetch(`${base}/jobs/${id}/sources/0`, {
      headers: { ...bh, 'x-job-nonce': wire.nonce },
    })
    assert.equal(source.status, 410)
    const chunk = await fetch(`${base}/jobs/${id}/files/0/chunks/0`, {
      method: 'PUT', headers: { ...bh, 'x-job-nonce': wire.nonce, 'x-chunk-sha256': sha(WEBP) },
      body: WEBP,
    })
    assert.equal(chunk.status, 410)
    assert.equal((await hub.view('3', id, 0))?.status, 'running')
  })

  // Observe the first poll only after the HTTP body has been read and the real
  // hub has registered its waiter. Do not substitute a fake poll response.
  function observeFirstPoll() {
    const poll = hub.poll.bind(hub)
    return new Promise<{ signal: AbortSignal | undefined; result: Promise<MuseWireJob | null> }>((resolve) => {
      hub.poll = (id, ms, signal) => {
        hub.poll = poll
        const result = poll(id, ms, signal)
        resolve({ signal, result })
        return result
      }
    })
  }

  it('a live poll keeps waiting after its body is read and receives a job submitted later', { timeout: 5_000 }, async () => {
    const sid = (await post('/hello', {})).json.session_id
    const started = observeFirstPoll()
    const polling = post('/poll', {}, { 'x-muse-bridge-session': sid })
    const { signal } = await Promise.race([
      started,
      polling.then(() => { throw new Error('poll returned before reaching the hub') }),
    ])
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(signal?.aborted, false)
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const r = await polling
    assert.equal(r.status, 200)
    assert.equal(r.json.job.id, id)
  })

  it('an aborted poll does not swallow the next job', { timeout: 5_000 }, async () => {
    const sid = (await post('/hello', {})).json.session_id
    const started = observeFirstPoll()
    const request = new Promise<void>((resolve, reject) => {
      const req = httpRequest(`${base}/poll`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-muse-bridge-session': sid,
          'content-type': 'application/json',
        },
      })
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
      })
      req.once('close', () => resolve())
      req.end('{}')
      void started.then(() => req.destroy())
    })
    const { signal, result } = await Promise.race([
      started,
      request.then(() => { throw new Error('poll closed before reaching the hub') }),
    ])
    await request
    assert.equal(await result, null)
    assert.equal(signal?.aborted, true)
    const id = await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const r = await post('/poll', {}, { 'x-muse-bridge-session': sid })
    assert.equal(r.status, 200)
    assert.equal(r.json.job.id, id)
  })

  it('heartbeat with a stale nonce → 410; chunk + result round trip', async () => {
    const sid = (await post('/hello', {})).json.session_id
    const hdr = { 'x-muse-bridge-session': sid }
    await hub.submit('3', null, { kind: 'image', prompt: 'x' })
    const job = (await post('/poll', {}, hdr)).json.job
    assert.equal((await post(`/jobs/${job.id}/heartbeat`, { job_nonce: 'stale' }, hdr)).status, 410)
    assert.equal(
      (await post(`/jobs/${job.id}/heartbeat`, { job_nonce: job.nonce }, hdr)).status,
      200,
    )
    const put = await fetch(`${base}/jobs/${job.id}/files/0/chunks/0`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...hdr,
        'x-job-nonce': job.nonce,
        'x-chunk-sha256': sha(WEBP),
        'content-type': 'application/octet-stream',
      },
      body: WEBP,
    })
    assert.equal(put.status, 200)
    const res = await post(
      `/jobs/${job.id}/result`,
      {
        job_nonce: job.nonce,
        ok: true,
        files: [{ idx: 0, mime: 'image/webp', bytes: WEBP.length, sha256: sha(WEBP), chunks: 1 }],
      },
      hdr,
    )
    assert.equal(res.status, 200)
    assert.equal((await hub.view('3', job.id, 0))?.status, 'succeeded')
    assert.equal((await post('/jobs/../../etc/heartbeat', {}, hdr)).status, 404)
  })

  it('GET sources (bridge 0.5): 410 before the ack, whole file, a Range slice, 416, 404', async () => {
    const sid = (await post('/hello', { bridge_version: '0.5.0' })).json.session_id
    const hdr = { 'x-muse-bridge-session': sid }
    const src = pngOf(3000)
    await hub.submit('3', null, {
      kind: 'video',
      prompt: 'x',
      source_images: [src.toString('base64')],
    })
    const job = (await post('/poll', {}, hdr)).json.job
    assert.equal(job.source_images, null)
    assert.equal(job.source_refs[0].sha256, sha(src))
    const get = (n: number, extra: Record<string, string> = {}, nonce = job.nonce) =>
      fetch(`${base}/jobs/${job.id}/sources/${n}`, {
        headers: { authorization: `Bearer ${TOKEN}`, ...hdr, 'x-job-nonce': nonce, ...extra },
      })
    assert.equal((await get(0)).status, 410)
    assert.equal(
      (await post(`/jobs/${job.id}/heartbeat`, { job_nonce: job.nonce }, hdr)).status,
      200,
    )
    assert.equal((await get(0, {}, 'stale')).status, 410)
    const whole = await get(0)
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('x-source-sha256'), sha(src))
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(src))
    const part = await get(0, { range: 'bytes=1000-1999' })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-range'), 'bytes 1000-1999/3000')
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(src.subarray(1000, 2000)))
    assert.equal((await get(0, { range: 'bytes=3000-' })).status, 416)
    assert.equal((await get(1)).status, 404)
    const noSession = await fetch(`${base}/jobs/${job.id}/sources/0`, {
      headers: { authorization: `Bearer ${TOKEN}`, 'x-job-nonce': job.nonce },
    })
    assert.equal(noSession.status, 400)
  })
})
