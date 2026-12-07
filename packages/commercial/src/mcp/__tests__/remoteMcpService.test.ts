import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { type ContainerIdentityRepo, hashSecret } from '../../auth/containerIdentity.js'
import { signAccess } from '../../auth/jwt.js'
import type { DnsResolver } from '../../connectors/outboundPolicy.js'
import type { CommercialHttpDeps, RequestContext } from '../../http/handlers.js'
import { HttpError } from '../../http/util.js'
import { createRemoteMcpRouteDispatcher, makeRemoteMcpInternalHandler } from '../http.js'
import { RemoteMcpError } from '../remoteMcpClient.js'
import {
  type RemoteMcpQueryPool,
  type RemoteMcpServerRow,
  RemoteMcpService,
} from '../remoteMcpService.js'

const TEST_KMS_KEY = randomBytes(32).toString('base64')
const TEST_ENV: NodeJS.ProcessEnv = { OPENCLAUDE_KMS_KEY: TEST_KMS_KEY }

const PUBLIC_DNS: DnsResolver = {
  resolve4: async () => ['93.184.216.34'],
  resolve6: async () => [],
}

/** Minimal in-memory Postgres fake for user_remote_mcp_servers SQL statements. */
function makeMemoryPool(): { pool: RemoteMcpQueryPool; rows: RemoteMcpServerRow[] } {
  const rows: RemoteMcpServerRow[] = []

  const pool: RemoteMcpQueryPool = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim()

      if (s.startsWith('SELECT COUNT(*)')) {
        const userId = params[0] as number
        const cnt = rows.filter((r) => r.user_id === userId).length
        return { rows: [{ cnt }] as never, rowCount: 1 }
      }

      if (s.startsWith('INSERT INTO user_remote_mcp_servers')) {
        const [
          id,
          userId,
          name,
          slug,
          url,
          transport,
          authType,
          encrypted,
          nonce,
          aadSeed,
          headerKeysJson,
          enabled,
        ] = params as [
          string,
          number,
          string,
          string,
          string,
          'streamable-http' | 'sse',
          'none' | 'bearer' | 'headers',
          Buffer | null,
          Buffer | null,
          string | null,
          string,
          boolean,
        ]
        if (rows.some((r) => r.user_id === userId && r.slug === slug)) {
          const err = new Error('duplicate key') as Error & { code?: string }
          err.code = '23505'
          throw err
        }
        const now = new Date()
        const row: RemoteMcpServerRow = {
          id,
          user_id: userId,
          name,
          slug,
          url,
          transport,
          auth_type: authType,
          encrypted_credentials: encrypted,
          credentials_nonce: nonce,
          credentials_aad_seed: aadSeed,
          credential_header_keys: JSON.parse(headerKeysJson),
          enabled,
          tools_snapshot_json: [],
          last_probed_at: null,
          last_probe_error: null,
          created_at: now,
          updated_at: now,
        }
        rows.push(row)
        return { rows: [{ ...row }] as never, rowCount: 1 }
      }

      if (s.startsWith('DELETE FROM user_remote_mcp_servers')) {
        const [id, userId] = params as [string, number]
        const idx = rows.findIndex((r) => r.id === id && r.user_id === userId)
        if (idx < 0) return { rows: [] as never, rowCount: 0 }
        rows.splice(idx, 1)
        return { rows: [] as never, rowCount: 1 }
      }

      if (s.includes('FROM user_remote_mcp_servers WHERE user_id = $1 AND enabled = TRUE')) {
        const userId = params[0] as number
        const matched = rows
          .filter((r) => r.user_id === userId && r.enabled)
          .map((r) => ({
            ...r,
            encrypted_credentials: null,
            credentials_nonce: null,
            credentials_aad_seed: null,
            credential_header_keys: [],
          }))
        return { rows: matched as never, rowCount: matched.length }
      }

      if (s.includes('FROM user_remote_mcp_servers WHERE user_id = $1 AND slug = $2')) {
        const [userId, slug] = params as [number, string]
        const found = rows.find((r) => r.user_id === userId && r.slug === slug)
        return { rows: (found ? [{ ...found }] : []) as never, rowCount: found ? 1 : 0 }
      }

      if (s.includes('FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, number]
        const found = rows.find((r) => r.id === id && r.user_id === userId)
        return { rows: (found ? [{ ...found }] : []) as never, rowCount: found ? 1 : 0 }
      }

      if (s.includes('FROM user_remote_mcp_servers WHERE user_id = $1 ORDER BY')) {
        const userId = params[0] as number
        const matched = rows.filter((r) => r.user_id === userId).map((r) => ({ ...r }))
        return { rows: matched as never, rowCount: matched.length }
      }

      if (s.startsWith('UPDATE user_remote_mcp_servers SET tools_snapshot_json')) {
        const [id, userId, toolsJson] = params as [string, number, string]
        const row = rows.find((r) => r.id === id && r.user_id === userId)
        if (!row) return { rows: [] as never, rowCount: 0 }
        row.tools_snapshot_json = JSON.parse(toolsJson)
        row.last_probed_at = new Date()
        row.last_probe_error = null
        row.updated_at = new Date()
        return { rows: [{ ...row }] as never, rowCount: 1 }
      }

      if (s.startsWith('UPDATE user_remote_mcp_servers SET last_probed_at')) {
        const [id, userId, errMsg] = params as [string, number, string]
        const row = rows.find((r) => r.id === id && r.user_id === userId)
        if (!row) return { rows: [] as never, rowCount: 0 }
        row.last_probed_at = new Date()
        row.last_probe_error = errMsg
        row.updated_at = new Date()
        return { rows: [] as never, rowCount: 1 }
      }

      if (s.startsWith('UPDATE user_remote_mcp_servers SET name = $3')) {
        const [
          id,
          userId,
          name,
          url,
          transport,
          authType,
          updateCreds,
          enc,
          nonce,
          aadSeed,
          headerKeysJson,
          enabled,
          resetProbeState,
        ] = params as [
          string,
          number,
          string,
          string,
          'streamable-http' | 'sse',
          'none' | 'bearer' | 'headers',
          boolean,
          Buffer | null,
          Buffer | null,
          string | null,
          string,
          boolean,
          boolean,
        ]
        const row = rows.find((r) => r.id === id && r.user_id === userId)
        if (!row) return { rows: [] as never, rowCount: 0 }
        row.name = name
        row.url = url
        row.transport = transport
        row.auth_type = authType
        if (updateCreds) {
          row.encrypted_credentials = enc
          row.credentials_nonce = nonce
          row.credentials_aad_seed = aadSeed
          row.credential_header_keys = JSON.parse(headerKeysJson)
        }
        row.enabled = enabled
        if (resetProbeState) {
          row.tools_snapshot_json = []
          row.last_probed_at = null
          row.last_probe_error = null
        }
        row.updated_at = new Date()
        return { rows: [{ ...row }] as never, rowCount: 1 }
      }

      throw new Error(`Unhandled SQL in test fake: ${s}`)
    },
  }
  return { pool, rows }
}

function makeFakeMcpFetch(seenHeaders: Array<Record<string, string>>, seenUrls?: string[]) {
  return async (url: string, init: Record<string, unknown>): Promise<Response> => {
    const headers = (init.headers ?? {}) as Record<string, string>
    seenHeaders.push(headers)
    seenUrls?.push(url)
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'demo-mcp' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 })
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'gnss_time', description: 'Time conversion tool' },
              { name: 'gnss_orbit', description: 'Orbit lookup tool' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.method === 'tools/call') {
      const params = body.params as { name: string; arguments?: Record<string, unknown> }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `ran:${params.name}` }],
            isError: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error(`unexpected ${String(body.method)}`)
  }
}

describe('RemoteMcpService & Internal Proxy', () => {
  test('encrypts credentials at rest, masks public view, probes tools, and injects decrypted creds on callTool', async () => {
    const { pool, rows } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders),
      },
    })

    const secretToken = 'super-secret-bearer-token-999'
    const created = await svc.createServer(101, {
      name: 'GNSS-X',
      url: 'https://mcp.gnss-x.ac.cn/rpc',
      transport: 'streamable-http',
      authType: 'bearer',
      bearerToken: secretToken,
      autoProbe: true,
    })

    // 1. Public view NEVER contains plaintext token or ciphertext
    const publicJson = JSON.stringify(created.server)
    assert.equal(publicJson.includes(secretToken), false)
    assert.equal(created.server.hasCredentials, true)
    assert.deepEqual(created.server.headerKeys, ['Authorization'])
    assert.equal(created.server.toolCount, 2)
    assert.equal(created.server.slug, 'gnss-x')

    // 2. Stored row has AES-256-GCM ciphertext, not plaintext
    assert.equal(rows.length, 1)
    assert.ok(Buffer.isBuffer(rows[0]!.encrypted_credentials))
    assert.equal(rows[0]!.encrypted_credentials!.toString('utf8').includes(secretToken), false)

    // 3. Master injected decrypted Authorization header during probe and callTool
    assert.equal(seenHeaders[0]?.Authorization, `Bearer ${secretToken}`)
    seenHeaders.length = 0

    const callRes = await svc.callTool(101, 'gnss-x', 'gnss_time', { epoch: '2026' })
    assert.deepEqual(callRes.content, [{ type: 'text', text: 'ran:gnss_time' }])
    assert.equal(seenHeaders[0]?.Authorization, `Bearer ${secretToken}`)

    // 4. Cross-user isolation: user 202 cannot access user 101's server
    await assert.rejects(
      () => svc.callTool(202, 'gnss-x', 'gnss_time', {}),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'NOT_FOUND',
    )

    // 5. Disabled server cannot be called
    await svc.updateServer(101, created.server.id, { enabled: false })
    await assert.rejects(
      () => svc.callTool(101, 'gnss-x', 'gnss_time', {}),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'DISABLED',
    )

    // 6. Updating non-credential fields preserves existing encrypted credentials
    const reenabled = await svc.updateServer(101, created.server.id, {
      name: 'GNSS-X Updated',
      enabled: true,
    })
    assert.equal(reenabled.name, 'GNSS-X Updated')
    assert.equal(reenabled.hasCredentials, true)

    // 7. Delete removes server
    await svc.deleteServer(101, created.server.id)
    assert.equal((await svc.listServers(101)).length, 0)
  })

  test('container internal proxy (/v3/mcp/*) exposes enabled servers without creds and proxies tool calls', async () => {
    const { pool } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders),
      },
    })

    await svc.createServer(77, {
      name: 'Alpha MCP',
      url: 'https://alpha.example.com/mcp',
      authType: 'headers',
      headers: { 'X-Secret': 'alpha-key-123' },
      autoProbe: true,
    })
    await svc.createServer(77, {
      name: 'Disabled MCP',
      url: 'https://disabled.example.com/mcp',
      authType: 'none',
      enabled: false,
      autoProbe: false,
    })

    const secretHex = 'a'.repeat(64)
    const secretHash = hashSecret(secretHex)

    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid === 'host-1' && boundIp === '172.30.0.10') {
          return {
            id: 5,
            user_id: 77,
            host_uuid: 'host-1',
            bound_ip: '172.30.0.10',
            secret_hash: secretHash,
          }
        }
        return null
      },
    }

    const handler = makeRemoteMcpInternalHandler({ identityRepo, service: svc })

    const invoke = async (
      method: string,
      url: string,
      authHeader?: string,
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const rawBody = body !== undefined ? JSON.stringify(body) : ''
      const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
      req.method = method
      req.url = url
      req.headers = authHeader ? { authorization: authHeader } : {}

      let status = 200
      let payload = ''
      const res = {
        setHeader() {},
        get statusCode() {
          return status
        },
        set statusCode(code: number) {
          status = code
        },
        end(chunk?: string | Buffer) {
          if (chunk) payload += chunk.toString()
        },
      } as unknown as ServerResponse

      await handler(req, res, { hostUuid: 'host-1', boundIp: '172.30.0.10' })
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    // Missing token -> 401
    const unauth = await invoke('GET', '/v3/mcp/servers')
    assert.equal(unauth.status, 401)

    // GET /v3/mcp/servers -> only enabled server, zero credentials
    const validAuth = `Bearer oc-v3.5.${secretHex}`
    const listed = await invoke('GET', '/v3/mcp/servers', validAuth)
    assert.equal(listed.status, 200)
    const servers = listed.body.servers as Array<Record<string, unknown>>
    assert.equal(servers.length, 1)
    assert.equal(servers[0]!.slug, 'alpha-mcp')
    assert.equal(JSON.stringify(listed.body).includes('alpha-key-123'), false)
    assert.equal('headerKeys' in servers[0]!, false)

    // POST /v3/mcp/servers/alpha-mcp/call -> Master injects X-Secret and returns result
    seenHeaders.length = 0
    const called = await invoke('POST', '/v3/mcp/servers/alpha-mcp/call', validAuth, {
      tool: 'gnss_orbit',
      arguments: { sat: 'G01' },
    })
    assert.equal(called.status, 200)
    assert.equal(called.body.ok, true)
    assert.equal(seenHeaders[0]?.['X-Secret'], 'alpha-key-123')
  })

  test('zero-DDL encrypted queryParams: encrypts on authType=none, preserves/merges/clears on update, and masks views', async () => {
    const { pool, rows } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const seenUrls: string[] = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders, seenUrls),
      },
    })

    // 1. probePreview with queryParams injects onto URL while preserving existing non-secret params
    const preview = await svc.probePreview({
      url: 'https://mcp.map.qq.com/mcp?format=0',
      transport: 'streamable-http',
      authType: 'none',
      queryParams: { key: 'qq-preview-key-111' },
    })
    assert.equal(preview.ok, true)
    assert.equal(seenUrls[0], 'https://mcp.map.qq.com/mcp?format=0&key=qq-preview-key-111')
    seenUrls.length = 0
    seenHeaders.length = 0

    // 2. createServer with authType='none' + queryParams encrypts credentials and records query:key
    const secretKey = 'amap-secret-key-xyz-999'
    const created = await svc.createServer(301, {
      name: 'Tencent Map',
      slug: 'tencent-map',
      url: 'https://mcp.map.qq.com/mcp?format=0',
      transport: 'streamable-http',
      authType: 'none',
      queryParams: { key: secretKey },
      autoProbe: true,
    })

    const publicJson = JSON.stringify(created.server)
    assert.equal(publicJson.includes(secretKey), false)
    assert.equal(created.server.authType, 'none')
    assert.equal(created.server.hasCredentials, true)
    assert.deepEqual(created.server.headerKeys, [])
    assert.deepEqual(created.server.queryParamKeys, ['key'])
    assert.equal(created.server.url, 'https://mcp.map.qq.com/mcp?format=0')

    // Stored row uses AES-256-GCM ciphertext and query: prefix in credential_header_keys
    assert.equal(rows.length, 1)
    assert.ok(Buffer.isBuffer(rows[0]!.encrypted_credentials))
    assert.equal(rows[0]!.encrypted_credentials!.toString('utf8').includes(secretKey), false)
    assert.deepEqual(rows[0]!.credential_header_keys, ['query:key'])
    assert.equal(seenUrls[0], `https://mcp.map.qq.com/mcp?format=0&key=${secretKey}`)

    // 3. callTool decrypts queryParams even though auth_type === 'none'
    seenUrls.length = 0
    const callRes = await svc.callTool(301, 'tencent-map', 'gnss_time', {})
    assert.deepEqual(callRes.content, [{ type: 'text', text: 'ran:gnss_time' }])
    assert.equal(seenUrls[0], `https://mcp.map.qq.com/mcp?format=0&key=${secretKey}`)

    // 4. Updating non-credential fields (even with authType: 'none') preserves encrypted queryParams
    const renamed = await svc.updateServer(301, created.server.id, {
      name: 'Tencent Map v2',
      authType: 'none',
    })
    assert.equal(renamed.name, 'Tencent Map v2')
    assert.equal(renamed.hasCredentials, true)
    assert.deepEqual(renamed.queryParamKeys, ['key'])
    seenUrls.length = 0
    await svc.callTool(301, 'tencent-map', 'gnss_time', {})
    assert.equal(seenUrls[0], `https://mcp.map.qq.com/mcp?format=0&key=${secretKey}`)

    // 5. Rotating queryParams updates ciphertext and outbound URL
    const rotatedKey = 'amap-rotated-key-888'
    const rotated = await svc.updateServer(301, created.server.id, {
      queryParams: { key: rotatedKey },
    })
    assert.equal(rotated.hasCredentials, true)
    assert.deepEqual(rotated.queryParamKeys, ['key'])
    seenUrls.length = 0
    await svc.callTool(301, 'tencent-map', 'gnss_time', {})
    assert.equal(seenUrls[0], `https://mcp.map.qq.com/mcp?format=0&key=${rotatedKey}`)

    // 6. Setting queryParams: {} when authType === 'none' clears credentials
    const clearedByEmpty = await svc.updateServer(301, created.server.id, {
      queryParams: {},
    })
    assert.equal(clearedByEmpty.hasCredentials, false)
    assert.deepEqual(clearedByEmpty.queryParamKeys, [])
    assert.equal(rows[0]!.encrypted_credentials, null)

    // 7. Mixed bearer + queryParams: headerKeys excludes query: prefix, queryParamKeys sorted, partial updates merge
    const mixed = await svc.createServer(301, {
      name: 'Hybrid MCP',
      slug: 'hybrid-mcp',
      url: 'https://hybrid.example.com/mcp',
      authType: 'bearer',
      bearerToken: 'bearer-tok-1',
      queryParams: { z_key: 'vz-1', a_key: 'va-1' },
      autoProbe: false,
    })
    assert.deepEqual(mixed.server.headerKeys, ['Authorization'])
    assert.deepEqual(mixed.server.queryParamKeys, ['a_key', 'z_key'])
    assert.equal(mixed.server.hasCredentials, true)

    // Update only queryParams -> preserves bearerToken
    const mergedQuery = await svc.updateServer(301, mixed.server.id, {
      queryParams: { ak: 'baidu-ak-1' },
    })
    assert.deepEqual(mergedQuery.headerKeys, ['Authorization'])
    assert.deepEqual(mergedQuery.queryParamKeys, ['ak'])
    seenHeaders.length = 0
    seenUrls.length = 0
    await svc.callTool(301, 'hybrid-mcp', 'gnss_time', {})
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer bearer-tok-1')
    assert.equal(seenUrls[0], 'https://hybrid.example.com/mcp?ak=baidu-ak-1')

    // Update only bearerToken -> preserves queryParams
    const mergedBearer = await svc.updateServer(301, mixed.server.id, {
      bearerToken: 'bearer-tok-2',
    })
    assert.deepEqual(mergedBearer.headerKeys, ['Authorization'])
    assert.deepEqual(mergedBearer.queryParamKeys, ['ak'])
    seenHeaders.length = 0
    seenUrls.length = 0
    await svc.callTool(301, 'hybrid-mcp', 'gnss_time', {})
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer bearer-tok-2')
    assert.equal(seenUrls[0], 'https://hybrid.example.com/mcp?ak=baidu-ak-1')

    // Switching authType from bearer -> none without queryParams clears all credentials
    const switchedNone = await svc.updateServer(301, mixed.server.id, {
      authType: 'none',
    })
    assert.equal(switchedNone.authType, 'none')
    assert.equal(switchedNone.hasCredentials, false)
    assert.deepEqual(switchedNone.headerKeys, [])
    assert.deepEqual(switchedNone.queryParamKeys, [])

    // clearCredentials: true clears queryParams credentials
    await svc.updateServer(301, mixed.server.id, {
      queryParams: { ak: 'temp-ak' },
    })
    const clearedFlag = await svc.updateServer(301, mixed.server.id, {
      clearCredentials: true,
    })
    assert.equal(clearedFlag.hasCredentials, false)
    assert.deepEqual(clearedFlag.queryParamKeys, [])

    // Container view exposes zero credential keys
    const containerList = await svc.listEnabledForContainer(301)
    assert.equal(
      'queryParamKeys' in (containerList[0] as unknown as Record<string, unknown>),
      false,
    )
  })

  test('browser HTTP routes forward queryParams on create, probe-preview, and update and reject invalid shapes', async () => {
    const { pool } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const seenUrls: string[] = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders, seenUrls),
      },
    })

    const jwtSecret = 'test-jwt-secret-must-be-at-least-32-bytes-long!'
    const { token } = await signAccess({ sub: '404', role: 'user' }, jwtSecret)
    const dispatch = createRemoteMcpRouteDispatcher(svc)
    const deps = { jwtSecret } as unknown as CommercialHttpDeps
    const ctx = {} as RequestContext

    const invokeBrowser = async (
      method: string,
      url: string,
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const rawBody = body !== undefined ? JSON.stringify(body) : ''
      const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
      req.method = method
      req.url = url
      req.headers = {
        host: 'localhost',
        authorization: `Bearer ${token}`,
      }
      let status = 200
      let payload = ''
      const res = {
        setHeader() {},
        get statusCode() {
          return status
        },
        set statusCode(code: number) {
          status = code
        },
        end(chunk?: string | Buffer) {
          if (chunk) payload += chunk.toString()
        },
      } as unknown as ServerResponse

      await dispatch(req, res, ctx, deps)
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    // 1. POST /api/mcp/servers/probe-preview forwards queryParams
    const previewResp = await invokeBrowser('POST', '/api/mcp/servers/probe-preview', {
      url: 'https://mcp.amap.com/mcp',
      transport: 'streamable-http',
      authType: 'none',
      queryParams: { key: 'http-preview-key' },
    })
    assert.equal(previewResp.status, 200)
    assert.equal(seenUrls[0], 'https://mcp.amap.com/mcp?key=http-preview-key')

    // 2. POST /api/mcp/servers forwards queryParams
    seenUrls.length = 0
    const createResp = await invokeBrowser('POST', '/api/mcp/servers', {
      name: 'Amap Official',
      slug: 'amap-maps',
      url: 'https://mcp.amap.com/mcp',
      transport: 'streamable-http',
      authType: 'none',
      queryParams: { key: 'http-amap-secret' },
      autoProbe: true,
    })
    assert.equal(createResp.status, 201)
    const server = createResp.body.server as Record<string, unknown>
    assert.equal(server.hasCredentials, true)
    assert.deepEqual(server.headerKeys, [])
    assert.deepEqual(server.queryParamKeys, ['key'])
    assert.equal(JSON.stringify(createResp.body).includes('http-amap-secret'), false)
    assert.equal(seenUrls[0], 'https://mcp.amap.com/mcp?key=http-amap-secret')

    // 3. PATCH /api/mcp/servers/:id forwards queryParams (empty clears)
    const patchResp = await invokeBrowser('PATCH', `/api/mcp/servers/${String(server.id)}`, {
      queryParams: {},
    })
    assert.equal(patchResp.status, 200)
    const patchedServer = patchResp.body.server as Record<string, unknown>
    assert.equal(patchedServer.hasCredentials, false)
    assert.deepEqual(patchedServer.queryParamKeys, [])

    // 4. Invalid queryParams shape -> 400 BAD_REQUEST
    await assert.rejects(
      () =>
        invokeBrowser('POST', '/api/mcp/servers/probe-preview', {
          url: 'https://mcp.amap.com/mcp',
          queryParams: ['not-an-object'],
        }),
      (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'BAD_REQUEST',
    )
    await assert.rejects(
      () =>
        invokeBrowser('POST', '/api/mcp/servers/probe-preview', {
          url: 'https://mcp.amap.com/mcp',
          queryParams: { key: 12345 },
        }),
      (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'BAD_REQUEST',
    )
  })

  test('updateServer clears stale last_probe_error & tools and auto-probes when connection config changes', async () => {
    const { pool } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    let fetchCalls = 0
    const baseFetch = makeFakeMcpFetch(seenHeaders)
    const authAwareFetch = async (
      url: string,
      init: Record<string, unknown>,
    ): Promise<Response> => {
      fetchCalls += 1
      const headers = (init.headers ?? {}) as Record<string, string>
      if (headers.Authorization === 'Bearer bad-key-1') {
        return new Response('Unauthorized key 1', { status: 401 })
      }
      if (headers.Authorization === 'Bearer bad-key-2') {
        return new Response('Forbidden key 2', { status: 403 })
      }
      return baseFetch(url, init)
    }

    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: authAwareFetch,
      },
    })

    // 1. Create with bad key -> records lastProbeError, zero tools
    const created = await svc.createServer(505, {
      name: 'Bailian WebSearch',
      slug: 'bailian-websearch',
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
      authType: 'bearer',
      bearerToken: 'bad-key-1',
      autoProbe: true,
    })
    assert.ok(created.server.lastProbeError, 'bad key must record lastProbeError')
    assert.equal(created.server.toolCount, 0)

    // 2. Metadata-only update (name / enabled) does NOT clear error or hit upstream
    fetchCalls = 0
    const renamed = await svc.updateServer(505, created.server.id, {
      name: 'Bailian Search',
      enabled: true,
    })
    assert.equal(fetchCalls, 0)
    assert.equal(renamed.name, 'Bailian Search')
    assert.equal(renamed.lastProbeError, created.server.lastProbeError)

    // 3. Updating to a valid key clears old lastProbeError and auto-probes fresh tools
    fetchCalls = 0
    const fixed = await svc.updateServer(505, created.server.id, {
      bearerToken: 'valid-key-ok',
    })
    assert.ok(fetchCalls > 0, 'updating credentials must trigger auto-probe')
    assert.equal(fixed.lastProbeError, null)
    assert.equal(fixed.toolCount, 2)

    // 4. Updating to another bad key clears stale tools and records new probe error safely
    fetchCalls = 0
    const brokenAgain = await svc.updateServer(505, created.server.id, {
      bearerToken: 'bad-key-2',
    })
    assert.ok(fetchCalls > 0)
    assert.ok(brokenAgain.lastProbeError, 'failed re-probe must write new lastProbeError')
    assert.notEqual(brokenAgain.lastProbeError, created.server.lastProbeError)
    assert.equal(
      brokenAgain.toolCount,
      0,
      'stale tools snapshot must be cleared on credential change',
    )

    // 5. Explicit autoProbe: false still clears stale lastProbeError without probing upstream
    fetchCalls = 0
    const clearedWithoutProbe = await svc.updateServer(505, created.server.id, {
      bearerToken: 'valid-key-no-probe',
      autoProbe: false,
    })
    assert.equal(fetchCalls, 0)
    assert.equal(clearedWithoutProbe.lastProbeError, null)
    assert.equal(clearedWithoutProbe.toolCount, 0)
  })

  test('P1-3: probePreview supports optional serverId to reuse encrypted creds on edit while enforcing ownership and SSRF rules', async () => {
    const { pool } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const seenUrls: string[] = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders, seenUrls),
      },
    })

    const bearerSrv = await svc.createServer(606, {
      name: 'Saved Bearer MCP',
      url: 'https://bearer.example.com/mcp',
      authType: 'bearer',
      bearerToken: 'saved-secret-bearer-token',
      autoProbe: false,
    })

    const querySrv = await svc.createServer(606, {
      name: 'Saved Query MCP',
      url: 'https://query.example.com/mcp?format=0',
      authType: 'none',
      queryParams: { key: 'saved-secret-query-key' },
      autoProbe: false,
    })

    // 1. Reuse bearer credentials when probing a same-origin modified path without re-entering token
    seenHeaders.length = 0
    seenUrls.length = 0
    const bearerProbe = await svc.probePreview(
      {
        serverId: bearerSrv.server.id,
        url: 'https://bearer.example.com/mcp-v2',
        transport: 'streamable-http',
        authType: 'bearer',
      },
      606,
    )
    assert.equal(bearerProbe.ok, true)
    assert.equal(seenUrls[0], 'https://bearer.example.com/mcp-v2')
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer saved-secret-bearer-token')

    // 2. Reuse encrypted queryParams when probing without re-entering query key
    seenHeaders.length = 0
    seenUrls.length = 0
    const queryProbe = await svc.probePreview(
      {
        serverId: querySrv.server.id,
        url: 'https://query.example.com/sse?format=0',
        transport: 'streamable-http',
        authType: 'none',
      },
      606,
    )
    assert.equal(queryProbe.ok, true)
    assert.equal(seenUrls[0], 'https://query.example.com/sse?format=0&key=saved-secret-query-key')

    // 3. Cross-user isolation: another user cannot reuse user 606's serverId
    await assert.rejects(
      () =>
        svc.probePreview(
          {
            serverId: bearerSrv.server.id,
            url: 'https://bearer.example.com/mcp',
            authType: 'bearer',
          },
          707,
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'NOT_FOUND',
    )

    // 4. SSRF protection still rejects plain http:// or IP literal even with valid serverId
    await assert.rejects(
      () =>
        svc.probePreview(
          {
            serverId: bearerSrv.server.id,
            url: 'http://127.0.0.1:8080/mcp',
            authType: 'bearer',
          },
          606,
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )

    // 5. Browser HTTP POST /api/mcp/servers/probe-preview forwards serverId with authenticated user
    const jwtSecret = 'test-jwt-secret-must-be-at-least-32-bytes-long!'
    const { token } = await signAccess({ sub: '606', role: 'user' }, jwtSecret)
    const dispatch = createRemoteMcpRouteDispatcher(svc)
    const deps = { jwtSecret } as unknown as CommercialHttpDeps
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          serverId: bearerSrv.server.id,
          url: 'https://bearer.example.com/mcp-http-route',
          transport: 'streamable-http',
          authType: 'bearer',
        }),
      ),
    ]) as unknown as IncomingMessage
    req.method = 'POST'
    req.url = '/api/mcp/servers/probe-preview'
    req.headers = { host: 'localhost', authorization: `Bearer ${token}` }
    let status = 200
    let payload = ''
    const res = {
      setHeader() {},
      get statusCode() {
        return status
      },
      set statusCode(code: number) {
        status = code
      },
      end(chunk?: string | Buffer) {
        if (chunk) payload += chunk.toString()
      },
    } as unknown as ServerResponse
    seenHeaders.length = 0
    await dispatch(req, res, {} as RequestContext, deps)
    assert.equal(status, 200)
    assert.equal(JSON.parse(payload).ok, true)
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer saved-secret-bearer-token')
  })

  test('container internal proxy: POST /v3/mcp/servers/probe succeeds, enforces SSRF, and ignores serverId', async () => {
    const { pool } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const seenUrls: string[] = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: makeFakeMcpFetch(seenHeaders, seenUrls),
      },
    })

    // Seed a credentialed server to ensure container probe can NEVER reuse its stored credentials via serverId
    const secretSrv = await svc.createServer(88, {
      name: 'Private Secret MCP',
      url: 'https://private.example.com/mcp',
      authType: 'bearer',
      bearerToken: 'do-not-leak-via-container-probe',
      autoProbe: false,
    })

    const secretHex = 'c'.repeat(64)
    const secretHash = hashSecret(secretHex)
    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid === 'host-2' && boundIp === '172.30.0.20') {
          return {
            id: 9,
            user_id: 88,
            host_uuid: 'host-2',
            bound_ip: '172.30.0.20',
            secret_hash: secretHash,
          }
        }
        return null
      },
    }
    const handler = makeRemoteMcpInternalHandler({ identityRepo, service: svc })
    const validAuth = `Bearer oc-v3.9.${secretHex}`

    const invoke = async (
      method: string,
      url: string,
      authHeader?: string,
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const rawBody = body !== undefined ? JSON.stringify(body) : ''
      const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
      req.method = method
      req.url = url
      req.headers = authHeader ? { authorization: authHeader } : {}
      let status = 200
      let payload = ''
      const res = {
        setHeader() {},
        get statusCode() {
          return status
        },
        set statusCode(code: number) {
          status = code
        },
        end(chunk?: string | Buffer) {
          if (chunk) payload += chunk.toString()
        },
      } as unknown as ServerResponse
      await handler(req, res, { hostUuid: 'host-2', boundIp: '172.30.0.20' })
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    // 1. Missing auth -> 401
    const unauth = await invoke('POST', '/v3/mcp/servers/probe', undefined, {
      url: 'https://public.example.com/mcp',
    })
    assert.equal(unauth.status, 401)

    // 2. Public HTTPS MCP probe succeeds and returns tools list (even if serverId is passed, creds are NOT reused)
    seenHeaders.length = 0
    seenUrls.length = 0
    const probed = await invoke('POST', '/v3/mcp/servers/probe', validAuth, {
      url: 'https://public.example.com/mcp',
      transport: 'streamable-http',
      serverId: secretSrv.server.id,
    })
    assert.equal(probed.status, 200)
    assert.equal(probed.body.ok, true)
    const probe = probed.body.probe as Record<string, unknown>
    assert.equal(probe.protocolVersion, '2025-03-26')
    assert.deepEqual(probe.serverInfo, { name: 'demo-mcp' })
    assert.equal(Array.isArray(probe.tools), true)
    assert.equal((probe.tools as unknown[]).length, 2)
    assert.equal(typeof probe.latencyMs, 'number')
    assert.equal(seenUrls[0], 'https://public.example.com/mcp')
    assert.equal(seenHeaders[0]?.Authorization, undefined)

    // 3. SSRF guard still blocks non-https / loopback URL
    const blocked = await invoke('POST', '/v3/mcp/servers/probe', validAuth, {
      url: 'http://127.0.0.1:8080/mcp',
    })
    assert.equal(blocked.status, 403)
  })

  test('container internal proxy: POST /v3/mcp/servers mounts unauthenticated MCP and rolls back on probe failure', async () => {
    const { pool, rows } = makeMemoryPool()
    const seenHeaders: Array<Record<string, string>> = []
    const baseFetch = makeFakeMcpFetch(seenHeaders)
    const conditionalFetch = async (
      url: string,
      init: Record<string, unknown>,
    ): Promise<Response> => {
      if (url.includes('broken.example.com')) {
        return new Response('Not an MCP server', { status: 404 })
      }
      return baseFetch(url, init)
    }

    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: conditionalFetch,
      },
    })

    const secretHex = 'd'.repeat(64)
    const secretHash = hashSecret(secretHex)
    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid === 'host-3' && boundIp === '172.30.0.30') {
          return {
            id: 10,
            user_id: 99,
            host_uuid: 'host-3',
            bound_ip: '172.30.0.30',
            secret_hash: secretHash,
          }
        }
        return null
      },
    }
    const handler = makeRemoteMcpInternalHandler({ identityRepo, service: svc })
    const validAuth = `Bearer oc-v3.10.${secretHex}`

    const invoke = async (
      method: string,
      url: string,
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const rawBody = body !== undefined ? JSON.stringify(body) : ''
      const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
      req.method = method
      req.url = url
      req.headers = { authorization: validAuth }
      let status = 200
      let payload = ''
      const res = {
        setHeader() {},
        get statusCode() {
          return status
        },
        set statusCode(code: number) {
          status = code
        },
        end(chunk?: string | Buffer) {
          if (chunk) payload += chunk.toString()
        },
      } as unknown as ServerResponse
      await handler(req, res, { hostUuid: 'host-3', boundIp: '172.30.0.30' })
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    // 1. Successful unauthenticated mount auto-probes and returns safe summary
    const added = await invoke('POST', '/v3/mcp/servers', {
      name: 'Context7 Docs',
      slug: 'context7-docs',
      url: 'https://mcp.context7.example.com/mcp',
      transport: 'streamable-http',
    })
    assert.equal(added.status, 201)
    assert.equal(added.body.ok, true)
    const summary = added.body.server as Record<string, unknown>
    assert.equal(summary.slug, 'context7-docs')
    assert.equal(summary.name, 'Context7 Docs')
    assert.equal(summary.transport, 'streamable-http')
    assert.equal(summary.toolCount, 2)
    assert.equal(Array.isArray(summary.tools), true)
    // Must never expose internal credential metadata fields
    assert.equal('hasCredentials' in summary, false)
    assert.equal('headerKeys' in summary, false)
    assert.equal('queryParamKeys' in summary, false)
    assert.equal('authType' in summary, false)
    assert.equal('id' in summary, false)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.auth_type, 'none')
    assert.equal(rows[0]!.enabled, true)

    // Subsequent GET /v3/mcp/servers immediately exposes the newly mounted server
    const listed = await invoke('GET', '/v3/mcp/servers')
    assert.equal(listed.status, 200)
    assert.equal((listed.body.servers as Array<Record<string, unknown>>).length, 1)

    // 2. Failed probe automatically rolls back DB row and returns 502 (no zombie record)
    const failed = await invoke('POST', '/v3/mcp/servers', {
      name: 'Broken Endpoint',
      slug: 'broken-endpoint',
      url: 'https://broken.example.com/mcp',
    })
    assert.equal(failed.status, 502)
    assert.equal(rows.length, 1, 'failed probe must roll back inserted record')
    assert.equal(
      rows.some((r) => r.slug === 'broken-endpoint'),
      false,
    )
  })

  test('container internal proxy security red line: rejects bearerToken / headers / queryParams / non-none authType with 400', async () => {
    const { pool, rows } = makeMemoryPool()
    let fetchCalled = 0
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: {
        resolver: PUBLIC_DNS,
        fetchImpl: async () => {
          fetchCalled += 1
          throw new Error('upstream fetch must not be called when credentials are rejected')
        },
      },
    })

    const secretHex = 'e'.repeat(64)
    const secretHash = hashSecret(secretHex)
    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid === 'host-4' && boundIp === '172.30.0.40') {
          return {
            id: 11,
            user_id: 100,
            host_uuid: 'host-4',
            bound_ip: '172.30.0.40',
            secret_hash: secretHash,
          }
        }
        return null
      },
    }
    const handler = makeRemoteMcpInternalHandler({ identityRepo, service: svc })
    const validAuth = `Bearer oc-v3.11.${secretHex}`

    const post = async (
      url: string,
      body: Record<string, unknown>,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
      req.method = 'POST'
      req.url = url
      req.headers = { authorization: validAuth }
      let status = 200
      let payload = ''
      const res = {
        setHeader() {},
        get statusCode() {
          return status
        },
        set statusCode(code: number) {
          status = code
        },
        end(chunk?: string | Buffer) {
          if (chunk) payload += chunk.toString()
        },
      } as unknown as ServerResponse
      await handler(req, res, { hostUuid: 'host-4', boundIp: '172.30.0.40' })
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { bearerToken: 'sk-secret-123' },
      { headers: { Authorization: 'Bearer sk-123' } },
      { queryParams: { key: 'amap-key-123' } },
      { authType: 'bearer' },
      { authType: 'headers' },
    ]

    for (const extra of forbiddenPayloads) {
      const probeRes = await post('/v3/mcp/servers/probe', {
        url: 'https://secret.example.com/mcp',
        ...extra,
      })
      assert.equal(probeRes.status, 400, `probe must reject ${JSON.stringify(extra)}`)
      const probeErr = probeRes.body.error as { code?: string; message?: string }
      assert.equal(probeErr.code, 'BAD_REQUEST')
      assert.match(probeErr.message ?? '', /免鉴权公开 MCP/)
      assert.match(probeErr.message ?? '', /严禁在对话中传输密钥/)

      const addRes = await post('/v3/mcp/servers', {
        name: 'Secret MCP',
        url: 'https://secret.example.com/mcp',
        ...extra,
      })
      assert.equal(addRes.status, 400, `add must reject ${JSON.stringify(extra)}`)
      const addErr = addRes.body.error as { code?: string; message?: string }
      assert.equal(addErr.code, 'BAD_REQUEST')
      assert.match(addErr.message ?? '', /免鉴权公开 MCP/)
      assert.match(addErr.message ?? '', /严禁在对话中传输密钥/)
    }

    assert.equal(fetchCalled, 0, 'no outbound request may occur on rejected payloads')
    assert.equal(rows.length, 0, 'no DB record may be created on rejected payloads')
  })
})
