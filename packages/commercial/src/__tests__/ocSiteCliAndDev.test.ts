import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

interface DevServerHandle {
  listen: () => Promise<{ address: string; port: number; apiEntryPath: string | null; dbDriver: string }>
  close: () => Promise<void>
  getEvents: () => Array<{ name: string; slot?: string; target?: string; ts?: string }>
}

type CreateSiteDevServerFn = (opts: {
  target: string
  port?: number
  host?: string
  api?: string
  spa?: boolean
  allowIndexing?: boolean
  quiet?: boolean
}) => Promise<DevServerHandle>

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const OC_SITE_DEV_TS = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/entrypoint/ocSiteDev.ts')
const { createSiteDevServer } = (await import(pathToFileURL(OC_SITE_DEV_TS).href)) as {
  createSiteDevServer: CreateSiteDevServerFn
}
const OC_SITE_PY = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-site.py')
const TEST_SESSION_ENV = {
  OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:test-cli-session',
}

interface ParsedBundle {
  magic: string
  files: Map<string, Buffer>
}

function decodeSiteBundle(gzipped: Buffer): ParsedBundle {
  const raw = gunzipSync(gzipped)
  const nlIdx = raw.indexOf(0x0a)
  assert.ok(nlIdx > 0, 'bundle header newline expected')
  const magic = raw.subarray(0, nlIdx).toString('ascii')
  const manifestLen = raw.readUInt32BE(nlIdx + 1)
  const manifestStart = nlIdx + 5
  const manifest = JSON.parse(raw.subarray(manifestStart, manifestStart + manifestLen).toString('utf8')) as Array<{
    path: string
    size: number
    sha256: string
  }>
  let offset = manifestStart + manifestLen
  const files = new Map<string, Buffer>()
  for (const item of manifest) {
    const chunk = raw.subarray(offset, offset + item.size)
    assert.equal(chunk.length, item.size)
    assert.equal(createHash('sha256').update(chunk).digest('hex'), item.sha256)
    files.set(item.path, chunk)
    offset += item.size
  }
  return { magic, files }
}

function decodeBase64UrlJson(raw: string | string[] | undefined): Record<string, unknown> {
  const s = Array.isArray(raw) ? raw[0] : raw
  assert.ok(s, 'expected x-oc-site-meta header')
  const pad = '='.repeat((4 - (s.length % 4)) % 4)
  return JSON.parse(Buffer.from(s + pad, 'base64url').toString('utf8')) as Record<string, unknown>
}

async function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return Buffer.concat(chunks)
}

function runOcSiteCli(
  args: string[],
  extraEnv: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveCli, rejectCli) => {
    const child = spawn('python3', [OC_SITE_PY, ...args], {
      env: { ...process.env, ...TEST_SESSION_ENV, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { stdout += d })
    child.stderr.on('data', (d: string) => { stderr += d })
    child.on('error', rejectCli)
    child.on('close', (status) => resolveCli({ status, stdout, stderr }))
  })
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('ocSiteDev local fullstack simulator', () => {
  it('serves static + SPA, returns 404 API_NOT_CONFIGURED JSON without backend, and handles robots.txt + noindex', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-dev-static-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>SPA Root</body></html>')
    writeFileSync(join(dir, 'app.js'), 'console.log("ok")')
    writeFileSync(join(dir, '.env'), 'SECRET_KEY=top-secret')

    const srv1 = await createSiteDevServer({ target: dir, port: 0, quiet: true })
    cleanups.push(() => srv1.close())
    const info1 = await srv1.listen()
    const base1 = `http://${info1.address}:${info1.port}`

    const idxResp = await fetch(`${base1}/`)
    assert.equal(idxResp.status, 200)
    assert.match(await idxResp.text(), /SPA Root/)

    const spaResp = await fetch(`${base1}/dashboard/projects`)
    assert.equal(spaResp.status, 200)
    assert.match(await spaResp.text(), /SPA Root/)

    const jsResp = await fetch(`${base1}/app.js`)
    assert.equal(jsResp.status, 200)
    assert.match(jsResp.headers.get('content-type') ?? '', /javascript/)

    const missingAsset = await fetch(`${base1}/missing.png`)
    assert.equal(missingAsset.status, 404)

    const apiResp = await fetch(`${base1}/api/health`)
    assert.equal(apiResp.status, 404)
    const apiErr = (await apiResp.json()) as { error: { code: string } }
    assert.equal(apiErr.error.code, 'API_NOT_CONFIGURED')

    const envLeak = await fetch(`${base1}/.env`)
    assert.equal(envLeak.status, 404)

    const robotsAllow = await fetch(`${base1}/robots.txt`)
    assert.equal(robotsAllow.status, 200)
    assert.match(await robotsAllow.text(), /Allow: \//)

    const srv2 = await createSiteDevServer({ target: dir, port: 0, allowIndexing: false, quiet: true })
    cleanups.push(() => srv2.close())
    const info2 = await srv2.listen()
    const base2 = `http://${info2.address}:${info2.port}`
    const noidxResp = await fetch(`${base2}/`)
    assert.equal(noidxResp.headers.get('x-robots-tag'), 'noindex, nofollow')
    const robotsDisallow = await fetch(`${base2}/robots.txt`)
    assert.match(await robotsDisallow.text(), /Disallow: \//)
  })

  it('executes server/api.mjs with SQLite persistence, .env injection, mtime hot-reload, Set-Cookie filter, and SSE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-dev-api-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'index.html'), '<h1>App</h1>')
    writeFileSync(join(dir, '.env'), 'GREETING=HelloLocalEnv')
    mkdirSync(join(dir, 'server'), { recursive: true })
    const apiFile = join(dir, 'server/api.mjs')
    writeFileSync(
      apiFile,
      `
export default async function(ctx) {
  ctx.db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)');
  if (ctx.req.pathname === '/api/version') return ctx.json({ v: 1, greeting: ctx.env.GREETING });
  if (ctx.req.pathname === '/api/notes' && ctx.req.method === 'POST') {
    const data = ctx.req.json();
    const info = ctx.db.run('INSERT INTO notes (body) VALUES (?)', [data.body]);
    return ctx.json({ id: info.lastInsertRowid }, 201);
  }
  if (ctx.req.pathname === '/api/notes') {
    return ctx.json({ rows: ctx.db.all('SELECT id, body FROM notes ORDER BY id') });
  }
  if (ctx.req.pathname === '/api/cookie') {
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': ['oc_site_auth=evil; Path=/', 'biz_pref=dark; Domain=evil.com'],
      },
      body: JSON.stringify({ ok: true }),
    };
  }
  if (ctx.req.pathname === '/api/stream') {
    return ctx.sse((send) => {
      send('token', { chunk: 'hi' });
      send('[DONE]');
    });
  }
  return ctx.json({ error: 'not found' }, 404);
}
`,
    )

    const srv = await createSiteDevServer({ target: dir, port: 0, quiet: true })
    const info = await srv.listen()
    const base = `http://${info.address}:${info.port}`

    const ver1 = await (await fetch(`${base}/api/version`)).json()
    assert.deepEqual(ver1, { v: 1, greeting: 'HelloLocalEnv' })

    const postNote = await fetch(`${base}/api/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'persist-me' }),
    })
    assert.equal(postNote.status, 201)

    const cookieResp = await fetch(`${base}/api/cookie`)
    const setCookies = cookieResp.headers.getSetCookie?.() ?? [cookieResp.headers.get('set-cookie') ?? '']
    const cookieJoined = setCookies.join('\n')
    assert.ok(!cookieJoined.includes('oc_site_auth'), 'reserved cookie must be filtered')
    assert.ok(cookieJoined.includes('biz_pref=dark'), 'business cookie preserved')
    assert.ok(!cookieJoined.toLowerCase().includes('domain=evil.com'), 'Domain= must be stripped')

    const sseResp = await fetch(`${base}/api/stream`)
    assert.match(sseResp.headers.get('content-type') ?? '', /text\/event-stream/)
    const sseText = await sseResp.text()
    assert.match(sseText, /event: token/)
    assert.match(sseText, /"chunk":"hi"/)

    // Trigger mtime hot-reload
    const bumped = new Date(Date.now() + 5000)
    writeFileSync(
      apiFile,
      'export default async function(ctx) { return ctx.json({ v: 2, greeting: ctx.env.GREETING }); }\n',
    )
    utimesSync(apiFile, bumped, bumped)
    const ver2 = await (await fetch(`${base}/api/version`)).json()
    assert.deepEqual(ver2, { v: 2, greeting: 'HelloLocalEnv' })

    await srv.close()
    assert.ok(existsSync(join(dir, '.oc-site-dev', 'site.db')), 'SQLite file persisted in .oc-site-dev/site.db')

    // Reopen second dev server on same directory to confirm DB persistence across restarts
    writeFileSync(
      apiFile,
      `export default async function(ctx) { return ctx.json({ rows: ctx.db.all('SELECT body FROM notes') }); }\n`,
    )
    const srvReopen = await createSiteDevServer({ target: dir, port: 0, quiet: true })
    cleanups.push(() => srvReopen.close())
    const infoReopen = await srvReopen.listen()
    const persisted = (await (await fetch(`http://${infoReopen.address}:${infoReopen.port}/api/notes`)).json()) as {
      rows: Array<{ body: string }>
    }
    assert.deepEqual(persisted.rows, [{ body: 'persist-me' }])
  })

  it('auto-bundles server/api.ts via esbuild and serves /__oc_event, /__oc_realtime/:room, /__oc_site_auth, /__oc_site_ai', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-dev-ts-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'index.html'), '<h1>TS App</h1>')
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(join(dir, 'server/helper.ts'), `export function greet(name: string): string { return 'Hi ' + name }\n`)
    writeFileSync(
      join(dir, 'server/api.ts'),
      `import { greet } from './helper.ts'\nexport default async function(ctx: { req: { query: Record<string, string> }; json: (d: unknown) => unknown }) { return ctx.json({ msg: greet(ctx.req.query.name || 'dev') }) }\n`,
    )

    const srv = await createSiteDevServer({ target: dir, port: 0, quiet: true })
    cleanups.push(() => srv.close())
    const info = await srv.listen()
    const base = `http://${info.address}:${info.port}`

    const tsRes = (await (await fetch(`${base}/api/hello?name=World`)).json()) as { msg: string }
    assert.equal(tsRes.msg, 'Hi World')

    const evRes = await fetch(`${base}/__oc_event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'cta_click', slot: 'hero' }),
    })
    assert.equal(evRes.status, 200)
    assert.equal(srv.getEvents().length, 1)
    assert.equal(srv.getEvents()[0]?.name, 'cta_click')

    const authRedirect = await fetch(`${base}/__oc_site_auth/login?redirect=/app`, { redirect: 'manual' })
    assert.equal(authRedirect.status, 302)
    assert.equal(authRedirect.headers.get('location'), '/app?code=oc_dev_mock_code')

    const aiJson = (await (
      await fetch(`${base}/__oc_site_ai/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'ping dev ai' }] }),
      })
    ).json()) as { choices: Array<{ message: { content: string } }> }
    assert.match(aiJson.choices[0]!.message.content, /ping dev ai/)

    // Realtime SSE room subscription + POST broadcast
    const ac = new AbortController()
    cleanups.push(() => ac.abort())
    const rtSub = await fetch(`${base}/__oc_realtime/room-1`, { signal: ac.signal })
    assert.equal(rtSub.status, 200)
    const reader = rtSub.body!.getReader()
    const dec = new TextDecoder()
    const firstChunk = await reader.read()
    assert.match(dec.decode(firstChunk.value), /: connected/)

    const postBroadcast = (await (
      await fetch(`${base}/__oc_realtime/room-1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'cursor', data: { x: 42 }, sender: 'alice' }),
      })
    ).json()) as { ok: boolean; delivered: number }
    assert.deepEqual(postBroadcast, { ok: true, delivered: 1 })

    const secondChunk = await reader.read()
    const frameText = dec.decode(secondChunk.value)
    assert.match(frameText, /event: cursor/)
    assert.match(frameText, /"x":42/)
  })
})

describe('oc-site.py CLI extensions & esbuild bundling contract', () => {
  it('detects sourceDir, handles --bind-origin & --allow-indexing, bundles .ts handlers, and executes probe/logs/db-backup/cron', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-cli-mock-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))
    const projectRoot = join(workDir, 'my-webapp')
    const distDir = join(projectRoot, 'dist')
    mkdirSync(join(distDir, 'server'), { recursive: true })
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'my-webapp' }))
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>Hi</body></html>')
    writeFileSync(join(distDir, 'server', 'util.ts'), `export const tag = 'BUNDLED_TS_OK'\n`)
    writeFileSync(
      join(distDir, 'server', 'api.ts'),
      `import { tag } from './util.ts'\nexport default function(ctx: { json: (v: unknown) => unknown }) { return ctx.json({ tag }) }\n`,
    )

    const recordedRequests: Array<{
      method: string
      url: string
      headers: Record<string, string | string[] | undefined>
      body: Buffer
    }> = []
    let probeBehavior: 'ok' | 'fail' | 'not_found' = 'ok'
    let loopbackEdgeUrl = ''

    const mockGateway = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const body = await readReqBody(req)
        const urlStr = req.url ?? '/'
        recordedRequests.push({ method: req.method ?? 'GET', url: urlStr, headers: req.headers, body })
        if (urlStr === '/internal/v3/sites/publish' && req.method === 'POST') {
          const meta = decodeBase64UrlJson(req.headers['x-oc-site-meta'])
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              site: {
                id: 'site-1',
                slug: meta.slug || 'demo-site',
                url: loopbackEdgeUrl || 'https://demo-site.congjianai.com',
                edgeRevision: recordedRequests.filter((r) => r.url === '/internal/v3/sites/publish').length,
                contentSha256: 'a'.repeat(64),
                hasServerApi: true,
              },
            }),
          )
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/probe-api' && req.method === 'POST') {
          if (probeBehavior === 'not_found') {
            res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
            return
          }
          if (probeBehavior === 'fail') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, sandboxOk: false, apiStatus: 502, message: 'worker crashed' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, sandboxOk: true, apiStatus: 200 }))
          return
        }
        if (urlStr.startsWith('/internal/v3/sites/demo-site/logs')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ logs: [{ ts: '2026-01-01T00:00:00Z', level: 'error', line: 'boom' }] }))
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/db/backup') {
          const sqliteMagic = Buffer.from('SQLite format 3\0test-backup')
          res.writeHead(200, { 'content-type': 'application/x-sqlite3', 'content-length': String(sqliteMagic.length) }).end(sqliteMagic)
          return
        }
        if (urlStr === '/internal/v3/sites/cron' || urlStr.startsWith('/internal/v3/sites/demo-site/cron')) {
          /* handled below */
        }
        if (urlStr.startsWith('/internal/v3/sites/item') && req.method === 'PATCH') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ site: { slug: 'demo-site', ...JSON.parse(body.toString('utf8')) } }))
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/cron' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jobs: [{ id: 'j1', name: 'hourly' }] }))
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/cron' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ job: { id: 'j1', ...JSON.parse(body.toString('utf8')) } }))
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/cron/j1' && req.method === 'DELETE') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }))
          return
        }
        if (urlStr === '/internal/v3/sites/demo-site/cron/j1/run' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ executed: true, status: 200 }))
          return
        }
        res.writeHead(404).end('not found')
      })()
    })

    await new Promise<void>((r) => mockGateway.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => mockGateway.close(() => r())))
    const gwAddr = mockGateway.address() as { port: number }
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${gwAddr.port}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-cli-test',
    }

    // 1) Publish ./dist with server/api.ts -> esbuild bundles into __oc_server/api.mjs, sourceDir auto-detected
    const pub1 = await runOcSiteCli(['publish', distDir, '--slug', 'demo-site', '--no-indexing'], env)
    assert.equal(pub1.status, 0, pub1.stderr)
    const pub1Json = JSON.parse(pub1.stdout) as { ok: boolean; probe?: { ok: boolean } }
    assert.equal(pub1Json.ok, true)
    assert.equal(pub1Json.probe?.ok, true)
    assert.match(pub1.stderr, /sandbox probe OK/)

    const req1 = recordedRequests.find((r) => r.url === '/internal/v3/sites/publish')!
    assert.equal(req1.headers['x-oc-site-source-dir'], projectRoot)
    assert.equal(req1.headers['x-oc-site-bind-origin'], undefined)
    assert.equal(req1.headers['x-oc-site-allow-indexing'], '0')
    const meta1 = decodeBase64UrlJson(req1.headers['x-oc-site-meta'])
    assert.equal(meta1.sourceDir, projectRoot)
    assert.equal(meta1.bindOriginSession, undefined)
    assert.equal(meta1.allowIndexing, false)

    const bundle1 = decodeSiteBundle(req1.body)
    assert.equal(bundle1.magic, 'OCSB2')
    assert.ok(bundle1.files.has('__oc_server/api.mjs'), 'compiled ESM handler must live at __oc_server/api.mjs')
    assert.ok(!bundle1.files.has('server/api.ts'), 'raw .ts source must not be leaked into bundle')
    assert.match(bundle1.files.get('__oc_server/api.mjs')!.toString('utf8'), /BUNDLED_TS_OK/)

    // 2) Publish plain server/api.mjs preserves exact bytes & --bind-origin / --allow-indexing + probe 502 warning
    rmSync(join(distDir, 'server/api.ts'))
    rmSync(join(distDir, 'server/util.ts'))
    const plainApi = `import crypto from 'node:crypto'\nexport default (ctx) => ctx.json({ id: crypto.randomUUID() })\n`
    writeFileSync(join(distDir, 'server/api.mjs'), plainApi)
    probeBehavior = 'fail'
    const pub2 = await runOcSiteCli(['publish', distDir, '--slug', 'demo-site', '--bind-origin', '--allow-indexing', '--force'], env)
    assert.equal(pub2.status, 0, pub2.stderr)
    assert.match(pub2.stderr, /WARNING: sandbox\/API probe abnormal/)
    assert.match(pub2.stderr, /oc-site logs demo-site/)
    const pubReq2 = recordedRequests.filter((r) => r.url === '/internal/v3/sites/publish')[1]!
    assert.equal(pubReq2.headers['x-oc-site-bind-origin'], '1')
    assert.equal(pubReq2.headers['x-oc-site-allow-indexing'], '1')
    const bundle2 = decodeSiteBundle(pubReq2.body)
    assert.equal(bundle2.files.get('__oc_server/api.mjs')!.toString('utf8'), plainApi, 'plain .mjs bytes must stay exact')

    // 3) Fallback live loopback /api/health probe when /probe-api is 404
    const fakeEdge = createServer((req, res) => {
      if (req.url === '/api/health') { res.writeHead(502).end('Bad Gateway'); return }
      res.writeHead(404).end('not found')
    })
    await new Promise<void>((r) => fakeEdge.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => fakeEdge.close(() => r())))
    loopbackEdgeUrl = `http://127.0.0.1:${(fakeEdge.address() as { port: number }).port}`
    probeBehavior = 'not_found'
    const pub3 = await runOcSiteCli(['publish', distDir, '--slug', 'demo-site', '--force'], env)
    assert.equal(pub3.status, 0, pub3.stderr)
    assert.match(pub3.stderr, /WARNING: live API probe abnormal/)

    // 4) logs, db-backup, cron, and dev --help
    const logsRes = await runOcSiteCli(['logs', 'demo-site', '--limit', '50', '--level', 'error'], env)
    assert.equal(logsRes.status, 0, logsRes.stderr)
    assert.equal((JSON.parse(logsRes.stdout) as { logs: unknown[] }).logs.length, 1)
    assert.ok(recordedRequests.some((r) => r.url === '/internal/v3/sites/demo-site/logs?limit=50&level=error'))

    const bakPath = join(workDir, 'out/site.sqlite')
    const bakRes = await runOcSiteCli(['db-backup', 'demo-site', '--out', bakPath], env)
    assert.equal(bakRes.status, 0, bakRes.stderr)
    assert.equal(readFileSync(bakPath, 'utf8'), 'SQLite format 3\0test-backup')

    const cronList = await runOcSiteCli(['cron', 'list', 'demo-site'], env)
    assert.equal(cronList.status, 0, cronList.stderr)
    const cronUpsert = await runOcSiteCli(['cron', 'upsert', 'demo-site', '--name', 'tick', '--expr', '*/5 * * * *', '--path', '/api/__cron/tick'], env)
    assert.equal(cronUpsert.status, 0, cronUpsert.stderr)
    const cronRun = await runOcSiteCli(['cron', 'run', 'demo-site', 'j1'], env)
    assert.equal(cronRun.status, 0, cronRun.stderr)
    const cronDel = await runOcSiteCli(['cron', 'delete', 'demo-site', 'j1'], env)
    assert.equal(cronDel.status, 0, cronDel.stderr)

    const devHelp = await runOcSiteCli(['dev', '--help'], env)
    assert.equal(devHelp.status, 0, devHelp.stderr)
    assert.match(devHelp.stdout, /usage: oc-site dev/)
    const updRes = await runOcSiteCli(['update', 'demo-site', '--no-indexing', '--source-dir', '/tmp/custom-src'], env)
    assert.equal(updRes.status, 0, updRes.stderr)
  })

  it('R1 Blockers #2, #8, #16, #17, #18 & #6: excludes .oc-site-dev, guards cron in dev, streams >30MiB db-backup, auto-discovers parent API (with --no-api), unifies SSE, and enforces SSO state in SKILL.md', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-cli-r1-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    // 1) Project layout matching SKILL.md: proj/dist/index.html + proj/server/api.ts (parent API, none inside dist/)
    const projRoot = join(workDir, 'fullstack-app')
    const distDir = join(projRoot, 'dist')
    mkdirSync(distDir, { recursive: true })
    mkdirSync(join(projRoot, 'server'), { recursive: true })
    writeFileSync(join(projRoot, 'package.json'), JSON.stringify({ name: 'fullstack-app' }))
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>APP</body></html>')
    writeFileSync(join(projRoot, 'server', 'util.ts'), `export const LABEL = 'PARENT_API_BUNDLED'\n`)
    writeFileSync(
      join(projRoot, 'server', 'api.ts'),
      `
import { LABEL } from './util.ts'
export default async function(ctx: any) {
  ctx.db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)')
  if (ctx.req.pathname === '/api/ping') {
    ctx.db.run('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', ['hit', LABEL])
    return ctx.json({ label: LABEL, cronHeader: ctx.req.headers['x-oc-site-cron'] ?? null })
  }
  if (ctx.req.pathname === '/api/__cron/sync') {
    return ctx.json({ synced: true, cronHeader: ctx.req.headers['x-oc-site-cron'] ?? null, jobId: ctx.req.headers['x-oc-site-cron-job-id'] ?? null })
  }
  if (ctx.req.pathname === '/api/ai/stream') {
    return ctx.sse(async (send: any, close: any) => {
      send({ event: 'delta', data: { text: 'hi' }, id: '1' })
      send({ step: 2 }, 'tick', '2')
      send({ event: 'done', data: { ok: true } })
      close()
    })
  }
  return ctx.json({ error: 'not found' }, 404)
}
`,
    )

    // Run ocSiteDev on distDir: creates dist/.oc-site-dev/site.db + api-hot-*.mjs, discovers ../server/api.ts
    const devSrv = await createSiteDevServer({ target: distDir, port: 0, quiet: true })
    const devInfo = await devSrv.listen()
    const devBase = `http://${devInfo.address}:${devInfo.port}`
    assert.ok(devInfo.apiEntryPath?.endsWith('server/api.ts'), 'ocSiteDev must discover parent server/api.ts')

    // Blocker #8 in ocSiteDev: forged x-oc-site-cron stripped, /api/__cron blocked without x-oc-dev-cron: 1
    const pingRes = await fetch(`${devBase}/api/ping`, { headers: { 'x-oc-site-cron': '1' } })
    assert.equal(pingRes.status, 200)
    assert.deepEqual(await pingRes.json(), { label: 'PARENT_API_BUNDLED', cronHeader: null })

    const blockedCron = await fetch(`${devBase}/api/__cron/sync`, { method: 'POST', headers: { 'x-oc-site-cron': '1' } })
    assert.equal(blockedCron.status, 403)
    assert.equal(((await blockedCron.json()) as { error: { code: string } }).error.code, 'CRON_INTERNAL_ONLY')

    const allowedDevCron = await fetch(`${devBase}/api/__cron/sync`, {
      method: 'POST',
      headers: { 'x-oc-dev-cron': '1', 'x-oc-dev-cron-job-id': 'local-job' },
    })
    assert.equal(allowedDevCron.status, 200)
    assert.deepEqual(await allowedDevCron.json(), { synced: true, cronHeader: '1', jobId: 'local-job' })

    // Blocker #2 in ocSiteDev: /.oc-site-dev/site.db returns 404
    const devDbLeak = await fetch(`${devBase}/.oc-site-dev/site.db`)
    assert.equal(devDbLeak.status, 404)

    // Blocker #18 in ocSiteDev: named SSE object + 3-arg send(...) emit exact frames
    const devSseText = await (await fetch(`${devBase}/api/ai/stream`)).text()
    assert.equal(
      devSseText,
      'id: 1\nevent: delta\ndata: {"text":"hi"}\n\n' +
        'id: 2\nevent: tick\ndata: {"step":2}\n\n' +
        'event: done\ndata: {"ok":true}\n\n',
    )

    // OAuth dev helper echoes state parameter for CSRF check
    const authStateResp = await fetch(`${devBase}/__oc_site_auth/login?redirect=/app&state=csrf-state-1`, { redirect: 'manual' })
    assert.equal(authStateResp.status, 302)
    assert.equal(authStateResp.headers.get('location'), '/app?code=oc_dev_mock_code&state=csrf-state-1')

    await devSrv.close()
    assert.ok(existsSync(join(distDir, '.oc-site-dev', 'site.db')), 'dev DB exists inside dist/.oc-site-dev/')

    // Mock gateway for publish (Blocker #2 + #17) and >30MiB db-backup / pull cap (Blocker #16)
    const BIG_BACKUP_BYTES = 32 * 1024 * 1024
    const uploads: Buffer[] = []
    const mockGw = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const urlStr = req.url ?? '/'
        if (urlStr === '/internal/v3/sites/publish' && req.method === 'POST') {
          const body = await readReqBody(req)
          uploads.push(body)
          const meta = decodeBase64UrlJson(req.headers['x-oc-site-meta'])
          const parsed = decodeSiteBundle(body)
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              site: {
                id: 'site-r1',
                slug: meta.slug || 'r1-site',
                url: 'https://r1-site.congjianai.com',
                edgeRevision: uploads.length,
                contentSha256: 'b'.repeat(64),
                hasServerApi: parsed.files.has('__oc_server/api.mjs'),
              },
            }),
          )
          return
        }
        if (urlStr.endsWith('/probe-api') && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, sandboxOk: true, apiStatus: 200 }))
          return
        }
        if (urlStr === '/internal/v3/sites/big-db/db/backup' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/x-sqlite3', 'content-length': String(BIG_BACKUP_BYTES) })
          const header = Buffer.from('SQLite format 3\0')
          res.write(header)
          const chunk = Buffer.alloc(1024 * 1024, 0x41)
          let remaining = BIG_BACKUP_BYTES - header.length
          while (remaining > 0) {
            const take = Math.min(remaining, chunk.length)
            res.write(take === chunk.length ? chunk : chunk.subarray(0, take))
            remaining -= take
          }
          res.end()
          return
        }
        if (urlStr.startsWith('/internal/v3/sites/pull') && req.method === 'GET') {
          const overPullBytes = 30 * 1024 * 1024
          res.writeHead(200, { 'content-type': 'application/x-oc-site-bundle', 'content-length': String(overPullBytes) })
          const chunk = Buffer.alloc(1024 * 1024, 0x42)
          for (let i = 0; i < 30; i += 1) res.write(chunk)
          res.end()
          return
        }
        res.writeHead(404).end('not found')
      })()
    })
    await new Promise<void>((r) => mockGw.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => mockGw.close(() => r())))
    const gwPort = (mockGw.address() as { port: number }).port
    const cliEnv = {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${gwPort}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-r1-test',
    }

    // Blocker #2 & #17: publish distDir after dev -> manifest excludes .oc-site-dev AND auto-bundles ../server/api.ts
    const pubFull = await runOcSiteCli(['publish', distDir, '--slug', 'r1-site'], cliEnv)
    assert.equal(pubFull.status, 0, pubFull.stderr)
    assert.match(pubFull.stderr, /auto-discovered parent project API handler/)
    const bFull = decodeSiteBundle(uploads[0]!)
    assert.equal(bFull.magic, 'OCSB2')
    assert.ok(bFull.files.has('__oc_server/api.mjs'), 'parent ../server/api.ts must be bundled into __oc_server/api.mjs')
    assert.match(bFull.files.get('__oc_server/api.mjs')!.toString('utf8'), /PARENT_API_BUNDLED/)
    for (const relPath of bFull.files.keys()) {
      assert.equal(relPath.includes('.oc-site-dev'), false, `bundle leaked dev artifact: ${relPath}`)
    }

    // Blocker #17: --no-api opts into pure static bundle even when parent server/api.ts exists
    const pubStatic = await runOcSiteCli(['publish', distDir, '--slug', 'r1-site', '--no-api', '--force'], cliEnv)
    assert.equal(pubStatic.status, 0, pubStatic.stderr)
    const bStatic = decodeSiteBundle(uploads[1]!)
    assert.equal(bStatic.magic, 'OCSB1')
    assert.equal(bStatic.files.has('__oc_server/api.mjs'), false)

    // Blocker #17: also works for public/ + ../api/index.mjs
    const pubLayoutRoot = join(workDir, 'public-app')
    mkdirSync(join(pubLayoutRoot, 'public'), { recursive: true })
    mkdirSync(join(pubLayoutRoot, 'api'), { recursive: true })
    writeFileSync(join(pubLayoutRoot, 'public', 'index.html'), '<h1>PUB</h1>')
    writeFileSync(join(pubLayoutRoot, 'api', 'index.mjs'), 'export default (ctx) => ctx.json({ layout: "public" })\n')
    const pubPublic = await runOcSiteCli(['publish', join(pubLayoutRoot, 'public'), '--slug', 'pub-site'], cliEnv)
    assert.equal(pubPublic.status, 0, pubPublic.stderr)
    assert.equal(decodeSiteBundle(uploads[2]!).files.has('__oc_server/api.mjs'), true)

    // Blocker #16: db-backup streams 32 MiB response (>29 MiB pull cap) atomically to disk
    const bigOut = join(workDir, 'backups', 'big-32m.sqlite')
    const bigBak = await runOcSiteCli(['db-backup', 'big-db', '--out', bigOut], cliEnv)
    assert.equal(bigBak.status, 0, bigBak.stderr)
    const bigBakJson = JSON.parse(bigBak.stdout) as { ok: boolean; sizeBytes: number }
    assert.equal(bigBakJson.ok, true)
    assert.equal(bigBakJson.sizeBytes, BIG_BACKUP_BYTES)
    const bigBytes = readFileSync(bigOut)
    assert.equal(bigBytes.length, BIG_BACKUP_BYTES)
    assert.equal(bigBytes.subarray(0, 16).toString('ascii'), 'SQLite format 3\0')

    // Blocker #16: pull still enforces the original 29 MiB limit
    const overPull = await runOcSiteCli(['pull', 'big-db', join(workDir, 'pulled-over')], cliEnv)
    assert.equal(overPull.status, 1)
    assert.match(overPull.stderr, /INVALID_BUNDLE/)

    // Blocker #6 & #8: SKILL.md includes random state CSRF check, S256 PKCE, custom-domain ?slug= token URL, & cron isolation guidance
    const skillMd = readFileSync(
      join(REPO_ROOT, 'packages/commercial/agent-sandbox/ccb-baseline/skills/site-publishing/SKILL.md'),
      'utf8',
    )
    assert.match(skillMd, /crypto\.randomUUID\(\)/)
    assert.match(skillMd, /sessionStorage\.setItem\('oc_sso_state', state\)/)
    assert.match(skillMd, /sessionStorage\.removeItem\('oc_sso_state'\)/)
    assert.match(skillMd, /sessionStorage\.setItem\('oc_sso_verifier', verifier\)/)
    assert.match(skillMd, /code_challenge_method=S256/)
    assert.match(skillMd, /code_verifier/)
    assert.match(skillMd, /scope=profile%20ai/)
    assert.match(skillMd, /\/api\/sites\/oauth\/token\?slug=/)
    assert.match(skillMd, /CRON_INTERNAL_ONLY/)
    assert.match(skillMd, /x-oc-dev-cron: 1/)
    assert.match(skillMd, /--host 0\.0\.0\.0/)
  })

  it('R2-6, R2-9 & R2-10: detects truncated db-backup without overwriting old file, blocks x-oc-dev-cron on 0.0.0.0, and blocks symlinked parent API dirs', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-cli-r2-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    // 1) R2-9: ocSiteDev listening on 0.0.0.0 must refuse x-oc-dev-cron: 1 even from 127.0.0.1
    const cronAppDir = join(workDir, 'cron-shared-app')
    mkdirSync(join(cronAppDir, 'server'), { recursive: true })
    writeFileSync(join(cronAppDir, 'index.html'), '<h1>CRON_DEV</h1>')
    writeFileSync(
      join(cronAppDir, 'server', 'api.mjs'),
      `export default async function(ctx) {
  if (ctx.req.pathname === '/api/ping') {
    return ctx.json({ ok: true, cronHeader: ctx.req.headers['x-oc-site-cron'] ?? null });
  }
  if (ctx.req.pathname === '/api/__cron/sync') {
    return ctx.json({ synced: true, cronHeader: ctx.req.headers['x-oc-site-cron'] ?? null });
  }
  return ctx.json({ error: 'not found' }, 404);
}\n`,
    )
    const sharedSrv = await createSiteDevServer({ target: cronAppDir, host: '0.0.0.0', port: 0, quiet: true })
    cleanups.push(() => sharedSrv.close())
    const sharedInfo = await sharedSrv.listen()
    const sharedBase = `http://127.0.0.1:${sharedInfo.port}`

    const blockedSharedCron = await fetch(`${sharedBase}/api/__cron/sync`, {
      method: 'POST',
      headers: { 'x-oc-dev-cron': '1', 'x-oc-dev-cron-job-id': 'spoof-job' },
    })
    assert.equal(blockedSharedCron.status, 403)
    assert.equal(((await blockedSharedCron.json()) as { error: { code: string } }).error.code, 'CRON_INTERNAL_ONLY')

    const blockedSharedCronRoot = await fetch(`${sharedBase}/api/__cron`, {
      method: 'POST',
      headers: { 'x-oc-dev-cron': '1' },
    })
    assert.equal(blockedSharedCronRoot.status, 403)
    assert.equal(((await blockedSharedCronRoot.json()) as { error: { code: string } }).error.code, 'CRON_INTERNAL_ONLY')

    const sharedPing = await fetch(`${sharedBase}/api/ping`, {
      headers: { 'x-oc-dev-cron': '1', 'x-oc-site-cron': '1' },
    })
    assert.equal(sharedPing.status, 200)
    assert.deepEqual(await sharedPing.json(), { ok: true, cronHeader: null })

    // Local mock /__oc_site_auth/login keeps state and tolerates PKCE + scope params safely
    const devPkceLogin = await fetch(
      `${sharedBase}/__oc_site_auth/login?redirect=/chat&state=dev-st-9&code_challenge=abc123&code_challenge_method=S256&scope=profile%20ai`,
      { redirect: 'manual' },
    )
    assert.equal(devPkceLogin.status, 302)
    assert.equal(devPkceLogin.headers.get('location'), '/chat?code=oc_dev_mock_code&state=dev-st-9')

    // 2) R2-10: symlinked parent directory proj/server -> otherProj/server must NOT be discovered by dev or publish
    const otherProj = join(workDir, 'otherProj')
    mkdirSync(join(otherProj, 'server'), { recursive: true })
    writeFileSync(
      join(otherProj, 'server', 'api.mjs'),
      `export default async function(ctx) { return ctx.json({ secret: 'OTHER_PROJ_HANDLER_LEAK' }); }\n`,
    )
    const symProj = join(workDir, 'proj')
    const symDist = join(symProj, 'dist')
    mkdirSync(symDist, { recursive: true })
    writeFileSync(join(symProj, 'package.json'), JSON.stringify({ name: 'sym-proj' }))
    writeFileSync(join(symDist, 'index.html'), '<h1>STATIC_ONLY</h1>')
    symlinkSync(join(otherProj, 'server'), join(symProj, 'server'))

    const symDev = await createSiteDevServer({ target: symDist, port: 0, quiet: true })
    cleanups.push(() => symDev.close())
    const symDevInfo = await symDev.listen()
    assert.equal(symDevInfo.apiEntryPath, null, 'ocSiteDev must ignore symlinked parent server/ directory')
    const symApiResp = await fetch(`http://${symDevInfo.address}:${symDevInfo.port}/api/check`)
    assert.equal(symApiResp.status, 404)
    assert.equal(((await symApiResp.json()) as { error: { code: string } }).error.code, 'API_NOT_CONFIGURED')

    const uploadedBundles: Buffer[] = []
    const mockGw = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const urlStr = req.url ?? '/'
        if (urlStr === '/internal/v3/sites/publish' && req.method === 'POST') {
          const body = await readReqBody(req)
          uploadedBundles.push(body)
          const parsed = decodeSiteBundle(body)
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              site: {
                id: 'site-r2',
                slug: 'sym-proj',
                url: 'https://sym-proj.congjianai.com',
                edgeRevision: uploadedBundles.length,
                contentSha256: 'c'.repeat(64),
                hasServerApi: parsed.files.has('__oc_server/api.mjs'),
              },
            }),
          )
          return
        }
        if (urlStr === '/internal/v3/sites/trunc-db/db/backup' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/x-sqlite3', 'content-length': '4096' })
          res.write(Buffer.alloc(64, 0x53), () => {
            res.destroy()
          })
          return
        }
        res.writeHead(404).end('not found')
      })()
    })
    await new Promise<void>((r) => mockGw.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => mockGw.close(() => r())))
    const gwPort = (mockGw.address() as { port: number }).port
    const cliEnv = {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${gwPort}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-r2-test',
    }

    const symPub = await runOcSiteCli(['publish', symDist, '--slug', 'sym-proj'], cliEnv)
    assert.equal(symPub.status, 0, symPub.stderr)
    assert.match(symPub.stderr, /skipped symlink parent API handler/)
    const symBundle = decodeSiteBundle(uploadedBundles[0]!)
    assert.equal(symBundle.magic, 'OCSB1')
    assert.equal(symBundle.files.has('__oc_server/api.mjs'), false, 'must NOT bundle external handler via symlinked server/')
    for (const buf of symBundle.files.values()) {
      assert.equal(buf.toString('utf8').includes('OTHER_PROJ_HANDLER_LEAK'), false)
    }

    // 3) R2-6: db-backup premature EOF truncation must fail with TRUNCATED_DOWNLOAD, leave no .tmp, and preserve old backup
    const backupDir = join(workDir, 'backup-preserve')
    mkdirSync(backupDir, { recursive: true })
    const outPath = join(backupDir, 'site.sqlite')
    writeFileSync(outPath, 'OLD_VALID_BACKUP')

    const truncRes = await runOcSiteCli(['db-backup', 'trunc-db', '--out', outPath], cliEnv)
    assert.notEqual(truncRes.status, 0)
    assert.match(truncRes.stderr, /TRUNCATED_DOWNLOAD/)
    assert.equal(readFileSync(outPath, 'utf8'), 'OLD_VALID_BACKUP')
    const leftoverTmps = readdirSync(backupDir).filter((f) => f.startsWith('.oc-site-backup.') && f.endsWith('.tmp'))
    assert.deepEqual(leftoverTmps, [])

    // 4) R2-6 Python unit test: stream_response_to_sink with HTTPResponse declaring Content-Length: 4 receiving 2 bytes EOF
    const extDir = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/entrypoint')
    const pyCheck = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePy, rejectPy) => {
      const pyScript = `
import http.client, io, sys
sys.path.insert(0, ${JSON.stringify(extDir)})
import oc_site_ext

class DummyErr(Exception):
    def __init__(self, code, message, retryable=False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable

class FakeSock:
    def __init__(self, raw):
        self._raw = raw
    def makefile(self, *_a, **_kw):
        return io.BytesIO(self._raw)

# Case 1: Content-Length: 4, only 2 bytes before EOF -> TRUNCATED_DOWNLOAD
resp = http.client.HTTPResponse(FakeSock(b"HTTP/1.1 200 OK\\r\\nContent-Length: 4\\r\\n\\r\\nab"))
resp.begin()
try:
    oc_site_ext.stream_response_to_sink(resp, io.BytesIO(), 1024, DummyErr)
    raise AssertionError("expected TRUNCATED_DOWNLOAD")
except DummyErr as exc:
    assert exc.code == "TRUNCATED_DOWNLOAD", exc.code
    assert exc.retryable is True
    assert "2 of 4" in exc.message, exc.message

# Case 2: invalid Content-Length -> INVALID_RESPONSE
resp_bad = http.client.HTTPResponse(FakeSock(b"HTTP/1.1 200 OK\\r\\nContent-Length: nope\\r\\n\\r\\nab"))
resp_bad.begin()
try:
    oc_site_ext.stream_response_to_sink(resp_bad, io.BytesIO(), 1024, DummyErr)
    raise AssertionError("expected INVALID_RESPONSE")
except DummyErr as exc:
    assert exc.code == "INVALID_RESPONSE", exc.code

# Case 3: Content-Length > max_bytes -> INVALID_INPUT immediately
resp_big = http.client.HTTPResponse(FakeSock(b"HTTP/1.1 200 OK\\r\\nContent-Length: 2048\\r\\n\\r\\nab"))
resp_big.begin()
try:
    oc_site_ext.stream_response_to_sink(resp_big, io.BytesIO(), 1024, DummyErr)
    raise AssertionError("expected INVALID_INPUT")
except DummyErr as exc:
    assert exc.code == "INVALID_INPUT", exc.code

print("PY_STREAM_CHECK_OK")
`
      const child = spawn('python3', ['-c', pyScript], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d: string) => { stdout += d })
      child.stderr.on('data', (d: string) => { stderr += d })
      child.on('error', rejectPy)
      child.on('close', (status) => resolvePy({ status, stdout, stderr }))
    })
    assert.equal(pyCheck.status, 0, pyCheck.stderr)
    assert.match(pyCheck.stdout, /PY_STREAM_CHECK_OK/)
  })
})

describe('oc-site audit offline pre-check & publish high-risk stderr warnings', () => {
  it('passes clean directory and single HTML file in <200ms, ignores comments/.env/symlinks, and emits info-only MISSING_DESIGN_MD', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-audit-clean-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const projRoot = join(workDir, 'clean-project')
    const distDir = join(projRoot, 'dist')
    mkdirSync(join(distDir, 'assets'), { recursive: true })
    writeFileSync(join(projRoot, 'package.json'), JSON.stringify({ name: 'clean-project' }))
    writeFileSync(join(projRoot, 'DESIGN.md'), '# Design System\n\nMinimal editorial palette.\n')
    writeFileSync(
      join(distDir, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>清风茶社 — 手作茶饮</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <!-- dev preview comment: http://localhost:5173 -->
  <main><h1>清风茶社</h1><p>选用高山乌龙与手工冷萃工艺。</p></main>
  <script src="/assets/app.js"></script>
</body>
</html>`,
    )
    writeFileSync(
      join(distDir, 'assets', 'app.css'),
      `/* http://127.0.0.1:8787 font-synthesis-weight: none */
body { font-family: system-ui, -apple-system, sans-serif; color: #1c1917; }`,
    )
    // Include commented localhost URL + Supabase anon JWT (public by design) to verify zero false positives
    const anonPayload = Buffer.from(JSON.stringify({ iss: 'supabase', role: 'anon' })).toString('base64url')
    const anonJwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${anonPayload}.signature123456`
    writeFileSync(
      join(distDir, 'assets', 'app.js'),
      `// local dev endpoint: http://localhost:8787/api/items
/* fallback http://127.0.0.1:3000 */
const SUPABASE_ANON_KEY = "${anonJwt}";
const note = "Our service role in customer care is clear and direct.";
fetch('/api/menu').then((r) => r.json());
`,
    )
    // Secret .env and symlinked file must be skipped safely during audit traversal
    writeFileSync(join(distDir, '.env'), 'ANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890abcdef')
    const outsideSecret = join(workDir, 'outside.js')
    writeFileSync(outsideSecret, 'const leaked = "sk-proj-outside1234567890abcdef";\n')
    symlinkSync(outsideSecret, join(distDir, 'linked.js'))

    const cleanRes = await runOcSiteCli(['audit', distDir, '--json'], {})
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout) as {
      ok: boolean
      sourceDir: string | null
      durationMs: number
      stats: { fileCount: number; totalBytes: number; maxFileBytes: number }
      counts: { error: number; warn: number; info: number }
      findings: Array<{ severity: string; code: string; file: string; message: string; hint: string }>
    }
    assert.equal(cleanJson.ok, true)
    assert.equal(cleanJson.sourceDir, projRoot)
    assert.ok(cleanJson.durationMs < 200, `expected <200ms audit, got ${cleanJson.durationMs}ms`)
    assert.equal(cleanJson.stats.fileCount, 3)
    assert.deepEqual(cleanJson.counts, { error: 0, warn: 0, info: 0 })
    assert.deepEqual(cleanJson.findings, [])

    // Without DESIGN.md, audit emits gentle MISSING_DESIGN_MD info and still exits 0 even with --strict
    rmSync(join(projRoot, 'DESIGN.md'))
    const noDesignRes = await runOcSiteCli(['audit', distDir, '--strict'], {})
    assert.equal(noDesignRes.status, 0, noDesignRes.stderr)
    const noDesignJson = JSON.parse(noDesignRes.stdout) as typeof cleanJson
    assert.equal(noDesignJson.ok, true)
    assert.deepEqual(noDesignJson.counts, { error: 0, warn: 0, info: 1 })
    assert.equal(noDesignJson.findings[0]?.code, 'MISSING_DESIGN_MD')
    assert.equal(noDesignJson.findings[0]?.severity, 'info')

    // Single HTML file support
    const singleHtml = join(workDir, 'landing.html')
    writeFileSync(
      singleHtml,
      '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>单页展示</title></head><body><h1>欢迎</h1></body></html>',
    )
    const singleRes = await runOcSiteCli(['audit', singleHtml], {})
    assert.equal(singleRes.status, 0, singleRes.stderr)
    const singleJson = JSON.parse(singleRes.stdout) as typeof cleanJson
    assert.equal(singleJson.ok, true)
    assert.equal(singleJson.stats.fileCount, 1)
    assert.equal(singleJson.counts.error, 0)
    assert.equal(singleJson.counts.warn, 0)
  })

  it('detects all problematic audit rules, supports --strict, and handles missing index.html', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-audit-bad-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const badDir = join(workDir, 'bad-site')
    mkdirSync(join(badDir, 'assets'), { recursive: true })
    writeFileSync(
      join(badDir, 'index.html'),
      `<!doctype html>
<html>
<head>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap" rel="stylesheet">
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body>
  <h1 class="bg-clip-text text-transparent">Acme Corp — Lorem ipsum dolor sit amet</h1>
  <p>Contact John Doe for details.</p>
  <script src="/assets/app.js"></script>
</body>
</html>`,
    )
    writeFileSync(
      join(badDir, 'assets', 'style.css'),
      `body { font-synthesis-weight: none; }
.orb { filter: blur(96px); }
.hero-title { background-clip: text; }
`,
    )
    const serviceRolePayload = Buffer.from(JSON.stringify({ iss: 'supabase', role: 'service_role' })).toString('base64url')
    const serviceRoleJwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${serviceRolePayload}.sig987654321`
    const fakeAnthropicKey = 'sk-ant-api03-1234567890abcdef123456'
    writeFileSync(
      join(badDir, 'assets', 'app.js'),
      `const API_KEY = "${fakeAnthropicKey}";
const DB_URL = "postgresql://admin:pass@db.internal:5432/prod";
const SR_TOKEN = "${serviceRoleJwt}";
fetch("http://localhost:8787/api/orders");
`,
    )

    const badRes = await runOcSiteCli(['audit', badDir], {})
    assert.equal(badRes.status, 1)
    const badJson = JSON.parse(badRes.stdout) as {
      ok: boolean
      counts: { error: number; warn: number; info: number }
      findings: Array<{ severity: string; code: string; file: string; message: string; hint: string }>
    }
    assert.equal(badJson.ok, false)
    assert.ok(badJson.counts.error >= 2)
    assert.ok(badJson.counts.warn >= 5)
    assert.ok(badJson.counts.info >= 1)

    const codes = new Set(badJson.findings.map((f) => f.code))
    assert.ok(codes.has('EXTERNAL_FONT_CDN'), 'must detect EXTERNAL_FONT_CDN')
    assert.ok(codes.has('EXTERNAL_TAILWIND_CDN'), 'must detect EXTERNAL_TAILWIND_CDN')
    assert.ok(codes.has('SECRET_LEAK'), 'must detect SECRET_LEAK')
    assert.ok(codes.has('LOCALHOST_URL_LEAK'), 'must detect LOCALHOST_URL_LEAK')
    assert.ok(codes.has('MISSING_VIEWPORT_META'), 'must detect MISSING_VIEWPORT_META')
    assert.ok(codes.has('MISSING_TITLE'), 'must detect MISSING_TITLE')
    assert.ok(codes.has('FONT_SYNTHESIS_WEIGHT_NONE'), 'must detect FONT_SYNTHESIS_WEIGHT_NONE')
    assert.ok(codes.has('PLACEHOLDER_COPY'), 'must detect PLACEHOLDER_COPY')
    assert.ok(codes.has('AI_SLOP_GLOW_OR_GRADIENT_TEXT'), 'must detect AI_SLOP_GLOW_OR_GRADIENT_TEXT')
    // Raw secrets must never be echoed in audit output
    assert.equal(badRes.stdout.includes(fakeAnthropicKey), false, 'must not echo raw API key in stdout')

    // Warning-only site passes default audit (exit 0) and fails --strict (exit 1)
    const warnDir = join(workDir, 'warn-only-site')
    mkdirSync(warnDir, { recursive: true })
    writeFileSync(
      join(warnDir, 'index.html'),
      '<!doctype html><html><head><title>测试页</title></head><body><p>Jane Doe</p></body></html>',
    )
    const warnDefault = await runOcSiteCli(['audit', warnDir], {})
    assert.equal(warnDefault.status, 0, warnDefault.stderr)
    const warnDefaultJson = JSON.parse(warnDefault.stdout) as typeof badJson
    assert.equal(warnDefaultJson.ok, true)
    assert.equal(warnDefaultJson.counts.error, 0)
    assert.ok(warnDefaultJson.counts.warn >= 2)

    const warnStrict = await runOcSiteCli(['audit', warnDir, '--strict'], {})
    assert.equal(warnStrict.status, 1)
    const warnStrictJson = JSON.parse(warnStrict.stdout) as typeof badJson
    assert.equal(warnStrictJson.ok, false)

    // Directory missing index.html reports MISSING_INDEX_HTML
    const noIdxDir = join(workDir, 'no-index')
    mkdirSync(noIdxDir, { recursive: true })
    writeFileSync(join(noIdxDir, 'about.html'), '<h1>About</h1>')
    const noIdxRes = await runOcSiteCli(['audit', noIdxDir], {})
    assert.equal(noIdxRes.status, 1)
    const noIdxJson = JSON.parse(noIdxRes.stdout) as typeof badJson
    assert.ok(noIdxJson.findings.some((f) => f.code === 'MISSING_INDEX_HTML' && f.severity === 'error'))
  })

  it('emits non-blocking high-risk stderr warnings during oc-site publish while keeping stdout pure JSON', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-publish-audit-warn-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const siteDir = join(workDir, 'risky-site')
    mkdirSync(siteDir, { recursive: true })
    writeFileSync(
      join(siteDir, 'index.html'),
      `<!doctype html>
<html>
<head>
  <link href="https://fonts.gstatic.com/s/inter/v12/abc.woff2" rel="preload">
  <title>Risky Site</title>
  <style>body { font-synthesis-weight: none; }</style>
</head>
<body>
  <p>Lorem ipsum demo</p>
  <script>
    const key = "AIzaSyD1234567890abcdef1234567890abcd";
    fetch("http://127.0.0.1:8787/api/hello");
  </script>
</body>
</html>`,
    )

    const mockGw = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        await readReqBody(req)
        if (req.url === '/internal/v3/sites/publish' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              site: {
                id: 'site-audit-warn',
                slug: 'risky-site',
                url: 'https://risky-site.congjianai.com',
                edgeRevision: 1,
                contentSha256: 'd'.repeat(64),
                hasServerApi: false,
              },
            }),
          )
          return
        }
        res.writeHead(404).end('not found')
      })()
    })
    await new Promise<void>((r) => mockGw.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => mockGw.close(() => r())))
    const gwPort = (mockGw.address() as { port: number }).port

    const pub = await runOcSiteCli(['publish', siteDir, '--slug', 'risky-site'], {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${gwPort}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-audit-warn-test',
    })
    assert.equal(pub.status, 0, `publish must stay non-blocking, stderr=${pub.stderr}`)

    // stdout MUST remain strictly parseable JSON with {"ok": true, ...}
    const pubJson = JSON.parse(pub.stdout.trim()) as { ok: boolean; site: { slug: string } }
    assert.equal(pubJson.ok, true)
    assert.equal(pubJson.site.slug, 'risky-site')

    // stderr must contain high-risk 3-group warnings and exclude non-high-risk items
    assert.match(pub.stderr, /\[oc-site audit warn\] EXTERNAL_FONT_CDN/)
    assert.match(pub.stderr, /\[oc-site audit warn\] SECRET_LEAK/)
    assert.match(pub.stderr, /\[oc-site audit warn\] LOCALHOST_URL_LEAK/)
    assert.match(pub.stderr, /\[oc-site audit warn\] MISSING_VIEWPORT_META/)
    assert.match(pub.stderr, /\[oc-site audit warn\] PLACEHOLDER_COPY/)
    assert.equal(pub.stderr.includes('FONT_SYNTHESIS_WEIGHT_NONE'), false, 'non-high-risk rule should not spam publish stderr')
    assert.equal(pub.stderr.includes('MISSING_DESIGN_MD'), false, 'info rule should not spam publish stderr')
  })

  it('enforces P1 local font audit rules (UNSUBSETTED_TTC_FONT, OVERSIZED_LOCAL_FONT, MISSING_FONT_DISPLAY_SWAP, BROKEN_LOCAL_FONT_REF)', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-audit-fonts-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    // 1) Clean site with valid local woff2 + font-display: swap -> 0 error/warn
    const cleanDir = join(workDir, 'clean-font-site')
    mkdirSync(join(cleanDir, 'fonts'), { recursive: true })
    writeFileSync(join(cleanDir, 'DESIGN.md'), '# Design\n')
    writeFileSync(join(cleanDir, 'fonts', 'display.woff2'), Buffer.from('wOF2' + 'a'.repeat(1024)))
    writeFileSync(
      join(cleanDir, 'index.html'),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>字体测试</title>
<style>@font-face { font-family: 'OCDisplaySerifSC'; src: url('./fonts/display.woff2') format('woff2'); font-display: swap; }</style>
</head><body><h1>巷口慢焙</h1></body></html>`,
    )
    const cleanRes = await runOcSiteCli(['audit', cleanDir, '--json'], {})
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout) as { ok: boolean; counts: { error: number; warn: number; info: number } }
    assert.equal(cleanJson.ok, true)
    assert.deepEqual(cleanJson.counts, { error: 0, warn: 0, info: 0 })

    // 2) Bad font site: .ttc + >512KiB warn + >2MiB error + missing font-display + broken local url
    const badDir = join(workDir, 'bad-font-site')
    mkdirSync(join(badDir, 'fonts'), { recursive: true })
    writeFileSync(join(badDir, 'DESIGN.md'), '# Design\n')
    writeFileSync(join(badDir, 'fonts', 'full.ttc'), Buffer.alloc(1024))
    writeFileSync(join(badDir, 'fonts', 'medium.woff2'), Buffer.alloc(600 * 1024))
    writeFileSync(join(badDir, 'fonts', 'huge.woff2'), Buffer.alloc(2 * 1024 * 1024 + 128))
    writeFileSync(
      join(badDir, 'index.html'),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>坏字体</title>
<style>
@font-face { font-family: 'A'; src: url('./fonts/medium.woff2') format('woff2'); }
@font-face { font-family: 'B'; src: url('/fonts/missing.woff2') format('woff2'); font-display: swap; }
</style></head><body><h1>坏字体</h1></body></html>`,
    )
    const badRes = await runOcSiteCli(['audit', badDir, '--json'], {})
    assert.equal(badRes.status, 1)
    const badJson = JSON.parse(badRes.stdout) as {
      ok: boolean
      findings: Array<{ severity: string; code: string; file: string }>
    }
    assert.equal(badJson.ok, false)
    assert.ok(badJson.findings.some((f) => f.code === 'UNSUBSETTED_TTC_FONT' && f.severity === 'error'))
    assert.ok(badJson.findings.some((f) => f.code === 'OVERSIZED_LOCAL_FONT' && f.severity === 'warn'))
    assert.ok(badJson.findings.some((f) => f.code === 'OVERSIZED_LOCAL_FONT' && f.severity === 'error'))
    assert.ok(badJson.findings.some((f) => f.code === 'MISSING_FONT_DISPLAY_SWAP' && f.severity === 'warn'))
    assert.ok(badJson.findings.some((f) => f.code === 'BROKEN_LOCAL_FONT_REF' && f.severity === 'error'))
  })

  it('forwards oc-site scaffold and oc-site font-subset to OC_SITE_CRAFT_DIR scripts and fails with TOOL_NOT_FOUND when missing', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-cli-forward-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))
    const scriptsDir = join(workDir, 'scripts')
    mkdirSync(scriptsDir, { recursive: true })
    writeFileSync(
      join(scriptsDir, 'scaffold_site.py'),
      'import json, sys\nprint(json.dumps({"tool": "scaffold", "argv": sys.argv[1:]}))\n',
    )
    writeFileSync(
      join(scriptsDir, 'subset_cn_font.py'),
      'import json, sys\nprint(json.dumps({"tool": "font-subset", "argv": sys.argv[1:]}))\nsys.exit(2)\n',
    )

    const scafRes = await runOcSiteCli(['scaffold', 'inspect', '/tmp/demo', '--json'], {
      OC_SITE_CRAFT_DIR: workDir,
    })
    assert.equal(scafRes.status, 0, scafRes.stderr)
    assert.deepEqual(JSON.parse(scafRes.stdout.trim()), {
      tool: 'scaffold',
      argv: ['inspect', '/tmp/demo', '--json'],
    })

    const fontRes = await runOcSiteCli(['font-subset', 'list', '--json'], {
      OC_SITE_CRAFT_DIR: workDir,
    })
    assert.equal(fontRes.status, 2)
    assert.deepEqual(JSON.parse(fontRes.stdout.trim()), {
      tool: 'font-subset',
      argv: ['list', '--json'],
    })

    const fallbackRes = await runOcSiteCli(['scaffold', '--help'], {
      OC_SITE_CRAFT_DIR: join(workDir, 'nonexistent'),
    })
    assert.equal(fallbackRes.status, 0, 'must fall back to built-in ccb-baseline scaffold_site.py when OC_SITE_CRAFT_DIR lacks it')
  })

  it('parses and dispatches oc-site pg subcommands (status, provision, sql, delete with --yes guard)', async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = []
    let provisionFailFreeTier = false

    const mockGw = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const rawBody = await readReqBody(req)
        const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : null
        requests.push({ method: req.method ?? '', url: req.url ?? '', body: parsedBody })

        if (req.url === '/internal/v3/sites/pg-demo/pg' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              poolAvailable: true,
              provisioned: false,
              database: null,
              entitlement: { plan: 'pro', quotaMb: 1024 },
              canSyncQuota: false,
            }),
          )
          return
        }
        if (req.url === '/internal/v3/sites/pg-demo/pg/provision' && req.method === 'POST') {
          if (provisionFailFreeTier) {
            res.writeHead(403, { 'content-type': 'application/json' }).end(
              JSON.stringify({ error: { code: 'PLAN_UPGRADE_REQUIRED', message: 'Free plan does not include cloud PostgreSQL' } }),
            )
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              database: { id: 'pg_1', status: 'ready', region: (parsedBody as { preferredRegion?: string })?.preferredRegion ?? 'cn-hangzhou' },
              entitlement: { plan: 'pro', quotaMb: 1024 },
              quotaUpgraded: false,
            }),
          )
          return
        }
        if (req.url === '/internal/v3/sites/pg-demo/pg/sql' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              result: {
                columns: ['id', 'name'],
                rows: [{ id: 1, name: 'alice' }],
                rowCount: 1,
                command: 'SELECT',
                truncated: false,
                durationMs: 4,
              },
            }),
          )
          return
        }
        if (req.url === '/internal/v3/sites/pg-demo/pg' && req.method === 'DELETE') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }))
          return
        }
        res.writeHead(404).end('not found')
      })()
    })
    await new Promise<void>((r) => mockGw.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => mockGw.close(() => r())))
    const gwPort = (mockGw.address() as { port: number }).port
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${gwPort}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-pg-cli-test',
    }

    // Missing pg action -> INVALID_INPUT
    const noAction = await runOcSiteCli(['pg'], env)
    assert.equal(noAction.status, 1)
    assert.equal(JSON.parse(noAction.stderr.trim()).code, 'INVALID_INPUT')

    // status
    const st = await runOcSiteCli(['pg', 'status', 'pg-demo'], env)
    assert.equal(st.status, 0, st.stderr)
    const stJson = JSON.parse(st.stdout.trim())
    assert.equal(stJson.ok, true)
    assert.equal(stJson.poolAvailable, true)

    // provision without and with --region
    const prov1 = await runOcSiteCli(['pg', 'provision', 'pg-demo'], env)
    assert.equal(prov1.status, 0, prov1.stderr)
    assert.deepEqual(requests[requests.length - 1], {
      method: 'POST',
      url: '/internal/v3/sites/pg-demo/pg/provision',
      body: {},
    })

    const prov2 = await runOcSiteCli(['pg', 'provision', 'pg-demo', '--region', 'cn-shanghai'], env)
    assert.equal(prov2.status, 0, prov2.stderr)
    assert.equal(JSON.parse(prov2.stdout.trim()).database.region, 'cn-shanghai')
    assert.deepEqual(requests[requests.length - 1], {
      method: 'POST',
      url: '/internal/v3/sites/pg-demo/pg/provision',
      body: { preferredRegion: 'cn-shanghai' },
    })

    // provision 403 PLAN_UPGRADE_REQUIRED
    provisionFailFreeTier = true
    const provFree = await runOcSiteCli(['pg', 'provision', 'pg-demo'], env)
    assert.equal(provFree.status, 1)
    assert.equal(JSON.parse(provFree.stderr.trim()).code, 'PLAN_UPGRADE_REQUIRED')
    provisionFailFreeTier = false

    // sql with --param, --timeout-ms, --max-rows
    const sqlParam = await runOcSiteCli(
      ['pg', 'sql', 'pg-demo', 'SELECT * FROM items WHERE id = $1', '--param', '42', '--timeout-ms', '5000', '--max-rows', '10'],
      env,
    )
    assert.equal(sqlParam.status, 0, sqlParam.stderr)
    assert.equal(JSON.parse(sqlParam.stdout.trim()).result.rowCount, 1)
    assert.deepEqual(requests[requests.length - 1], {
      method: 'POST',
      url: '/internal/v3/sites/pg-demo/pg/sql',
      body: { sql: 'SELECT * FROM items WHERE id = $1', params: ['42'], timeoutMs: 5000, maxRows: 10 },
    })

    // sql with --params-json
    const sqlJson = await runOcSiteCli(
      ['pg', 'sql', 'pg-demo', 'SELECT $1::int, $2::text', '--params-json', '[1, "alice"]'],
      env,
    )
    assert.equal(sqlJson.status, 0, sqlJson.stderr)
    assert.deepEqual(requests[requests.length - 1], {
      method: 'POST',
      url: '/internal/v3/sites/pg-demo/pg/sql',
      body: { sql: 'SELECT $1::int, $2::text', params: [1, 'alice'] },
    })

    // sql with non-array --params-json -> INVALID_INPUT
    const sqlBadJson = await runOcSiteCli(
      ['pg', 'sql', 'pg-demo', 'SELECT 1', '--params-json', '{"a":1}'],
      env,
    )
    assert.equal(sqlBadJson.status, 1)
    assert.equal(JSON.parse(sqlBadJson.stderr.trim()).code, 'INVALID_INPUT')

    // delete without --yes -> CONFIRMATION_REQUIRED, no HTTP request sent
    const reqCountBeforeDel = requests.length
    const delNoYes = await runOcSiteCli(['pg', 'delete', 'pg-demo'], env)
    assert.equal(delNoYes.status, 1)
    assert.equal(JSON.parse(delNoYes.stderr.trim()).code, 'CONFIRMATION_REQUIRED')
    assert.equal(requests.length, reqCountBeforeDel)

    // delete with --yes -> DELETE /internal/v3/sites/pg-demo/pg
    const delYes = await runOcSiteCli(['pg', 'delete', 'pg-demo', '--yes'], env)
    assert.equal(delYes.status, 0, delYes.stderr)
    assert.equal(JSON.parse(delYes.stdout.trim()).deleted, true)
    assert.deepEqual(requests[requests.length - 1], {
      method: 'DELETE',
      url: '/internal/v3/sites/pg-demo/pg',
      body: null,
    })
  })
})
