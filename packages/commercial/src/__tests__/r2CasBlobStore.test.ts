import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { resolveConfiguredTapeColdBlobStore } from '../bootstrap/opsSchedulersBootstrap.js'
import {
  resolveLiveFrameVacuumWatermarkRows,
  startLiveFrameMaintenanceScheduler,
} from '../db/liveFrameMaintenanceScheduler.js'
import {
  type SelectedTapeUnit,
  hydrateUnifiedTimelineTapeUnits,
} from '../db/sessions/pgTimelineUnitHydrator.js'
import {
  R2CasBlobStore,
  buildR2SigV4SignedRequest,
  resolveR2CasBlobStoreConfigFromEnv,
} from '../db/sessions/r2CasBlobStore.js'
import {
  archiveColdTurnTapes,
  resolveTapeColdVacuumWatermarkRows,
  startTapeColdArchiver,
} from '../db/sessions/tapeColdArchiver.js'
import {
  decodeTapePayloadAsync,
  decodeTapeRecordFieldsAsync,
  encodeColdCasEnvelope,
  encodeTapePayload,
  registerDefaultTapeColdBlobStore,
} from '../db/tapePayloadCodec.js'

const TEST_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE'
const TEST_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function createMockR2Server() {
  const objects = new Map<string, { body: Buffer; contentType: string; etag: string }>()
  const requests: Array<{
    method: string
    url: string
    headers: Record<string, string>
  }> = []
  let corruptReadForKey: string | null = null

  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k.toLowerCase()] = String(v)
    }
    requests.push({ method, url: urlStr, headers })

    assert.match(
      headers.authorization ?? '',
      /^AWS4-HMAC-SHA256 Credential=[^,]+, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
    )
    assert.match(headers['x-amz-date'] ?? '', /^\d{8}T\d{6}Z$/)
    assert.match(headers['x-amz-content-sha256'] ?? '', /^[0-9a-f]{64}$/)

    const parsed = new URL(urlStr)
    const objKey = parsed.pathname

    if (method === 'HEAD') {
      const existing = objects.get(objKey)
      if (!existing) return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: {
          'content-length': String(existing.body.byteLength),
          etag: existing.etag,
        },
      })
    }

    if (method === 'PUT') {
      const bodyBuf = Buffer.isBuffer(init?.body)
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : Buffer.from(String(init?.body ?? ''), 'utf8')
      const actualSha = sha256Hex(bodyBuf)
      if (headers['x-amz-content-sha256'] !== actualSha) {
        return new Response('XAmzContentSHA256Mismatch', { status: 400 })
      }
      objects.set(objKey, {
        body: bodyBuf,
        contentType: headers['content-type'] ?? 'application/octet-stream',
        etag: `"${actualSha.slice(0, 32)}"`,
      })
      return new Response('', { status: 200 })
    }

    if (method === 'GET') {
      const existing = objects.get(objKey)
      if (!existing) return new Response('NoSuchKey', { status: 404 })
      if (corruptReadForKey === objKey) {
        const corrupted = Buffer.from(existing.body)
        corrupted[0] = (corrupted[0] ?? 0) ^ 0xff
        return new Response(new Uint8Array(corrupted), { status: 200 })
      }
      return new Response(new Uint8Array(existing.body), {
        status: 200,
        headers: { 'content-length': String(existing.body.byteLength) },
      })
    }

    return new Response('MethodNotAllowed', { status: 405 })
  }

  return {
    objects,
    requests,
    fetchFn,
    setCorruptReadForKey(key: string | null) {
      corruptReadForKey = key
    },
  }
}

describe('R2CasBlobStore & AWS SigV4 signing (OCV5-1185 P0-1B)', () => {
  test('builds deterministic AWS SigV4 canonical request, sorted headers, and valid HMAC-SHA256 signature', () => {
    const fixedNow = new Date('2026-12-09T18:05:09.123Z')
    const payload = Buffer.from('deterministic-cold-tape-envelope', 'utf8')
    const payloadSha = sha256Hex(payload)
    const url = new URL(
      'https://acc123.r2.cloudflarestorage.com/oc-cold-tapes/v5-prod/objects/ab/abcdef?partNumber=1&uploadId=u!1',
    )

    const signed = buildR2SigV4SignedRequest({
      method: 'PUT',
      url,
      region: 'auto',
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      payloadSha256: payloadSha,
      now: fixedNow,
      extraHeaders: {
        'Content-Type': '  application/octet-stream  ',
        'X-Custom-Meta': 'alpha   beta',
      },
    })

    assert.equal(signed.amzDate, '20261209T180509Z')
    assert.equal(signed.credentialScope, '20261209/auto/s3/aws4_request')
    assert.equal(
      signed.signedHeaders,
      'content-type;host;x-amz-content-sha256;x-amz-date;x-custom-meta',
    )

    const expectedCanonical = [
      'PUT',
      '/oc-cold-tapes/v5-prod/objects/ab/abcdef',
      'partNumber=1&uploadId=u%211',
      `content-type:application/octet-stream\nhost:acc123.r2.cloudflarestorage.com\nx-amz-content-sha256:${payloadSha}\nx-amz-date:20261209T180509Z\nx-custom-meta:alpha beta\n`,
      'content-type;host;x-amz-content-sha256;x-amz-date;x-custom-meta',
      payloadSha,
    ].join('\n')
    assert.equal(signed.canonicalRequest, expectedCanonical)

    // Independently derive signing key & verify signature
    const kDate = createHmac('sha256', `AWS4${TEST_SECRET_ACCESS_KEY}`).update('20261209').digest()
    const kRegion = createHmac('sha256', kDate).update('auto').digest()
    const kService = createHmac('sha256', kRegion).update('s3').digest()
    const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
    const expectedSig = createHmac('sha256', kSigning).update(signed.stringToSign).digest('hex')

    assert.equal(signed.signature, expectedSig)
    assert.equal(
      signed.headers.authorization,
      `AWS4-HMAC-SHA256 Credential=${TEST_ACCESS_KEY_ID}/20261209/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-custom-meta, Signature=${expectedSig}`,
    )
    assert.equal('host' in signed.headers, false)
  })

  test('supports HEAD, PUT, idempotent dedup PUT, GET, 404 miss, and digest mismatch fail-closed', async () => {
    const mock = createMockR2Server()
    const store = new R2CasBlobStore({
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'oc-tape-cas',
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      region: 'auto',
      prefix: '/prod-v5/',
      fetchFn: mock.fetchFn,
      now: () => new Date('2026-12-09T18:10:00Z'),
    })

    const missingSha = 'a'.repeat(64)
    assert.deepEqual(await store.headPhysicalObject(missingSha), { exists: false })
    assert.equal(await store.readPhysicalObject(missingSha), null)

    const payload = Buffer.from('{"tape":"cold-r2-roundtrip"}'.repeat(120), 'utf8')
    const expectedSha = sha256Hex(payload)
    assert.equal(
      store.buildObjectKey(expectedSha),
      `prod-v5/objects/${expectedSha.slice(0, 2)}/${expectedSha}`,
    )

    const stored1 = await store.storePhysicalObject(payload)
    assert.deepEqual(stored1, {
      sha256: expectedSha,
      sizeBytes: payload.byteLength,
      storageUri: `cas://sha256/${expectedSha}`,
    })

    const putCountAfterFirst = mock.requests.filter((r) => r.method === 'PUT').length
    assert.equal(putCountAfterFirst, 1)

    // Second store of identical content skips redundant PUT after HEAD hit
    const stored2 = await store.storePhysicalObject(payload)
    assert.deepEqual(stored2, stored1)
    assert.equal(mock.requests.filter((r) => r.method === 'PUT').length, 1)

    const readBack = await store.readPhysicalObject(expectedSha)
    assert.ok(readBack?.equals(payload))

    // Fail-closed on corrupted remote bytes (SHA-256 mismatch)
    mock.setCorruptReadForKey(`/oc-tape-cas/${store.buildObjectKey(expectedSha)}`)
    await assert.rejects(() => store.readPhysicalObject(expectedSha), /SHA-256 integrity mismatch/)

    // Fail-closed on malformed sha256
    await assert.rejects(() => store.readPhysicalObject('not-a-sha256'), /invalid CAS sha256/)
  })

  test('resolves R2 env config fail-closed on partial env and prioritizes R2 over LocalCas in bootstrap', async () => {
    assert.equal(resolveR2CasBlobStoreConfigFromEnv({}), null)
    assert.throws(
      () =>
        resolveR2CasBlobStoreConfigFromEnv({
          COMMERCIAL_TAPE_COLD_R2_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
          COMMERCIAL_TAPE_COLD_R2_BUCKET: 'oc-cas',
        }),
      /incomplete COMMERCIAL_TAPE_COLD_R2_\* configuration/,
    )

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ocv5-r2-fallback-'))
    try {
      const r2Preferred = resolveConfiguredTapeColdBlobStore({
        COMMERCIAL_TAPE_COLD_R2_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
        COMMERCIAL_TAPE_COLD_R2_BUCKET: 'oc-cas',
        COMMERCIAL_TAPE_COLD_R2_ACCESS_KEY_ID: TEST_ACCESS_KEY_ID,
        COMMERCIAL_TAPE_COLD_R2_SECRET_ACCESS_KEY: TEST_SECRET_ACCESS_KEY,
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      })
      assert.ok(r2Preferred instanceof R2CasBlobStore)

      const localFallback = resolveConfiguredTapeColdBlobStore({
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      })
      assert.ok(localFallback !== null && !(localFallback instanceof R2CasBlobStore))

      assert.equal(resolveConfiguredTapeColdBlobStore({}), null)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('integrates R2CasBlobStore end-to-end with archiveColdTurnTapes and non-transactional VACUUM (ANALYZE) watermark', async () => {
    const mock = createMockR2Server()
    const store = new R2CasBlobStore({
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'oc-tape-cas',
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      fetchFn: mock.fetchFn,
    })
    registerDefaultTapeColdBlobStore(store)

    try {
      const rawPayload = Buffer.from(
        JSON.stringify({ id: 'm-r2', role: 'assistant', text: 'r2 cold archive '.repeat(220) }),
        'utf8',
      )
      const encoded = encodeTapePayload(rawPayload, { compress: true })

      let inTx = false
      const sqlTrace: Array<{ sql: string; inTx: boolean }> = []

      const handleQuery = async (sql: string, params: unknown[] = []) => {
        const trimmed = sql.trim()
        if (trimmed === 'BEGIN') {
          inTx = true
          sqlTrace.push({ sql: 'BEGIN', inTx: true })
          return { rows: [], rowCount: 0 }
        }
        if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
          sqlTrace.push({ sql: trimmed, inTx })
          inTx = false
          return { rows: [], rowCount: 0 }
        }
        sqlTrace.push({ sql: trimmed, inTx })
        if (trimmed.includes('FROM client_session_turn_tapes t')) {
          return {
            rows: [{ session_id: 'sess-r2', user_id: 'c:7', tape_id: 'tape-r2-1' }],
            rowCount: 1,
          }
        }
        if (trimmed.includes('SELECT ordinal, content_sha256, payload')) {
          return {
            rows: [
              {
                ordinal: 0,
                content_sha256: sha256Hex(rawPayload),
                payload: encoded.bytes,
                payload_encoding: encoded.encoding,
                visible_payload: null,
                visible_payload_encoding: 'raw',
                visible_content_sha256: null,
              },
              {
                ordinal: 1,
                content_sha256: sha256Hex(rawPayload),
                payload: encoded.bytes,
                payload_encoding: encoded.encoding,
                visible_payload: null,
                visible_payload_encoding: 'raw',
                visible_content_sha256: null,
              },
            ],
            rowCount: 2,
          }
        }
        if (trimmed.includes('FOR UPDATE')) {
          return { rows: [{ finalized_at: '1700000000000' }], rowCount: 1 }
        }
        if (trimmed.includes('UPDATE client_session_turn_tape_records')) {
          const ordinals = params[3] as number[]
          return { rows: ordinals.map((o) => ({ ordinal: o })), rowCount: ordinals.length }
        }
        if (trimmed.startsWith('VACUUM (ANALYZE)')) {
          assert.equal(inTx, false, 'VACUUM (ANALYZE) must run strictly outside BEGIN..COMMIT')
          return { rows: [], rowCount: 0 }
        }
        throw new Error(`unexpected SQL: ${trimmed}`)
      }

      const pool = {
        query: handleQuery,
        async connect() {
          return { query: handleQuery, release() {} }
        },
      } as unknown as Pool

      const res = await archiveColdTurnTapes(pool, {
        store,
        vacuumWatermarkRows: 2,
      })
      assert.equal(res.archivedTapes, 1)
      assert.equal(res.archivedRecords, 2)

      const vacuumEntries = sqlTrace.filter((e) => e.sql.startsWith('VACUUM (ANALYZE)'))
      assert.equal(vacuumEntries.length, 1)
      assert.equal(vacuumEntries[0]?.inTx, false)
      assert.equal(vacuumEntries[0]?.sql, 'VACUUM (ANALYZE) client_session_turn_tape_records')

      const decoded = await decodeTapePayloadAsync(Buffer.alloc(0), 'cold_cas', {
        coldBlobRef: `cas://sha256/${[...mock.objects.keys()][0]!.split('/').pop()!}`,
      })
      assert.ok(decoded.equals(rawPayload))
    } finally {
      registerDefaultTapeColdBlobStore(null)
    }
  })

  test('cumulative watermark vacuum hooks fire across ticks and isolate errors in both schedulers', async () => {
    assert.equal(resolveTapeColdVacuumWatermarkRows(0), 0)
    assert.equal(resolveTapeColdVacuumWatermarkRows('250'), 250)
    assert.equal(resolveLiveFrameVacuumWatermarkRows(0), 0)
    assert.equal(resolveLiveFrameVacuumWatermarkRows('1200'), 1200)

    // 1. startTapeColdArchiver cumulative watermark + error isolation
    const coldVacuumCalls: Array<{
      archivedRecordsSinceLastVacuum: number
      thresholdRows: number
    }> = []
    const coldErrors: unknown[] = []
    const dummyStore = {
      storePhysicalObject: async () => ({
        sha256: '0'.repeat(64),
        sizeBytes: 0,
        storageUri: `cas://sha256/${'0'.repeat(64)}`,
      }),
      readPhysicalObject: async () => Buffer.alloc(0),
    }
    const coldHandle = startTapeColdArchiver({
      pool: {} as Pool,
      store: dummyStore,
      enabled: true,
      runOnStart: false,
      vacuumWatermarkRows: 5,
      archiveFn: async () => ({
        archivedTapes: 1,
        archivedRecords: 3,
        reclaimedPayloadBytes: 300,
        skippedRecords: 0,
      }),
      onVacuumWatermark: async (_pool, info) => {
        coldVacuumCalls.push(info)
        if (coldVacuumCalls.length === 2) {
          throw new Error('vacuum-lock-timeout')
        }
      },
      onError: (e) => coldErrors.push(e),
    })

    await coldHandle.runNow() // 3 < 5
    assert.equal(coldVacuumCalls.length, 0)
    await coldHandle.runNow() // 6 >= 5 -> fires & resets to 0
    assert.deepEqual(coldVacuumCalls, [{ archivedRecordsSinceLastVacuum: 6, thresholdRows: 5 }])
    await coldHandle.runNow() // 3 < 5
    assert.equal(coldVacuumCalls.length, 1)
    const tick4 = await coldHandle.runNow() // 6 >= 5 -> fires, throws, isolated via onError
    assert.equal(tick4.archivedRecords, 3)
    assert.equal(coldVacuumCalls.length, 2)
    assert.equal(coldErrors.length, 1)
    assert.match(String(coldErrors[0]), /vacuum-lock-timeout/)
    coldHandle.stop()

    // 2. startLiveFrameMaintenanceScheduler cumulative watermark + non-transactional SQL + error isolation
    const liveSql: string[] = []
    const liveErrors: unknown[] = []
    const livePool = {
      query: async (sql: string) => {
        liveSql.push(sql)
        if (liveSql.length === 2) throw new Error('live-vacuum-timeout')
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool

    const liveHandle = startLiveFrameMaintenanceScheduler({
      pool: livePool,
      runOnStart: false,
      vacuumWatermarkRows: 100,
      pruneFn: async () => ({ deletedFrames: 40, prunedStreams: 2 }),
      retireFn: async () => ({ retired: 1 }),
      pruneRetiredFn: async () => ({ deletedFrames: 15, prunedStreams: 1, deletedStreams: 1 }),
      pruneLegacyRetiredFn: async () => ({ deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 }),
      onError: (e) => liveErrors.push(e),
    })

    await liveHandle.runNow() // 40 + 15 + 1 = 56 < 100
    assert.equal(liveSql.length, 0)
    await liveHandle.runNow() // 112 >= 100 -> fires VACUUM (ANALYZE) & resets
    assert.deepEqual(liveSql, [
      'VACUUM (ANALYZE) client_session_live_frames, client_session_live_streams',
    ])
    await liveHandle.runNow() // 56 < 100
    await liveHandle.runNow() // 112 >= 100 -> fires & throws, caught by onError
    assert.equal(liveSql.length, 2)
    assert.equal(liveErrors.length, 1)
    assert.match(String(liveErrors[0]), /live-vacuum-timeout/)
    liveHandle.stop()
  })

  test('tiered read fallback: reads pre-R2 local cold_cas rows alongside new R2 cold_cas rows and hydrates timeline across restart/rollback', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ocv5-b3-tiered-cas-'))
    const mock = createMockR2Server()
    try {
      // 1. Pre-R2 era: write an older cold_cas envelope ONLY to LocalCasArtifactBlobStore directory
      const localOnlyStore = resolveConfiguredTapeColdBlobStore({
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      })
      assert.ok(localOnlyStore !== null && !(localOnlyStore instanceof R2CasBlobStore))

      const legacyMsg = {
        id: 'msg-legacy-local',
        role: 'assistant',
        text: 'historical local cold CAS message before R2 cutover',
      }
      const legacyBytes = Buffer.from(JSON.stringify(legacyMsg), 'utf8')
      const legacyContentSha = sha256Hex(legacyBytes)
      const legacyEnvelope = encodeColdCasEnvelope({
        payload: legacyBytes,
        payloadSha256: legacyContentSha,
        visiblePayload: legacyBytes,
        visibleContentSha256: legacyContentSha,
      })
      const legacyStored = await localOnlyStore.storePhysicalObject(legacyEnvelope)
      assert.equal(mock.objects.size, 0, 'legacy object must exist only on local disk')

      // 2. Enable R2 while keeping COMMERCIAL_TAPE_COLD_CAS_DIR present
      const r2Env = {
        COMMERCIAL_TAPE_COLD_R2_ENDPOINT: 'https://acc123.r2.cloudflarestorage.com',
        COMMERCIAL_TAPE_COLD_R2_BUCKET: 'oc-tape-cas',
        COMMERCIAL_TAPE_COLD_R2_ACCESS_KEY_ID: TEST_ACCESS_KEY_ID,
        COMMERCIAL_TAPE_COLD_R2_SECRET_ACCESS_KEY: TEST_SECRET_ACCESS_KEY,
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      }
      const tieredStore = resolveConfiguredTapeColdBlobStore(r2Env, { fetchFn: mock.fetchFn })
      assert.ok(tieredStore instanceof R2CasBlobStore)
      registerDefaultTapeColdBlobStore(tieredStore)

      // New writes go strictly to R2 (never written into local tmpDir)
      const newMsg = {
        id: 'msg-new-r2',
        role: 'assistant',
        text: 'newly archived R2 cold CAS message after R2 cutover',
      }
      const newBytes = Buffer.from(JSON.stringify(newMsg), 'utf8')
      const newContentSha = sha256Hex(newBytes)
      const newEnvelope = encodeColdCasEnvelope({
        payload: newBytes,
        payloadSha256: newContentSha,
        visiblePayload: newBytes,
        visibleContentSha256: newContentSha,
      })
      const newStored = await tieredStore.storePhysicalObject(newEnvelope)
      assert.equal(mock.objects.size, 1)
      const localPathForNew = path.join(
        tmpDir,
        'objects',
        newStored.sha256.slice(0, 2),
        newStored.sha256,
      )
      assert.equal(
        existsSync(localPathForNew),
        false,
        'new archive writes must go exclusively to R2',
      )

      // Both get() and has() transparently serve R2-only new object AND 404->local legacy object
      assert.equal(await tieredStore.has(newStored.sha256), true)
      assert.equal(await tieredStore.has(legacyStored.sha256), true)
      assert.equal(await tieredStore.has('f'.repeat(64)), false)
      assert.ok((await tieredStore.get(newStored.sha256))?.equals(newEnvelope))
      assert.ok((await tieredStore.get(legacyStored.sha256))?.equals(legacyEnvelope))
      assert.equal(await tieredStore.get('f'.repeat(64)), null)

      // 3. Simulate process restart (re-resolve store from env and re-register default reader)
      //    and run real unified timeline hydration over BOTH local-only old row & R2-only new row
      const restartedStore = resolveConfiguredTapeColdBlobStore(r2Env, { fetchFn: mock.fetchFn })
      assert.ok(restartedStore instanceof R2CasBlobStore)
      registerDefaultTapeColdBlobStore(restartedStore)

      const decodedLegacy = await decodeTapeRecordFieldsAsync({
        payload: Buffer.alloc(0),
        payload_encoding: 'cold_cas',
        visible_payload: Buffer.alloc(0),
        visible_payload_encoding: 'cold_cas',
        cold_blob_ref: legacyStored.storageUri,
      })
      assert.ok(decodedLegacy.payload.equals(legacyBytes))
      assert.ok(decodedLegacy.visiblePayload?.equals(legacyBytes))

      const makeUnit = (
        tapeId: string,
        orderSeq: number,
        msgId: string,
        contentSha: string,
        byteLen: number,
      ): SelectedTapeUnit => ({
        kind: 'tape',
        anchor: { id: msgId, role: 'assistant', text: '' },
        orderSeq,
        header: {
          tapeId,
          tapeSha256: contentSha,
          billingAnchorId: msgId,
          status: 'finalized',
          turnKey: `tk-${tapeId}`,
          clientMessageId: `cm-${tapeId}`,
          continuationOfTurnKey: null,
          materializationStatus: 'completed',
          finalizedAt: '1700000000000',
          visibleHead: null,
        },
        head: {
          tape_id: tapeId,
          ordinal: 0,
          msg_id: msgId,
          role: 'assistant',
          content_sha256: contentSha,
          payload_bytes: String(byteLen),
          visible_content_sha256: null,
          ts: '1700000000000',
        },
      })

      const units: SelectedTapeUnit[] = [
        makeUnit('tape-legacy-local', 1, legacyMsg.id, legacyContentSha, legacyBytes.byteLength),
        makeUnit('tape-new-r2', 2, newMsg.id, newContentSha, newBytes.byteLength),
      ]

      const fakeClient = {
        query: async (sql: string) => {
          if (sql.includes('client_session_live_unit_checkpoints')) {
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes('JOIN client_session_turn_tapes t')) {
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes('JOIN client_session_turn_tape_records r')) {
            return {
              rows: [
                {
                  tape_id: 'tape-legacy-local',
                  msg_id: legacyMsg.id,
                  ordinal: 0,
                  role: 'assistant',
                  content_sha256: legacyContentSha,
                  payload: Buffer.alloc(0),
                  payload_encoding: 'cold_cas',
                  visible_payload: Buffer.alloc(0),
                  visible_payload_encoding: 'cold_cas',
                  visible_content_sha256: legacyContentSha,
                  cold_blob_ref: legacyStored.storageUri,
                },
                {
                  tape_id: 'tape-new-r2',
                  msg_id: newMsg.id,
                  ordinal: 0,
                  role: 'assistant',
                  content_sha256: newContentSha,
                  payload: Buffer.alloc(0),
                  payload_encoding: 'cold_cas',
                  visible_payload: Buffer.alloc(0),
                  visible_payload_encoding: 'cold_cas',
                  visible_content_sha256: newContentSha,
                  cold_blob_ref: newStored.storageUri,
                },
              ],
              rowCount: 2,
            }
          }
          throw new Error(`unexpected timeline SQL: ${sql}`)
        },
      } as unknown as PoolClient

      const hydrated = await hydrateUnifiedTimelineTapeUnits(fakeClient, 'sess-b3', 'c:42', units)
      const legacyHydrated = hydrated.get('tape-legacy-local\u00000')
      const newHydrated = hydrated.get('tape-new-r2\u00000')
      assert.equal(legacyHydrated?.length, 1)
      assert.equal(legacyHydrated?.[0]?.text, legacyMsg.text)
      assert.equal(newHydrated?.length, 1)
      assert.equal(newHydrated?.[0]?.text, newMsg.text)

      // 4. Verify reader rollback (dropping R2 env vars still reads legacy local cold_cas rows)
      const rolledBackLocalStore = resolveConfiguredTapeColdBlobStore({
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      })
      registerDefaultTapeColdBlobStore(rolledBackLocalStore)
      const rolledBackLegacy = await decodeTapePayloadAsync(Buffer.alloc(0), 'cold_cas', {
        coldBlobRef: legacyStored.storageUri,
      })
      assert.ok(rolledBackLegacy.equals(legacyBytes))

      // 5. R2 5xx / network errors MUST NOT fall back to local (only 404 falls back)
      const r2503Store = new R2CasBlobStore({
        endpoint: 'https://acc123.r2.cloudflarestorage.com',
        bucket: 'oc-tape-cas',
        accessKeyId: TEST_ACCESS_KEY_ID,
        secretAccessKey: TEST_SECRET_ACCESS_KEY,
        localFallbackDir: tmpDir,
        fetchFn: async () => new Response('ServiceUnavailable', { status: 503 }),
      })
      await assert.rejects(() => r2503Store.get(legacyStored.sha256), /HTTP 503/)
      await assert.rejects(() => r2503Store.has(legacyStored.sha256), /HTTP 503/)

      const r2NetErrStore = new R2CasBlobStore({
        endpoint: 'https://acc123.r2.cloudflarestorage.com',
        bucket: 'oc-tape-cas',
        accessKeyId: TEST_ACCESS_KEY_ID,
        secretAccessKey: TEST_SECRET_ACCESS_KEY,
        localFallbackDir: tmpDir,
        fetchFn: async () => {
          throw new TypeError('fetch failed: ECONNRESET')
        },
      })
      await assert.rejects(() => r2NetErrStore.get(legacyStored.sha256), /ECONNRESET/)
      await assert.rejects(() => r2NetErrStore.has(legacyStored.sha256), /ECONNRESET/)

      // 6. Corrupted local fallback object MUST fail-closed on SHA-256 digest mismatch
      registerDefaultTapeColdBlobStore(restartedStore)
      const legacyLocalPath = path.join(
        tmpDir,
        'objects',
        legacyStored.sha256.slice(0, 2),
        legacyStored.sha256,
      )
      chmodSync(legacyLocalPath, 0o644)
      writeFileSync(legacyLocalPath, Buffer.from('tampered-local-bytes', 'utf8'))
      await assert.rejects(
        () => restartedStore.get(legacyStored.sha256),
        /SHA-256 integrity mismatch/,
      )
      await assert.rejects(
        () => restartedStore.has(legacyStored.sha256),
        /SHA-256 integrity mismatch/,
      )
    } finally {
      registerDefaultTapeColdBlobStore(null)
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('B3 write-target isolation: R2 GET 404 after PUT 200 never clears PG payload even when local CAS holds same-digest envelope', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ocv5-b3-same-digest-'))
    try {
      const localCas = resolveConfiguredTapeColdBlobStore({
        COMMERCIAL_TAPE_COLD_CAS_DIR: tmpDir,
      })!
      const rawPayload = Buffer.from(
        JSON.stringify({
          id: 'm-dup',
          role: 'assistant',
          text: 'same digest local + r2 '.repeat(80),
        }),
        'utf8',
      )
      const contentSha = sha256Hex(rawPayload)
      const encoded = encodeTapePayload(rawPayload, { compress: true })
      const envelope = encodeColdCasEnvelope({
        payload: rawPayload,
        payloadSha256: contentSha,
        visiblePayload: null,
        visibleContentSha256: null,
      })
      const localStored = await localCas.storePhysicalObject(envelope)

      // R2 responds HEAD 404, PUT 200, GET 404 (remote object failed to persist / vanished)
      const r2WithFallback = new R2CasBlobStore({
        endpoint: 'https://acc123.r2.cloudflarestorage.com',
        bucket: 'oc-tape-cas',
        accessKeyId: TEST_ACCESS_KEY_ID,
        secretAccessKey: TEST_SECRET_ACCESS_KEY,
        localFallbackDir: tmpDir,
        fetchFn: async (_url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'HEAD') return new Response(null, { status: 404 })
          if (method === 'PUT') return new Response(null, { status: 200 })
          if (method === 'GET') return new Response('NotFound', { status: 404 })
          return new Response('MethodNotAllowed', { status: 405 })
        },
      })

      // Historical reader path still falls back to local CAS cleanly
      const hydrated = await r2WithFallback.readPhysicalObject(localStored.sha256)
      assert.ok(hydrated?.equals(envelope))

      // Archiver path MUST verify target R2 directly and refuse to clear PG hot payload
      const sqlStatements: string[] = []
      const fakePool = {
        async query(sql: string) {
          const trimmed = sql.trim()
          sqlStatements.push(trimmed)
          if (trimmed.includes('FROM client_session_turn_tapes t')) {
            return { rows: [{ session_id: 's-b3', user_id: 'c:9', tape_id: 't-b3' }], rowCount: 1 }
          }
          if (trimmed.includes('SELECT ordinal, content_sha256, payload')) {
            return {
              rows: [
                {
                  ordinal: 0,
                  content_sha256: contentSha,
                  payload: encoded.bytes,
                  payload_encoding: encoded.encoding,
                  visible_payload: null,
                  visible_payload_encoding: null,
                  visible_content_sha256: null,
                },
              ],
              rowCount: 1,
            }
          }
          return { rows: [], rowCount: 0 }
        },
        async connect() {
          return {
            query: fakePool.query,
            release() {},
          }
        },
      }

      const res = await archiveColdTurnTapes(fakePool as never, {
        store: r2WithFallback,
      })
      assert.equal(res.archivedRecords, 0)
      assert.equal(res.skippedRecords, 1)
      assert.equal(
        sqlStatements.some((s) => s.includes('UPDATE client_session_turn_tape_records')),
        false,
        'must never issue payload-clearing UPDATE when R2 GET returns 404',
      )
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
