import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { signAccess } from '../../auth/jwt.js'
import { RUNTIME_KNOB_L1_SPECS } from '../../configRegistry/specs/runtimeKnobs.js'
import type { RequestContext } from '../../http/handlers.js'
import { dispatchSitesBrowserRoute } from '../browserHttp.js'
import { MAX_BUNDLE_RESPONSE_BYTES, createHttpSitesEdgeClient } from '../edgeClient.js'
import {
  MAX_RETAINED_SITE_DEPLOYMENTS,
  recordDeploymentAndPruneReleases,
  resolveMaxRetainedSiteDeployments,
} from '../edgeDeployments.js'
import {
  DEFAULT_SITE_MAX_TOTAL_BYTES,
  SITE_EDGE_PREFIX,
  SITE_MAX_FILES,
  SITE_MAX_SINGLE_FILE_BYTES,
  SitesError,
  decodeSiteBundle,
  encodeSiteBundle,
} from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../../..')
const OC_SITE_PY = resolve(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-site.py')
const OC_SITE_EXT_PY = resolve(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/entrypoint/oc_site_ext.py')
const OC_SITE_AUDIT_PY = resolve(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/entrypoint/oc_site_audit.py')
const ENV_OVERRIDES_PATH = resolve(REPO_ROOT, 'deploy/v5/commercial-v5.env.overrides')

const JWT_SECRET = 'ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211'
const EDGE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

describe('OCV5-1261: 100 MiB site bundle limits & 5-release retention', () => {
  test('exports updated 100 MiB / 25 MiB / 1000-file / 5-retention constants and config defaults', () => {
    assert.equal(SITE_MAX_FILES, 1000)
    assert.equal(SITE_MAX_SINGLE_FILE_BYTES, 25 * 1024 * 1024)
    assert.equal(DEFAULT_SITE_MAX_TOTAL_BYTES, 100 * 1024 * 1024)
    assert.ok(MAX_BUNDLE_RESPONSE_BYTES >= 128 * 1024 * 1024)
    assert.equal(MAX_RETAINED_SITE_DEPLOYMENTS, 5)

    const knob = RUNTIME_KNOB_L1_SPECS.find((s) => s.id === 'sites_max_site_bytes')
    assert.ok(knob, 'sites_max_site_bytes runtime knob must exist')
    assert.equal(knob.defaultValue, 100 * 1024 * 1024)

    const envOverrides = readFileSync(ENV_OVERRIDES_PATH, 'utf8')
    assert.match(envOverrides, /^OC_SITES_MAX_SITE_BYTES=104857600$/m)
  })

  test('enforces 25 MiB single-file, >25 MiB multi-file, and explicit maxTotalBytes compatibility', () => {
    const indexHtml = Buffer.from('<!doctype html><html><body>ok</body></html>', 'utf8')

    // Exactly 25 MiB single file succeeds
    const exact25m = Buffer.alloc(SITE_MAX_SINGLE_FILE_BYTES, 0x61)
    const encoded25m = encodeSiteBundle([
      { path: 'index.html', content: indexHtml },
      { path: 'assets/exact.bin', content: exact25m },
    ])
    assert.equal(encoded25m.fileCount, 2)
    assert.equal(encoded25m.sizeBytes, indexHtml.length + exact25m.length)
    const decoded25m = decodeSiteBundle(encoded25m.gzipped)
    assert.equal(decoded25m.fileCount, 2)
    assert.equal(decoded25m.sizeBytes, encoded25m.sizeBytes)

    // 25 MiB + 1 byte single file rejected with 413 & updated 25 MiB message
    const over25m = Buffer.alloc(SITE_MAX_SINGLE_FILE_BYTES + 1, 0x62)
    assert.throws(
      () =>
        encodeSiteBundle([
          { path: 'index.html', content: indexHtml },
          { path: 'assets/too-big.bin', content: over25m },
        ]),
      (err: unknown) =>
        err instanceof SitesError &&
        err.code === 'INVALID_BUNDLE' &&
        err.status === 413 &&
        err.message.includes('25 MiB'),
    )

    // Multi-file bundle >25 MiB (26 MiB total) succeeds under default 100 MiB cap
    const chunk13m = Buffer.alloc(13 * 1024 * 1024, 0x63)
    const encoded26m = encodeSiteBundle([
      { path: 'index.html', content: indexHtml },
      { path: 'assets/part1.bin', content: chunk13m },
      { path: 'assets/part2.bin', content: chunk13m },
    ])
    assert.equal(encoded26m.sizeBytes, indexHtml.length + 26 * 1024 * 1024)
    const decoded26m = decodeSiteBundle(encoded26m.gzipped)
    assert.equal(decoded26m.sizeBytes, encoded26m.sizeBytes)

    // Explicit small maxTotalBytes override still enforced by encodeSiteBundle & decodeSiteBundle
    const smallBundle = encodeSiteBundle(
      [
        { path: 'index.html', content: indexHtml },
        { path: 'data.txt', content: Buffer.alloc(2048, 0x64) },
      ],
      4096,
    )
    assert.throws(
      () =>
        encodeSiteBundle(
          [
            { path: 'index.html', content: indexHtml },
            { path: 'data.txt', content: Buffer.alloc(2048, 0x64) },
          ],
          1024,
        ),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE' && err.status === 413,
    )
    assert.throws(
      () => decodeSiteBundle(smallBundle.gzipped, 1024),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE' && err.status === 413,
    )
  })

  test('enforces 1000-file boundary in encodeSiteBundle and decodeSiteBundle', () => {
    const files1000: Array<{ path: string; content: Buffer }> = [
      { path: 'index.html', content: Buffer.from('<h1>1000</h1>', 'utf8') },
    ]
    const tiny = Buffer.from('x', 'utf8')
    for (let i = 1; i < SITE_MAX_FILES; i++) {
      files1000.push({ path: `f/file-${i}.txt`, content: tiny })
    }
    const encoded = encodeSiteBundle(files1000)
    assert.equal(encoded.fileCount, 1000)
    const decoded = decodeSiteBundle(encoded.gzipped)
    assert.equal(decoded.fileCount, 1000)

    const files1001 = [...files1000, { path: 'f/file-overflow.txt', content: tiny }]
    assert.throws(
      () => encodeSiteBundle(files1001),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE' && err.message.includes('1000'),
    )
  })

  test('browserHttp fallback /api/sites uses DEFAULT_SITE_MAX_TOTAL_BYTES (100 MiB)', async () => {
    const token = (await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)).token
    const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      await dispatchSitesBrowserRoute(
        req,
        res,
        { requestId: 'req-1', ip: '127.0.0.1' } as unknown as RequestContext,
        { jwtSecret: JWT_SECRET, skipDbActiveCheck: true },
      )
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    try {
      const addr = srv.address()
      assert(addr && typeof addr !== 'string')
      const body = await new Promise<string>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: '/api/sites',
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolveReq(Buffer.concat(chunks).toString('utf8')))
          },
        )
        req.on('error', rejectReq)
        req.end()
      })
      const parsed = JSON.parse(body) as { enabled: boolean; maxSiteBytes: number }
      assert.equal(parsed.enabled, false)
      assert.equal(parsed.maxSiteBytes, 100 * 1024 * 1024)
    } finally {
      srv.closeAllConnections?.()
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })

  test('edgeClient pullBundle and pullDeploymentBundle support >32 MiB responses without truncation', async () => {
    const payload = Buffer.alloc(33 * 1024 * 1024, 0x7a)
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const urlPath = (req.url ?? '').split('?')[0] ?? ''
      if (
        req.method === 'GET' &&
        (urlPath === `${SITE_EDGE_PREFIX}/sites/big-site/bundle` ||
          urlPath === `${SITE_EDGE_PREFIX}/sites/big-site/deployments/bundle`)
      ) {
        res.writeHead(200, { 'Content-Type': 'application/x-oc-site-bundle' })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    try {
      const addr = srv.address()
      assert(addr && typeof addr !== 'string')
      const client = createHttpSitesEdgeClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        secret: EDGE_SECRET,
      })
      const pulled = await client.pullBundle!({ slug: 'big-site', siteId: 'site_big', expectedRevision: 1 })
      assert.equal(pulled.length, payload.length)

      const pulledDeployment = await client.pullDeploymentBundle!({
        slug: 'big-site',
        siteId: 'site_big',
        expectedRevision: 1,
        targetRevision: 1,
      })
      assert.equal(pulledDeployment.length, payload.length)
    } finally {
      srv.closeAllConnections?.()
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })

  test('edgeDeployments defaults to 5 retained versions and clamps OC_SITES_MAX_RETAINED_DEPLOYMENTS to 2..20', async () => {
    assert.equal(resolveMaxRetainedSiteDeployments(undefined), 5)
    assert.equal(resolveMaxRetainedSiteDeployments(''), 5)
    assert.equal(resolveMaxRetainedSiteDeployments('abc'), 5)
    assert.equal(resolveMaxRetainedSiteDeployments('1'), 2)
    assert.equal(resolveMaxRetainedSiteDeployments('2'), 2)
    assert.equal(resolveMaxRetainedSiteDeployments('8'), 8)
    assert.equal(resolveMaxRetainedSiteDeployments('99'), 20)

    const root = mkdtempSync(join(tmpdir(), 'oc-sites-retain-'))
    const prevEnv = process.env.OC_SITES_MAX_RETAINED_DEPLOYMENTS
    try {
      Reflect.deleteProperty(process.env, 'OC_SITES_MAX_RETAINED_DEPLOYMENTS')
      const siteDir = join(root, 'site-default')
      const releasesDir = join(siteDir, 'releases')
      mkdirSync(releasesDir, { recursive: true })

      for (let rev = 1; rev <= 7; rev++) {
        mkdirSync(join(releasesDir, `rev-${rev}`), { recursive: true })
        await recordDeploymentAndPruneReleases({
          siteDir,
          isSameLiveOwner: rev > 1,
          entry: {
            revision: rev,
            siteId: 'site_1',
            contentSha256: createHash('sha256').update(`rev-${rev}`).digest('hex'),
            fileCount: 1,
            sizeBytes: 128,
            hasServerApi: false,
            serverApiSha256: '',
            publishedAt: new Date().toISOString(),
          },
        })
      }

      for (let rev = 1; rev <= 2; rev++) {
        assert.equal(existsSync(join(releasesDir, `rev-${rev}`)), false, `rev-${rev} should be pruned`)
      }
      for (let rev = 3; rev <= 7; rev++) {
        assert.equal(existsSync(join(releasesDir, `rev-${rev}`)), true, `rev-${rev} should be retained`)
      }

      process.env.OC_SITES_MAX_RETAINED_DEPLOYMENTS = '3'
      const envSiteDir = join(root, 'site-env')
      const envReleasesDir = join(envSiteDir, 'releases')
      mkdirSync(envReleasesDir, { recursive: true })
      for (let rev = 1; rev <= 5; rev++) {
        mkdirSync(join(envReleasesDir, `rev-${rev}`), { recursive: true })
        await recordDeploymentAndPruneReleases({
          siteDir: envSiteDir,
          isSameLiveOwner: rev > 1,
          entry: {
            revision: rev,
            siteId: 'site_2',
            contentSha256: createHash('sha256').update(`env-rev-${rev}`).digest('hex'),
            fileCount: 1,
            sizeBytes: 128,
            hasServerApi: false,
            serverApiSha256: '',
            publishedAt: new Date().toISOString(),
          },
        })
      }
      assert.equal(existsSync(join(envReleasesDir, 'rev-1')), false)
      assert.equal(existsSync(join(envReleasesDir, 'rev-2')), false)
      assert.equal(existsSync(join(envReleasesDir, 'rev-3')), true)
      assert.equal(existsSync(join(envReleasesDir, 'rev-5')), true)
    } finally {
      if (prevEnv === undefined) {
        Reflect.deleteProperty(process.env, 'OC_SITES_MAX_RETAINED_DEPLOYMENTS')
      } else {
        process.env.OC_SITES_MAX_RETAINED_DEPLOYMENTS = prevEnv
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('oc-site.py, oc_site_ext.py, and oc_site_audit.py pass py_compile and enforce 100 MiB / 1000 / 25 MiB limits', () => {
    const compileRes = spawnSync(
      'python3',
      ['-m', 'py_compile', OC_SITE_PY, OC_SITE_EXT_PY, OC_SITE_AUDIT_PY],
      { encoding: 'utf8' },
    )
    assert.equal(compileRes.status, 0, `py_compile failed: ${compileRes.stderr}`)

    const pyCheck = `
import importlib.util
import io
import json
import os
import sys
import tempfile
from pathlib import Path

def load_mod(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

oc_site = load_mod("oc_site_cli", sys.argv[1])
oc_ext = load_mod("oc_site_ext", sys.argv[2])
oc_audit = load_mod("oc_site_audit", sys.argv[3])

assert oc_site.MAX_FILES == 1000
assert oc_site.MAX_SINGLE_FILE_BYTES == 25 * 1024 * 1024
assert oc_site.MAX_TOTAL_BYTES == 100 * 1024 * 1024
assert oc_ext.MAX_SINGLE_FILE_BYTES == 25 * 1024 * 1024
assert oc_audit.MAX_FILES == 1000
assert oc_audit.MAX_SINGLE_FILE_BYTES == 25 * 1024 * 1024
assert oc_audit.MAX_TOTAL_BYTES == 100 * 1024 * 1024

# Verify call_raw default limit is 110 * 1024 * 1024
seen_limits = []
class FakeResp:
    headers = {}
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def read(self, n=-1):
        seen_limits.append(n)
        return b"ok"
class FakeOpener:
    def open(self, req, timeout=None):
        return FakeResp()

oc_site.auth = lambda: ("http://127.0.0.1:9999", "tok")
oc_site.request.build_opener = lambda *a, **kw: FakeOpener()
data, _ = oc_site.call_raw("GET", "/pull?slug=demo")
assert data == b"ok"
assert seen_limits == [110 * 1024 * 1024 + 1], f"unexpected call_raw limit: {seen_limits}"

# Verify audit allows 501 files and 12 MiB file, and flags >25 MiB file
with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    (root / "index.html").write_text(
        '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>ok</body></html>',
        encoding="utf-8",
    )
    for i in range(500):
        (root / f"f_{i}.txt").write_text("x", encoding="utf-8")
    (root / "asset_12m.bin").write_bytes(b"a" * (12 * 1024 * 1024))
    rep_ok = oc_audit.audit_site_target(str(root), no_api=True)
    codes_ok = {f["code"] for f in rep_ok["findings"]}
    assert "FILE_COUNT_EXCEEDED" not in codes_ok, codes_ok
    assert "SINGLE_FILE_TOO_LARGE" not in codes_ok, codes_ok
    assert "TOTAL_SIZE_TOO_LARGE" not in codes_ok, codes_ok

    (root / "asset_over_25m.bin").write_bytes(b"b" * (25 * 1024 * 1024 + 1))
    rep_big = oc_audit.audit_site_target(str(root), no_api=True)
    big_findings = [f for f in rep_big["findings"] if f["code"] == "SINGLE_FILE_TOO_LARGE"]
    assert big_findings and "25 MiB" in big_findings[0]["message"], big_findings

print(json.dumps({"ok": True}))
`
    const runRes = spawnSync(
      'python3',
      ['-c', pyCheck, OC_SITE_PY, OC_SITE_EXT_PY, OC_SITE_AUDIT_PY],
      { encoding: 'utf8' },
    )
    assert.equal(runRes.status, 0, `python validation failed:\nstdout: ${runRes.stdout}\nstderr: ${runRes.stderr}`)
  })
})
