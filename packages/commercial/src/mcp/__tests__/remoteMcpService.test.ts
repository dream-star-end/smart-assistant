import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { type ContainerIdentityRepo, hashSecret } from '../../auth/containerIdentity.js'
import type { DnsResolver } from '../../connectors/outboundPolicy.js'
import { makeRemoteMcpInternalHandler } from '../http.js'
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
        row.updated_at = new Date()
        return { rows: [{ ...row }] as never, rowCount: 1 }
      }

      throw new Error(`Unhandled SQL in test fake: ${s}`)
    },
  }
  return { pool, rows }
}

function makeFakeMcpFetch(seenHeaders: Array<Record<string, string>>) {
  return async (_url: string, init: Record<string, unknown>): Promise<Response> => {
    const headers = (init.headers ?? {}) as Record<string, string>
    seenHeaders.push(headers)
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
})
