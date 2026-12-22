import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { PgListenHub, type PgListenClientLike } from '../db/pgListenHub.js'
import { parseMigrationDirectives } from '../db/migrateDirectives.js'
import { DEFAULT_R2_FETCH_TIMEOUT_MS, R2CasBlobStore } from '../db/sessions/r2CasBlobStore.js'
import {
  DEFAULT_TAPE_COLD_ARCHIVE_MAX_CONSECUTIVE_FAILURES,
  archiveColdTurnTapes,
} from '../db/sessions/tapeColdArchiver.js'
import type { TapeColdBlobStore } from '../db/tapePayloadCodec.js'

const TEST_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE'
const TEST_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class GatedListenClient extends EventEmitter implements PgListenClientLike {
  readonly queries: string[] = []
  ended = false
  onConnect?: () => Promise<void>
  onQuery?: (sql: string) => Promise<void>

  async connect(): Promise<void> {
    await this.onConnect?.()
  }

  async query(sql: string): Promise<void> {
    this.queries.push(sql)
    await this.onQuery?.(sql)
  }

  async end(): Promise<void> {
    this.ended = true
  }

  emitNotification(channel: string, payload?: string): void {
    this.emit('notification', { channel, payload })
  }
}

describe('P0 storage hardening: PgListenHub', () => {
  test('never drops LISTEN for channels subscribed while connect or initial LISTEN is in flight', async () => {
    const connectGate = createDeferred()
    const listenAGate = createDeferred()
    const listenAStarted = createDeferred()
    const clients: GatedListenClient[] = []

    const hub = new PgListenHub({
      connectionString: 'postgres://fake/p0-listen',
      createClient: () => {
        const c = new GatedListenClient()
        c.onConnect = () => connectGate.promise
        c.onQuery = async (sql) => {
          if (sql === 'LISTEN ch_a') {
            listenAStarted.resolve()
            await listenAGate.promise
          }
        }
        clients.push(c)
        return c
      },
    })

    const received: string[] = []
    const subAPromise = hub.subscribeChannel({
      channel: 'ch_a',
      onNotification: (p) => received.push(`a:${p}`),
    })
    // Subscribed while c.connect() is still pending (this.client === null).
    const subBPromise = hub.subscribeChannel({
      channel: 'ch_b',
      onNotification: (p) => received.push(`b:${p}`),
    })

    connectGate.resolve()
    await listenAStarted.promise

    // Subscribed after connect() resolved while openClient is still running LISTEN ch_a.
    const subCPromise = hub.subscribeChannel({
      channel: 'ch_c',
      onNotification: (p) => received.push(`c:${p}`),
    })

    listenAGate.resolve()
    const [, subB] = await Promise.all([subAPromise, subBPromise, subCPromise])

    assert.equal(clients.length, 1)
    assert.deepEqual(
      new Set(clients[0]!.queries),
      new Set(['LISTEN ch_a', 'LISTEN ch_b', 'LISTEN ch_c']),
    )

    clients[0]!.emitNotification('ch_a', '1')
    clients[0]!.emitNotification('ch_b', '2')
    clients[0]!.emitNotification('ch_c', '3')
    assert.deepEqual(received, ['a:1', 'b:2', 'c:3'])

    // Unsubscribing and re-subscribing a channel must re-issue LISTEN.
    await subB.unsubscribe()
    assert.ok(clients[0]!.queries.includes('UNLISTEN ch_b'))
    const queriesBeforeResub = clients[0]!.queries.filter((q) => q === 'LISTEN ch_b').length
    await hub.subscribeChannel({
      channel: 'ch_b',
      onNotification: (p) => received.push(`b2:${p}`),
    })
    assert.equal(
      clients[0]!.queries.filter((q) => q === 'LISTEN ch_b').length,
      queriesBeforeResub + 1,
    )
    clients[0]!.emitNotification('ch_b', '4')
    assert.equal(received.at(-1), 'b2:4')

    await hub.close()
    assert.equal(clients[0]!.ended, true)
  })
})

describe('P0 storage hardening: R2CasBlobStore timeouts', () => {
  test('validates fetchTimeoutMs and passes AbortSignal.timeout to HEAD, PUT, and GET', async () => {
    assert.equal(DEFAULT_R2_FETCH_TIMEOUT_MS, 30_000)
    assert.throws(
      () =>
        new R2CasBlobStore({
          endpoint: 'https://acc.r2.cloudflarestorage.com',
          bucket: 'bucket',
          accessKeyId: TEST_ACCESS_KEY_ID,
          secretAccessKey: TEST_SECRET_ACCESS_KEY,
          fetchTimeoutMs: 0,
        }),
      /invalid fetchTimeoutMs/,
    )

    const seen: Array<{ method: string; hasSignal: boolean }> = []
    const fetchFn: typeof globalThis.fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      seen.push({ method, hasSignal: init?.signal instanceof AbortSignal })
      if (method === 'HEAD') return new Response(null, { status: 404 })
      if (method === 'PUT') return new Response('', { status: 200 })
      return new Response(new Uint8Array(Buffer.from('ok')), { status: 200 })
    }
    const store = new R2CasBlobStore({
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'bucket',
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      fetchTimeoutMs: 500,
      fetchFn,
    })

    const stored = await store.storePhysicalObject(Buffer.from('ok'))
    assert.equal(await store.readRemoteObjectOnly(stored.sha256).then((b) => b?.toString()), 'ok')
    assert.deepEqual(seen, [
      { method: 'HEAD', hasSignal: true },
      { method: 'PUT', hasSignal: true },
      { method: 'GET', hasSignal: true },
    ])
  })

  test('aborts stalled HEAD and GET requests when fetchTimeoutMs expires', async () => {
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) {
          reject(new Error('missing AbortSignal'))
          return
        }
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        // AbortSignal.timeout() uses an unref'd timer in Node; mimic an open socket handle.
        const keepAlive = setTimeout(() => {}, 5_000)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(keepAlive)
            reject(signal.reason)
          },
          { once: true },
        )
      })

    const store = new R2CasBlobStore({
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'bucket',
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      fetchTimeoutMs: 30,
      fetchFn: hangingFetch,
    })

    const digest = 'b'.repeat(64)
    await assert.rejects(() => store.headPhysicalObject(digest), /TimeoutError|aborted/i)
    await assert.rejects(() => store.readRemoteObjectOnly(digest), /TimeoutError|aborted/i)
  })
})

function createMemoryCasStore(): TapeColdBlobStore {
  const objects = new Map<string, Buffer>()
  return {
    async storePhysicalObject(bytes: Uint8Array) {
      const buf = Buffer.from(bytes)
      const digest = sha256(buf)
      objects.set(digest, buf)
      return { sha256: digest, sizeBytes: buf.length, storageUri: `cas://sha256/${digest}` }
    },
    async readPhysicalObject(digest: string) {
      return objects.get(digest) ?? null
    },
  }
}

function createFakeTapePool(tapes: Array<{ tapeId: string; corrupted?: boolean }>) {
  const selectedTapeIds: string[] = []
  const updatedTapeIds: string[] = []
  const handleQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM client_session_turn_tapes t')) {
      return {
        rows: tapes.map((t) => ({ session_id: 's1', user_id: 'c:1', tape_id: t.tapeId })),
        rowCount: tapes.length,
      }
    }
    if (sql.includes('SELECT ordinal, content_sha256, payload')) {
      const tapeId = String(params?.[2] ?? '')
      selectedTapeIds.push(tapeId)
      const spec = tapes.find((t) => t.tapeId === tapeId)
      const payload = Buffer.from(JSON.stringify({ tapeId }), 'utf8')
      return {
        rows: [
          {
            ordinal: 0,
            content_sha256: spec?.corrupted ? '0'.repeat(64) : sha256(payload),
            payload,
            payload_encoding: 'raw',
            visible_payload: null,
            visible_payload_encoding: 'raw',
            visible_content_sha256: null,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('SELECT finalized_at::text')) {
      return { rows: [{ finalized_at: '1000' }], rowCount: 1 }
    }
    if (sql.includes('UPDATE client_session_turn_tape_records')) {
      updatedTapeIds.push(String(params?.[2] ?? ''))
      return { rows: [{ ordinal: 0 }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const pool = {
    query: handleQuery,
    async connect() {
      return { query: handleQuery, release() {} }
    },
  } as unknown as Pool
  return { pool, selectedTapeIds, updatedTapeIds }
}

describe('P0 storage hardening: tapeColdArchiver head-of-line & migration', () => {
  test('skips corrupted tape and continues archiving later healthy tapes', async () => {
    const store = createMemoryCasStore()
    const errors: unknown[] = []
    const { pool, updatedTapeIds } = createFakeTapePool([
      { tapeId: 't1-bad', corrupted: true },
      { tapeId: 't2-ok' },
      { tapeId: 't3-ok' },
    ])

    const res = await archiveColdTurnTapes(pool, { store, onError: (e) => errors.push(e) })
    assert.equal(res.archivedTapes, 2)
    assert.equal(res.archivedRecords, 2)
    assert.equal(res.skippedRecords, 1)
    assert.equal(errors.length, 1)
    assert.deepEqual(updatedTapeIds, ['t2-ok', 't3-ok'])
  })

  test('breaks after maxConsecutiveFailures and resets streak on success', async () => {
    assert.equal(DEFAULT_TAPE_COLD_ARCHIVE_MAX_CONSECUTIVE_FAILURES, 5)
    const store = createMemoryCasStore()

    const outage = createFakeTapePool([
      { tapeId: 't1', corrupted: true },
      { tapeId: 't2', corrupted: true },
      { tapeId: 't3', corrupted: true },
      { tapeId: 't4' },
      { tapeId: 't5' },
    ])
    const outageRes = await archiveColdTurnTapes(outage.pool, {
      store,
      maxConsecutiveFailures: 3,
      onError: () => {},
    })
    assert.equal(outageRes.archivedTapes, 0)
    assert.equal(outageRes.skippedRecords, 3)
    assert.deepEqual(outage.selectedTapeIds, ['t1', 't2', 't3'])

    const intermittent = createFakeTapePool([
      { tapeId: 't1', corrupted: true },
      { tapeId: 't2', corrupted: true },
      { tapeId: 't3' },
      { tapeId: 't4', corrupted: true },
      { tapeId: 't5', corrupted: true },
      { tapeId: 't6' },
    ])
    const intermittentRes = await archiveColdTurnTapes(intermittent.pool, {
      store,
      maxConsecutiveFailures: 3,
      onError: () => {},
    })
    assert.equal(intermittentRes.archivedTapes, 2)
    assert.equal(intermittentRes.skippedRecords, 4)
    assert.deepEqual(intermittent.updatedTapeIds, ['t3', 't6'])
  })

  test('safe online index migration uses -- no-transaction and CONCURRENTLY', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const sqlPath = path.resolve(
      here,
      '../db/migrations/20261222063000_tape_cold_archive_indexes.sql',
    )
    const sql = readFileSync(sqlPath, 'utf8')
    assert.match(sql, /^-- no-transaction\b/m)
    assert.match(sql, /^-- order-dependency: 20261208160001_tape_payload_compression_and_tier\b/m)
    assert.match(sql, /^-- statement-timeout: 10min\b/m)
    const directives = parseMigrationDirectives(sql)
    assert.equal(directives.noTransaction, true)
    assert.equal(directives.statementTimeout, '10min')
    assert.match(
      sql,
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cstt_finalized_at_not_null\s+ON client_session_turn_tapes \(finalized_at ASC\)\s+WHERE finalized_at IS NOT NULL;/,
    )
    assert.match(
      sql,
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_csttr_unarchived_tape_ordinal\s+ON client_session_turn_tape_records \(session_id, user_id, tape_id, ordinal\)\s+WHERE payload_encoding <> 'cold_cas';/,
    )
    assert.doesNotMatch(sql, /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|RENAME\s+TO)\b/i)
  })
})
