import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { beforeEach, describe, test } from 'node:test'
import { createCommercialHandler } from '../http/router.js'
import type { CommercialHttpDeps } from '../http/routes/shared.js'
import {
  SELFHEAL_CANCEL_WEBHOOK_PATH,
  SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH,
  SELFHEAL_RELEASE_WEBHOOK_PATH,
  SELFHEAL_WEBHOOK_PATH,
  type SelfhealReceiverConfig,
  type SelfhealWebhookDeps,
  _resetSelfhealWebhookStateForTest,
  dispatchSelfhealWebhook,
  getSelfhealReceiverConfig,
  isLoopbackAddress,
  selfhealSignedString,
} from '../selfheal/webhookReceiver.js'

const SECRET = 'selfheal-webhook-test-secret-0123456789abcdef'
const NOW = 1_700_000_000_000
const CFG: SelfhealReceiverConfig = {
  hmacSecret: SECRET,
  maxBodyBytes: 8 * 1024,
  tsToleranceMs: 120_000,
  nonceTtlMs: 600_000,
}

function signHeaders(input: {
  method?: string
  path: string
  repairId: string
  body: Record<string, unknown>
  ts?: string
  nonce?: string
  secret?: string
}) {
  const rawBody = Buffer.from(JSON.stringify(input.body), 'utf8')
  const bodySha256 = createHash('sha256').update(rawBody).digest('hex')
  const method = (input.method ?? 'POST').toUpperCase()
  const ts = input.ts ?? String(NOW)
  const nonce = input.nonce ?? `nonce-${Math.random().toString(16).slice(2)}`
  const signed = selfhealSignedString({
    method,
    path: input.path,
    ts,
    nonce,
    repairId: input.repairId,
    bodySha256,
  })
  const sig = createHmac('sha256', input.secret ?? SECRET)
    .update(signed)
    .digest('hex')
  return { rawBody, ts, nonce, sig }
}

function makeDeps(seen = new Set<string>()): { deps: SelfhealWebhookDeps; seen: Set<string> } {
  return {
    seen,
    deps: {
      getConfig: () => CFG,
      now: () => NOW,
      recordNonceIfFresh: async (nonce) => {
        if (seen.has(nonce)) return false
        seen.add(nonce)
        return true
      },
      purgeExpiredNonces: async () => {},
    },
  }
}

function makeMockHttp(opts: {
  method?: string
  url: string
  remoteAddress?: string
  headers?: Record<string, string>
  body?: Buffer
}): {
  req: IncomingMessage
  res: ServerResponse
  result: () => { statusCode: number; json: Record<string, unknown> }
} {
  const stream = Readable.from(opts.body ? [opts.body] : []) as unknown as IncomingMessage
  stream.method = opts.method ?? 'POST'
  stream.url = opts.url
  stream.headers = opts.headers ?? {}
  ;(stream as unknown as { socket: { remoteAddress?: string } }).socket = {
    remoteAddress: opts.remoteAddress ?? '127.0.0.1',
  }

  let rawOut = ''
  const headersMap = new Map<string, string>()
  const resObj = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, val: string) {
      headersMap.set(name.toLowerCase(), String(val))
    },
    getHeader(name: string) {
      return headersMap.get(name.toLowerCase())
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawOut += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
      resObj.headersSent = true
      resObj.writableEnded = true
    },
  }
  const res = resObj as unknown as ServerResponse

  return {
    req: stream,
    res,
    result: () => ({
      statusCode: res.statusCode,
      json: rawOut ? (JSON.parse(rawOut) as Record<string, unknown>) : {},
    }),
  }
}

beforeEach(() => {
  _resetSelfhealWebhookStateForTest()
})

describe('selfheal webhookReceiver', () => {
  test('isLoopbackAddress accepts IPv4/IPv6 loopback and rejects external IPs', () => {
    assert.equal(isLoopbackAddress('127.0.0.1'), true)
    assert.equal(isLoopbackAddress('127.0.0.42'), true)
    assert.equal(isLoopbackAddress('::1'), true)
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
    assert.equal(isLoopbackAddress('10.0.0.5'), false)
    assert.equal(isLoopbackAddress('172.31.0.2'), false)
    assert.equal(isLoopbackAddress(undefined), false)
  })

  test('getSelfhealReceiverConfig returns null when secret missing', () => {
    assert.equal(getSelfhealReceiverConfig({}), null)
    const cfg = getSelfhealReceiverConfig({
      OC_SELFHEAL_WEBHOOK_HMAC: SECRET,
      OC_SELFHEAL_MAX_BODY_BYTES: '4096',
    })
    assert.ok(cfg)
    assert.equal(cfg.hmacSecret, SECRET)
    assert.equal(cfg.maxBodyBytes, 4096)
  })

  test('rejects non-POST with 405 and unconfigured secret with 503', async () => {
    const { deps } = makeDeps()
    const r405 = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'GET',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: undefined,
        nonce: undefined,
        sig: undefined,
        rawBody: Buffer.alloc(0),
      },
      deps,
    )
    assert.equal(r405.status, 405)

    const r503 = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: undefined,
        nonce: undefined,
        sig: undefined,
        rawBody: Buffer.alloc(0),
      },
      { getConfig: () => null },
    )
    assert.equal(r503.status, 503)
  })

  test('rejects non-loopback caller with 403 even with valid HMAC', async () => {
    const { deps } = makeDeps()
    const body = { repairId: '10', incidentId: '2', attempt: 0 }
    const signed = signHeaders({ path: SELFHEAL_WEBHOOK_PATH, repairId: '10', body })
    const res = await dispatchSelfhealWebhook(
      {
        remoteAddress: '172.31.0.9',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: signed.ts,
        nonce: signed.nonce,
        sig: signed.sig,
        rawBody: signed.rawBody,
      },
      deps,
    )
    assert.equal(res.status, 403)
  })

  test('rejects bad HMAC, stale timestamp, cross-route replay (401) without consuming nonce', async () => {
    const { deps, seen } = makeDeps()
    const body = { repairId: '10', incidentId: '2', attempt: 0 }
    const signed = signHeaders({
      path: SELFHEAL_WEBHOOK_PATH,
      repairId: '10',
      body,
      nonce: 'n-bad-sig',
    })

    const badSig = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: signed.ts,
        nonce: signed.nonce,
        sig: '0'.repeat(64),
        rawBody: signed.rawBody,
      },
      deps,
    )
    assert.equal(badSig.status, 401)
    assert.equal(seen.has('n-bad-sig'), false)

    const staleTs = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: String(NOW - 300_000),
        nonce: 'n-stale',
        sig: signed.sig,
        rawBody: signed.rawBody,
      },
      deps,
    )
    assert.equal(staleTs.status, 401)

    // Cross-route replay: signature minted for dispatch must fail on cancel
    const crossRoute = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_CANCEL_WEBHOOK_PATH,
        ts: signed.ts,
        nonce: signed.nonce,
        sig: signed.sig,
        rawBody: signed.rawBody,
      },
      deps,
    )
    assert.equal(crossRoute.status, 401)
    assert.equal(seen.has('n-bad-sig'), false)
  })

  test('dispatch accepts valid signed request (202), dedupes identical replay with fresh nonce, rejects conflict (409) & nonce replay (401)', async () => {
    const { deps } = makeDeps()
    const body = { repairId: '42', incidentId: '7', attempt: 0 }
    const s1 = signHeaders({ path: SELFHEAL_WEBHOOK_PATH, repairId: '42', body, nonce: 'n1' })

    const r1 = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: s1.ts,
        nonce: s1.nonce,
        sig: s1.sig,
        rawBody: s1.rawBody,
      },
      deps,
    )
    assert.equal(r1.status, 202)
    assert.equal(r1.body.deduped, false)

    // Replaying exact same nonce must fail 401
    const replay = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: s1.ts,
        nonce: s1.nonce,
        sig: s1.sig,
        rawBody: s1.rawBody,
      },
      deps,
    )
    assert.equal(replay.status, 401)

    // Fresh nonce + identical payload -> 202 deduped=true
    const s2 = signHeaders({ path: SELFHEAL_WEBHOOK_PATH, repairId: '42', body, nonce: 'n2' })
    const r2 = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: s2.ts,
        nonce: s2.nonce,
        sig: s2.sig,
        rawBody: s2.rawBody,
      },
      deps,
    )
    assert.equal(r2.status, 202)
    assert.equal(r2.body.deduped, true)

    // Fresh nonce + different payload for same repairId -> 409 conflict
    const s3 = signHeaders({
      path: SELFHEAL_WEBHOOK_PATH,
      repairId: '42',
      body: { repairId: '42', incidentId: '7', attempt: 1 },
      nonce: 'n3',
    })
    const r3 = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_WEBHOOK_PATH,
        ts: s3.ts,
        nonce: s3.nonce,
        sig: s3.sig,
        rawBody: s3.rawBody,
      },
      deps,
    )
    assert.equal(r3.status, 409)
  })

  test('cancel, release, and fuse-clear enforce HMAC contract and return expected payloads', async () => {
    const { deps } = makeDeps()

    // Cancel
    const cancelBody = { repairId: '42', incidentId: '7', releaseRequestId: 'rr-1' }
    const sc = signHeaders({
      path: SELFHEAL_CANCEL_WEBHOOK_PATH,
      repairId: '42',
      body: cancelBody,
      nonce: 'nc1',
    })
    const rc = await dispatchSelfhealWebhook(
      {
        remoteAddress: '::ffff:127.0.0.1',
        method: 'POST',
        path: SELFHEAL_CANCEL_WEBHOOK_PATH,
        ts: sc.ts,
        nonce: sc.nonce,
        sig: sc.sig,
        rawBody: sc.rawBody,
      },
      deps,
    )
    assert.equal(rc.status, 200)
    assert.equal(rc.body.terminated, true)
    assert.equal(rc.body.releaseCancel, 'not_found')

    // Release default fail-closed 409 authority_mismatch when no local cutover authority
    const relBody = {
      repairId: '42',
      incidentId: '7',
      releaseRequestId: 'rr-2',
      approvedSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      deployPlanHash: 'c'.repeat(64),
      manifestHash: 'd'.repeat(64),
    }
    const sr = signHeaders({
      path: SELFHEAL_RELEASE_WEBHOOK_PATH,
      repairId: '42',
      body: relBody,
      nonce: 'nr1',
    })
    const rr = await dispatchSelfhealWebhook(
      {
        remoteAddress: '127.0.0.1',
        method: 'POST',
        path: SELFHEAL_RELEASE_WEBHOOK_PATH,
        ts: sr.ts,
        nonce: sr.nonce,
        sig: sr.sig,
        rawBody: sr.rawBody,
      },
      deps,
    )
    assert.equal(rr.status, 409)
    assert.equal(rr.body.error, 'authority_mismatch')

    // Fuse clear
    const fuseBody = {
      repairId: 'fuse',
      reason: 'manual verify',
      clearedBy: 'admin@test',
      expectedReleaseRequestId: 'rr-9',
    }
    const sf = signHeaders({
      path: SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH,
      repairId: 'fuse',
      body: fuseBody,
      nonce: 'nf1',
    })
    const rf = await dispatchSelfhealWebhook(
      {
        remoteAddress: '::1',
        method: 'POST',
        path: SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH,
        ts: sf.ts,
        nonce: sf.nonce,
        sig: sf.sig,
        rawBody: sf.rawBody,
      },
      deps,
    )
    assert.equal(rf.status, 200)
    assert.equal(rf.body.cleared, true)
    assert.equal(rf.body.releaseRequestId, 'rr-9')
  })

  test('commercialHandler mounts /api/webhooks/v5-selfheal* before BLOCKED_FOR_USER_RULES & rejects unauthenticated 401/403', async () => {
    const prevSecret = process.env.OC_SELFHEAL_WEBHOOK_HMAC
    process.env.OC_SELFHEAL_WEBHOOK_HMAC = SECRET
    try {
      const handler = createCommercialHandler({
        jwtSecret: 'jwt-test-secret',
      } as CommercialHttpDeps)

      // Unauthenticated loopback POST without HMAC headers -> 401 (handled by commercialHandler, not fall-through)
      const h401 = makeMockHttp({
        url: SELFHEAL_WEBHOOK_PATH,
        remoteAddress: '127.0.0.1',
        body: Buffer.from(JSON.stringify({ repairId: '99', incidentId: '1', attempt: 0 })),
      })
      const handled401 = await handler(h401.req, h401.res)
      assert.equal(handled401, true)
      assert.equal(h401.result().statusCode, 401)

      // Non-loopback POST -> 403
      const h403 = makeMockHttp({
        url: SELFHEAL_WEBHOOK_PATH,
        remoteAddress: '198.51.100.10',
        body: Buffer.from(JSON.stringify({ repairId: '99', incidentId: '1', attempt: 0 })),
      })
      const handled403 = await handler(h403.req, h403.res)
      assert.equal(handled403, true)
      assert.equal(h403.result().statusCode, 403)
    } finally {
      if (prevSecret === undefined) {
        Reflect.deleteProperty(process.env, 'OC_SELFHEAL_WEBHOOK_HMAC')
      } else {
        process.env.OC_SELFHEAL_WEBHOOK_HMAC = prevSecret
      }
    }
  })
})
