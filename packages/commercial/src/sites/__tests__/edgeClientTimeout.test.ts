import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  computeEdgeBundlePushTimeoutMs,
  createHttpSitesEdgeClient,
  EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS,
  EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS,
  EDGE_TRANSFER_REQUEST_TIMEOUT_MS,
} from '../edgeClient.js'
import { PUBLISH_OP_LEASE_TTL_MS } from '../repo.js'
import {
  SITE_EDGE_PREFIX,
  SITE_EDGE_SIGNATURE_WINDOW_SEC,
  SitesError,
  type EdgeMetaEnvelope,
} from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OC_SITE_PY = resolve(
  HERE,
  '../../../agent-sandbox/platform-runtime/bin/oc-site.py',
)
const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'

const SAMPLE_META: EdgeMetaEnvelope = {
  siteId: 'site_timeout_test',
  title: 'Timeout Test',
  visibility: 'public',
  passwordSalt: null,
  passwordHash: null,
  spaMode: true,
}

async function startDelayedEdgeStub(delayMs: number): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void delay(delayMs).then(() => {
        if (res.destroyed || res.writableEnded) return
        const path = (req.url ?? '').split('?')[0] ?? ''
        if (req.method === 'PUT' && path === `${SITE_EDGE_PREFIX}/sites/slow-site`) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, needsEnvSync: false, envDigest: 'abc' }))
          return
        }
        if (req.method === 'GET' && path === `${SITE_EDGE_PREFIX}/sites/slow-site/bundle`) {
          res.writeHead(200, { 'Content-Type': 'application/x-oc-site-bundle' })
          res.end(Buffer.from('bundle-ok'))
          return
        }
        if (req.method === 'GET' && path === `${SITE_EDGE_PREFIX}/sites/slow-site/db/backup`) {
          res.writeHead(200, { 'Content-Type': 'application/x-sqlite3' })
          res.end(Buffer.from('sqlite-ok'))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ exists: true, revision: 1, tombstoneRevision: 0 }))
      })
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const addr = srv.address()
  assert(addr && typeof addr !== 'string')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      srv.closeAllConnections?.()
      await new Promise<void>((r) => srv.close(() => r()))
    },
  }
}

describe('sites edgeClient bundle transfer timeouts', () => {
  test('computeEdgeBundlePushTimeoutMs scales by size within safe bounds', () => {
    assert.equal(computeEdgeBundlePushTimeoutMs(0), EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS)
    assert.equal(computeEdgeBundlePushTimeoutMs(-100), EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS)
    assert.equal(computeEdgeBundlePushTimeoutMs(Number.NaN), EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS)
    assert.equal(computeEdgeBundlePushTimeoutMs(1024 * 1024), EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS)
    assert.equal(computeEdgeBundlePushTimeoutMs(2 * 1024 * 1024), 150_000)
    assert.equal(
      computeEdgeBundlePushTimeoutMs(Math.round(2.74 * 1024 * 1024)),
      60_000 + Math.ceil((Math.round(2.74 * 1024 * 1024) / (1024 * 1024)) * 45_000),
    )
    assert.equal(computeEdgeBundlePushTimeoutMs(5 * 1024 * 1024), EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS)
    assert.equal(computeEdgeBundlePushTimeoutMs(25 * 1024 * 1024), EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS)
  })

  test('publish timeout chain stays aligned across edgeClient, PG lease, HMAC skew window, and oc-site CLI', () => {
    assert.ok(
      EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS <= SITE_EDGE_SIGNATURE_WINDOW_SEC * 1000 - 60_000,
      'push timeout cap must leave >=60s clock-skew headroom inside edge HMAC signature window',
    )
    assert.ok(
      PUBLISH_OP_LEASE_TTL_MS > EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS,
      'PG publish lease TTL must outlast max pushBundle transfer timeout',
    )
    const pySrc = readFileSync(OC_SITE_PY, 'utf8')
    const pubMatch = /^PUBLISH_TIMEOUT_SEC\s*=\s*(\d+)/m.exec(pySrc)
    const xferMatch = /^TRANSFER_TIMEOUT_SEC\s*=\s*(\d+)/m.exec(pySrc)
    assert(pubMatch, 'oc-site.py must define PUBLISH_TIMEOUT_SEC')
    assert(xferMatch, 'oc-site.py must define TRANSFER_TIMEOUT_SEC')
    assert.ok(
      Number(pubMatch[1]) * 1000 >= PUBLISH_OP_LEASE_TTL_MS,
      'oc-site publish HTTP timeout must be >= PUBLISH_OP_LEASE_TTL_MS',
    )
    assert.ok(
      Number(xferMatch[1]) * 1000 >= EDGE_TRANSFER_REQUEST_TIMEOUT_MS,
      'oc-site raw transfer timeout must be >= EDGE_TRANSFER_REQUEST_TIMEOUT_MS',
    )
  })

  test('transfer operations use transferTimeoutMs while control RPCs stay on short timeoutMs', async () => {
    const stub = await startDelayedEdgeStub(180)
    try {
      const client = createHttpSitesEdgeClient({
        baseUrl: stub.baseUrl,
        secret: TEST_SECRET,
        timeoutMs: 70,
        transferTimeoutMs: 600,
      })

      await assert.rejects(
        () => client.getSiteStatus({ slug: 'slow-site' }),
        (err: unknown) =>
          err instanceof SitesError &&
          err.code === 'EDGE_UNAVAILABLE' &&
          err.message.includes('edge request timed out'),
      )

      const pushed = await client.pushBundle({
        slug: 'slow-site',
        revision: 2,
        gzippedBundle: Buffer.from('gzip-bytes'),
        meta: SAMPLE_META,
      })
      assert.equal(pushed.envDigest, 'abc')

      const pulled = await client.pullBundle!({ slug: 'slow-site' })
      assert.equal(pulled.toString('utf8'), 'bundle-ok')

      const backup = await client.downloadDbBackup!({ slug: 'slow-site' })
      assert.equal(backup.toString('utf8'), 'sqlite-ok')

      // Explicit timeoutMs without transferTimeoutMs remains backward-compatible for fast-fail tests
      const strictClient = createHttpSitesEdgeClient({
        baseUrl: stub.baseUrl,
        secret: TEST_SECRET,
        timeoutMs: 70,
      })
      await assert.rejects(
        () =>
          strictClient.pushBundle({
            slug: 'slow-site',
            revision: 3,
            gzippedBundle: Buffer.from('gzip-bytes'),
            meta: SAMPLE_META,
          }),
        (err: unknown) =>
          err instanceof SitesError &&
          err.code === 'EDGE_UNAVAILABLE' &&
          err.message.includes('edge request timed out'),
      )
    } finally {
      await stub.close()
    }
  })
})
