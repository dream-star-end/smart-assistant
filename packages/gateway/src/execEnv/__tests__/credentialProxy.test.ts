import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCredentialProxy, type CredentialProxyOptions } from '../credentialProxy.js'
import { runInCowSandbox } from '../cowSandbox.js'

const secret = 'fixture+' + randomBytes(16).toString('hex')
const mask = '[REDACTED_CREDENTIAL]'
type Proxy = Awaited<ReturnType<typeof createCredentialProxy>>
type Headers = Record<string, string | string[]>
function send(proxy: Proxy, path: string, headers: Headers, body = '') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const client = http.request({ hostname: '127.0.0.1', port: proxy.port, socketPath: proxy.socketPath,
      path, method: body ? 'POST' : 'GET', headers, agent: false }, res => {
      const data: Buffer[] = []
      res.on('data', part => data.push(part))
      res.on('error', reject)
      res.on('end', () => resolve({
        status: res.statusCode!, headers: res.headers, body: Buffer.concat(data).toString(),
      }))
    })
    client.on('error', reject)
    client.end(body)
  })
}

async function fixture(t: TestContext, options: CredentialProxyOptions = {}) {
  const hits: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = []
  const upstream = http.createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    hits.push({ url: req.url!, headers: req.headers, body })
    if (req.url === '/v1/redirect') {
      res.writeHead(302, 'sensitive ' + secret, { Location: 'http://other.invalid/' + encodeURIComponent(secret) })
      return res.end('moved')
    }
    if (req.url === '/v1/large') return res.end('0123456789')
    if (req.url === '/v1/compressed') return res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(secret)
    if (req.url === '/v1/wait') return
    const echo = req.headers.authorization || req.headers['x-api-key']?.toString() || ''
    res.setHeader('X-Echo', echo)
    res.setHeader('Set-Cookie', [secret, 'k=' + secret])
    res.write(echo.slice(0, -5))
    res.end(echo.slice(-5))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const port = (upstream.address() as AddressInfo).port
  const host = 'service.invalid:' + port, origin = 'http://' + host
  const lookups: string[] = []
  const proxy = await createCredentialProxy({
    allowLoopbackForTest: true, leaseEpoch: '8',
    dnsLookup: async name => { lookups.push(name); return [{ address: '127.0.0.1', family: 4 }] },
    ...options,
  })
  t.after(() => proxy.close())
  const policy = { realSecret: secret, allowedHosts: [host], allowedPathPrefixes: ['/v1'],
    headerName: 'Authorization', headerPrefix: 'Bearer ' }
  const handle = proxy.registerCredential(policy)
  const auth = { Authorization: 'Bearer ' + handle.placeholder }
  const get = (path = '/v1/info', headers: Headers = auth) => send(proxy, origin + path, headers)
  return { proxy, origin, host, port, hits, lookups, auth, handle, policy, get }
}

test('absolute URL: host pinned once, correct header only, echoes and cookies redacted', async t => {
  const f = await fixture(t)
  assert.match(f.handle.placeholder, /^oc_cred_[0-9a-f]{64}$/)
  assert.equal(JSON.stringify([f.proxy, f.handle]).includes(secret), false)
  const result = await send(f.proxy, f.origin + '/v1/info?q=1', {
    ...f.auth, Host: 'evil.invalid', 'X-Original-Url': '/admin', 'Content-Type': 'text/plain',
  }, 'payload')
  assert.equal(result.status, 200)
  assert.equal(result.body, 'Bearer ' + mask)
  assert.equal(result.headers['x-echo'], result.body)
  assert.deepEqual(result.headers['set-cookie'], [mask, 'k=' + mask])
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.deepEqual(f.lookups, ['service.invalid'])
  const [hit] = f.hits
  assert.equal(hit.headers.host, f.host)
  assert.equal(hit.headers.authorization, 'Bearer ' + secret)
  assert.equal(hit.headers['x-original-url'], undefined)
  assert.equal(hit.url, '/v1/info?q=1')
  assert.equal(hit.body, 'payload')
})

test('explicit target URL and origin use same validation, custom header and bare placeholder', async t => {
  const f = await fixture(t)
  const { placeholder } = f.proxy.registerCredential({ ...f.policy, headerName: 'X-Api-Key', headerPrefix: '' })
  const key = { 'x-api-key': placeholder }
  const direct = await send(f.proxy, '/', { ...key, 'X-OCP-Target-Url': f.origin + '/v1/a' })
  const origin = await send(f.proxy, '/v1/b', { ...key, 'X-OCP-Target-Origin': f.origin })
  assert.equal(direct.body, mask)
  assert.equal(origin.body, mask)
  assert.deepEqual(f.hits.map(h => h.url), ['/v1/a', '/v1/b'])
  assert.ok(f.hits.every(h => h.headers['x-api-key'] === secret && !h.headers['x-ocp-target-url']))
})

test('forbidden host/path, ambiguous routing, smuggled tokens and missing handle never reach DNS or upstream', async t => {
  const { proxy, origin, auth, handle: { placeholder: token }, hits, lookups, port } = await fixture(t)
  const url = origin + '/v1/info'
  const cases: [string, Headers, string?][] = [
    ['http://other.invalid:' + port + '/v1', auth], ['http://x.' + origin.slice(7) + '/v1', auth],
    [origin + '/v11', auth], [origin + '/v1/../admin', auth], [origin + '/v1/%2e%2e/admin', auth],
    [origin + '/v1/%252fadmin', auth], [origin + '/v1//admin', auth], [origin + '/v1/a;param', auth],
    [url.replace('http://', 'http://name@'), auth], [url.replace('http:', 'file:'), auth],
    [url, {}], [url, { Cookie: token }], [url, { ...auth, 'X-Other': token }],
    [url, { Authorization: [auth.Authorization, token] }], [url, { Authorization: token + token }],
    [url, { Authorization: 'Basic ' + token }], [url, { Authorization: 'oc_cred_unknown' }],
    [url, { ...auth, [token]: 'value' }], [url, { ...auth, 'Content-Encoding': 'gzip' }],
    [url + '?key=' + token, auth], [url + '?key=%6f' + token.slice(1), auth], [url + '/' + token, auth],
    [url, auth, JSON.stringify({ secret: token })], [url, auth, 'payload=%6f' + token.slice(1)],
    ['/', { ...auth, 'X-OCP-Target-Url': origin + '/private' }],
    ['/', { ...auth, 'X-OCP-Target-Url': url, 'X-OCP-Target-Origin': origin }],
    [url, { ...auth, 'X-OCP-Target-Url': url }], ['//evil', { ...auth, 'X-OCP-Target-Origin': origin }],
  ]
  for (const args of cases) assert.equal((await send(proxy, ...args)).status, 403, args[0])
  assert.equal(hits.length + lookups.length, 0)
})

test('all DNS answers checked, local/special IPv4 and IPv6 addresses denied even in mixed answers', async t => {
  let answer = ''
  const { get, hits } = await fixture(t, {
    allowLoopbackForTest: false, dnsLookup: async () => answer ? ['8.8.8.8', answer] : [],
  })
  for (answer of ['', '0.0.0.0', '0.4.5.6', '10.0.0.1', '127.8.9.10', '100.64.1.2', '100.127.255.255',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::a', 'fd01::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:0808:0808', '::ffff:10.0.0.1', '64:ff9b::1', 'not-an-address']) {
    assert.equal((await get()).status, 403, answer)
  }
  assert.equal(hits.length, 0)
})

test('literal address cannot bypass policy or use DNS override; test-only loopback never admits mapped IP', async t => {
  const { proxy, policy, port, hits, lookups } = await fixture(t)
  for (const ip of ['[::ffff:7f00:1]', '10.1.2.3', '127.0.0.1']) {
    const host = ip + ':' + port
    const { placeholder } = proxy.registerCredential({ ...policy, allowedHosts: [host] })
    const { status } = await send(proxy, 'http://' + host + '/v1', { Authorization: placeholder })
    assert.equal(status, ip === '127.0.0.1' ? 200 : 403)
  }
  assert.equal(hits.length, 1)
  assert.equal(lookups.length, 0)
})

test('302 relayed once, encoded secret removed from Location', async t => {
  const { get, hits } = await fixture(t)
  const result = await get('/v1/redirect')
  assert.equal(result.status, 302)
  assert.equal(result.headers.location, 'http://other.invalid/' + mask)
  assert.equal(result.body, 'moved')
  assert.equal(hits.length, 1)
})

test('revocation, expiration, fencing, immutable host list, close', async t => {
  const { proxy, policy, hits, handle, get } = await fixture(t)
  const expired = proxy.registerCredential({ ...policy, expiresAtMs: Date.now() - 1 })
  const stale = proxy.registerCredential({ ...policy, leaseEpoch: 7 })
  for (const h of [expired, stale]) assert.equal((await get('/v1', { Authorization: h.placeholder })).status, 403)
  assert.equal(proxy.revokeCredential(handle.handleId), true)
  assert.equal((await get()).status, 403)
  const mutable = { ...policy, allowedPathPrefixes: ['/restricted'] }
  const limited = proxy.registerCredential(mutable)
  mutable.allowedPathPrefixes.push('/v1')
  assert.equal((await get('/v1', { Authorization: limited.placeholder })).status, 403)
  const fresh = proxy.registerCredential(policy)
  proxy.setLeaseEpoch('9')
  assert.throws(() => proxy.setLeaseEpoch(8))
  assert.equal((await get('/v1', { Authorization: fresh.placeholder })).status, 403)
  assert.equal(hits.length, 0)
  await Promise.all([proxy.close(), proxy.close()])
  assert.throws(() => proxy.registerCredential(policy))
})

test('unknown or extra credential, malformed routing, dangerous header registration denied', async t => {
  const { policy, origin, auth, proxy, get, hits, lookups } = await fixture(t)
  for (const headerName of ['Host', 'Content-Length', 'X-OCP-Target-Url', 'X-Api-Key\r\nOther']) {
    assert.throws(() => proxy.registerCredential({ ...policy, headerName }))
  }
  const other = proxy.registerCredential({ ...policy, headerName: 'X-Api-Key' })
  assert.equal((await get('/v1', { ...auth, 'X-Api-Key': other.placeholder })).status, 403)
  assert.equal((await send(proxy, origin + '/v1', auth, other.placeholder)).status, 403)
  assert.equal((await send(proxy, origin.replace(/:\d+$/, ':1') + '/v1', auth)).status, 403)
  assert.equal(hits.length + lookups.length, 0)
})

test('revoke during DNS blocks pending request immediately', async t => {
  let ready!: () => void, release!: (addresses: string[]) => void
  const started = new Promise<void>(resolve => { ready = resolve })
  const { get, hits, proxy, handle } = await fixture(t, {
    dnsLookup: () => new Promise<string[]>(resolve => { release = resolve; ready() }),
  })
  const result = get()
  await started
  proxy.revokeCredential(handle.handleId)
  assert.equal((await result).status, 403)
  release(['127.0.0.1'])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(hits.length, 0)
})

test('oversize request never forwarded; response overflow and compression fail without partial disclosure', async t => {
  const { get, hits, proxy, origin, auth } = await fixture(t, { limits: { maxRequestBytes: 3, maxResponseBytes: 8 } })
  assert.equal((await send(proxy, origin + '/v1', auth, 'long')).status, 413)
  assert.equal(hits.length, 0)
  for (const path of ['/v1/large', '/v1/compressed']) {
    const result = await get(path)
    assert.equal(result.status, 502)
    assert.equal(result.body, 'Bad Gateway')
  }
})

test('redaction expansion is budgeted, never truncated', async t => {
  const { proxy, policy, origin } = await fixture(t, { limits: { maxResponseBytes: 10 } })
  const { placeholder } = proxy.registerCredential({ ...policy, realSecret: 'xyz', headerPrefix: '' })
  const result = await send(proxy, origin + '/v1', { Authorization: placeholder })
  assert.equal(result.status, 502)
  assert.equal(result.body, 'Bad Gateway')
})

test('upstream deadline fails closed', async t => {
  const { get } = await fixture(t, { limits: { timeoutMs: 300 } })
  assert.equal((await get('/v1/wait')).status, 504)
})

test('Unix socket usable by private netns relay; no direct host loopback access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cred-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'proxy.sock')
  const { proxy, get, port, origin, auth } = await fixture(t, { socketPath })
  assert.equal((await get()).body, 'Bearer ' + mask)
  assert.equal(proxy.port, undefined)
  try {
    await access('/usr/bin/bwrap')
    const { execFileSync } = await import('node:child_process')
    execFileSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], {
      stdio: 'ignore', timeout: 3000,
    })
  } catch { return }
  const workspaceDir = await mkdtemp(join(dir, 'src-'))
  const script = String.raw`
    const http = require('node:http')
    const [origin, authorization, port] = process.argv.slice(1)
    const direct = require('node:net').connect(Number(port), '127.0.0.1')
    direct.on('connect', () => process.exit(2))
    direct.on('error', () => {
      http.get(process.env.OCP_PROXY_URL, { headers: {
        'X-OCP-Target-Url': origin + '/v1', authorization,
      } }, res => res.pipe(process.stdout))
    })
  `
  const result = await runInCowSandbox({
    command: process.execPath, args: ['-e', script, origin, auth.Authorization, String(port)],
    workspaceDir, networkMode: 'proxy-only', proxySocketPath: socketPath,
  })
  assert.equal(result.stdout, 'Bearer ' + mask)
})
