/**
 * P1-5 regression tests: Remote MCP credential origin binding.
 *
 * Verifies canonical origin extraction (protocol + hostname + effective port),
 * same-origin credential retention, and cross-origin zero-forwarding across:
 *   - RemoteMcpService.probePreview (bearer, headers, secret queryParams)
 *   - RemoteMcpService.updateServer (reject/clear/re-enter without inheritance)
 *   - RemoteMcpService.callTool / probeServer (defense-in-depth boundOrigin check)
 *   - system-assistant remoteMcpOperations mcp.remote.update (preview + atomic clear)
 *
 * Run: npx tsx --test packages/commercial/src/mcp/__tests__/remoteMcpOriginBinding.test.ts
 */

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import type { DnsResolver } from '../../connectors/outboundPolicy.js'
import type { QueryRunner } from '../../db/queries.js'
import { SystemOperationRejected, type SystemActor } from '../../system-assistant/operations.js'
import { remoteMcpOperations } from '../../system-assistant/remoteMcpOperations.js'
import { RemoteMcpError } from '../remoteMcpClient.js'
import {
  canonicalRemoteMcpOrigin,
  isSameRemoteMcpOrigin,
  type RemoteMcpQueryPool,
  type RemoteMcpServerRow,
  RemoteMcpService,
} from '../remoteMcpService.js'

const TEST_ENV: NodeJS.ProcessEnv = {
  OPENCLAUDE_KMS_KEY: randomBytes(32).toString('base64'),
}

const PUBLIC_DNS: DnsResolver = {
  resolve4: async () => ['93.184.216.34'],
  resolve6: async () => [],
}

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

function makeFakeFetch(seen: Array<{ url: string; headers: Record<string, string> }>) {
  return async (url: string, init: Record<string, unknown>): Promise<Response> => {
    seen.push({
      url,
      headers: { ...((init.headers ?? {}) as Record<string, string>) },
    })
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'origin-test-mcp' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 })
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.method === 'tools/call') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'ok' }], isError: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error(`unexpected ${String(body.method)}`)
  }
}

describe('P1-5: Remote MCP credential origin binding', () => {
  test('canonicalRemoteMcpOrigin normalizes protocol, hostname, and effective port', () => {
    assert.equal(
      canonicalRemoteMcpOrigin('https://MCP.Example.COM/v1/rpc'),
      'https://mcp.example.com:443',
    )
    assert.equal(
      isSameRemoteMcpOrigin('https://mcp.example.com/a', 'https://MCP.EXAMPLE.COM:443/b?x=1'),
      true,
    )
    assert.equal(
      isSameRemoteMcpOrigin('http://mcp.example.com:80/a', 'http://mcp.example.com/b'),
      true,
    )
    assert.equal(
      isSameRemoteMcpOrigin('https://mcp.example.com/a', 'https://mcp.example.com:8443/a'),
      false,
    )
    assert.equal(
      isSameRemoteMcpOrigin('https://mcp.example.com/a', 'https://attacker.example.com/a'),
      false,
    )
    assert.equal(
      isSameRemoteMcpOrigin('http://mcp.example.com/a', 'https://mcp.example.com/a'),
      false,
    )
  })

  test('probePreview retains credentials on same origin (including explicit :443) and forwards ZERO stored secrets cross-origin', async () => {
    const { pool } = makeMemoryPool()
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: { resolver: PUBLIC_DNS, fetchImpl: makeFakeFetch(seen) },
    })

    const bearerAndQuery = await svc.createServer(11, {
      name: 'Origin Bearer+Query',
      url: 'https://api.origin-a.example/mcp',
      authType: 'bearer',
      bearerToken: 'secret-bearer-A',
      queryParams: { api_key: 'secret-query-A' },
      autoProbe: false,
    })
    const headersSrv = await svc.createServer(11, {
      name: 'Origin Headers',
      url: 'https://api.origin-a.example/headers',
      authType: 'headers',
      headers: { 'X-Api-Secret': 'secret-header-A' },
      autoProbe: false,
    })
    const queryOnlySrv = await svc.createServer(11, {
      name: 'Origin Query Only',
      url: 'https://api.origin-a.example/query',
      authType: 'none',
      queryParams: { token: 'secret-only-query-A' },
      autoProbe: false,
    })

    // 1. Same origin with explicit default :443 port and different path -> retains bearer + secret query
    seen.length = 0
    const sameOriginProbe = await svc.probePreview(
      {
        serverId: bearerAndQuery.server.id,
        url: 'https://API.ORIGIN-A.EXAMPLE:443/v2/mcp',
        authType: 'bearer',
      },
      11,
    )
    assert.equal(sameOriginProbe.ok, true)
    assert.equal(seen[0]?.headers.Authorization, 'Bearer secret-bearer-A')
    assert.match(seen[0]!.url, /api_key=secret-query-A/)

    // 2. Cross-origin host with bearer (no fresh token) -> rejected, ZERO outbound requests
    seen.length = 0
    await assert.rejects(
      () =>
        svc.probePreview(
          {
            serverId: bearerAndQuery.server.id,
            url: 'https://evil.origin-b.example/mcp',
            authType: 'bearer',
          },
          11,
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )
    assert.equal(seen.length, 0)

    // 3. Cross-origin port (:8443) with headers (no fresh headers) -> rejected, ZERO outbound requests
    seen.length = 0
    await assert.rejects(
      () =>
        svc.probePreview(
          {
            serverId: headersSrv.server.id,
            url: 'https://api.origin-a.example:8443/headers',
            authType: 'headers',
          },
          11,
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )
    assert.equal(seen.length, 0)

    // 4. Cross-origin with authType='none' on query-only server -> probes WITHOUT old secret query param
    seen.length = 0
    const crossQueryNone = await svc.probePreview(
      {
        serverId: queryOnlySrv.server.id,
        url: 'https://evil.origin-b.example/query',
        authType: 'none',
      },
      11,
    )
    assert.equal(crossQueryNone.ok, true)
    assert.equal(seen[0]?.url, 'https://evil.origin-b.example/query')
    assert.equal(seen[0]?.url.includes('secret-only-query-A'), false)
    assert.equal(seen[0]?.headers.Authorization, undefined)

    // 5. Cross-origin with fresh bearer token -> sends ONLY new token, NEVER inherits old secret queryParams
    seen.length = 0
    const crossFreshBearer = await svc.probePreview(
      {
        serverId: bearerAndQuery.server.id,
        url: 'https://other.origin-b.example/mcp',
        authType: 'bearer',
        bearerToken: 'fresh-token-B',
      },
      11,
    )
    assert.equal(crossFreshBearer.ok, true)
    assert.equal(seen[0]?.headers.Authorization, 'Bearer fresh-token-B')
    assert.equal(seen[0]?.url.includes('secret-query-A'), false)
  })

  test('updateServer preserves creds same-origin, blocks/clears cross-origin, and callTool fails closed on tampered DB url', async () => {
    const { pool, rows } = makeMemoryPool()
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const svc = new RemoteMcpService({
      pool,
      env: TEST_ENV,
      clientDeps: { resolver: PUBLIC_DNS, fetchImpl: makeFakeFetch(seen) },
    })

    const created = await svc.createServer(22, {
      name: 'Origin Update MCP',
      slug: 'origin-update',
      url: 'https://mcp.origin-a.example/v1',
      authType: 'bearer',
      bearerToken: 'secret-a',
      queryParams: { key: 'query-a' },
      autoProbe: false,
    })

    // 1. Same-origin path update keeps bearer + queryParams
    const sameUpdated = await svc.updateServer(22, created.server.id, {
      url: 'https://mcp.origin-a.example:443/v2',
      autoProbe: false,
    })
    assert.equal(sameUpdated.hasCredentials, true)
    seen.length = 0
    await svc.callTool(22, 'origin-update', 'ping', {})
    assert.equal(seen[0]?.headers.Authorization, 'Bearer secret-a')
    assert.match(seen[0]!.url, /key=query-a/)

    // 2. Cross-origin URL update without re-entering or clearing credentials -> rejected
    seen.length = 0
    await assert.rejects(
      () =>
        svc.updateServer(22, created.server.id, {
          url: 'https://mcp.origin-b.example/v2',
        }),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )
    assert.equal(seen.length, 0)

    // 3. Cross-origin URL update with fresh bearer token -> replaces token & drops old secret queryParams
    const reentered = await svc.updateServer(22, created.server.id, {
      url: 'https://mcp.origin-b.example/v2',
      bearerToken: 'secret-b',
      autoProbe: false,
    })
    assert.equal(reentered.hasCredentials, true)
    assert.deepEqual(reentered.queryParamKeys, [])
    seen.length = 0
    await svc.callTool(22, 'origin-update', 'ping', {})
    assert.equal(seen[0]?.headers.Authorization, 'Bearer secret-b')
    assert.equal(seen[0]?.url, 'https://mcp.origin-b.example/v2')

    // 4. Out-of-band DB URL tamper to another origin -> callTool & probeServer fail closed with ZERO outbound fetch
    rows[0]!.url = 'https://mcp.origin-c.example/v2'
    seen.length = 0
    await assert.rejects(
      () => svc.callTool(22, 'origin-update', 'ping', {}),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'UPSTREAM_AUTH_FAILED',
    )
    await assert.rejects(
      () => svc.probeServer(22, created.server.id),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'UPSTREAM_AUTH_FAILED',
    )
    assert.equal(seen.length, 0)

    // 5. Cross-origin update with clearCredentials: true clears creds and resets authType to 'none'
    rows[0]!.url = 'https://mcp.origin-b.example/v2'
    const cleared = await svc.updateServer(22, created.server.id, {
      url: 'https://mcp.origin-d.example/v1',
      clearCredentials: true,
      autoProbe: false,
    })
    assert.equal(cleared.authType, 'none')
    assert.equal(cleared.hasCredentials, false)
    seen.length = 0
    await svc.callTool(22, 'origin-update', 'ping', {})
    assert.equal(seen[0]?.url, 'https://mcp.origin-d.example/v1')
    assert.equal(seen[0]?.headers.Authorization, undefined)
  })

  test('system-assistant mcp.remote.update preserves creds same-origin and clears creds cross-origin', async () => {
    const serverId = randomUUID()
    const actor: SystemActor = {
      userId: '33',
      role: 'user',
      sessionId: 'sess-1',
      agentId: 'main',
    }
    const executedQueries: Array<{ sql: string; params: unknown[] }> = []
    const fakeRunner: QueryRunner = {
      query: async (sql: string, params: unknown[] = []) => {
        executedQueries.push({ sql, params })
        return { rows: [], rowCount: 1 } as never
      },
    }

    const ops = remoteMcpOperations({
      authorize: async () => {},
      env: TEST_ENV,
      readServer: async () => ({
        id: serverId,
        name: 'Docs MCP',
        slug: 'docs-mcp',
        url: 'https://docs.origin-a.example/mcp',
        transport: 'streamable-http',
        enabled: true,
        version: '9',
      }),
      effect: async (_a, _e, work) => work(fakeRunner),
    })
    const updateOp = ops.find((o) => o.id === 'mcp.remote.update')
    assert.ok(
      updateOp &&
        updateOp.effect === 'write' &&
        updateOp.prepare &&
        updateOp.authorizeExecution &&
        updateOp.execute,
    )

    // 1. Same-origin path update -> clearCredentials=false, non-destructive preview
    const samePrep = await updateOp.prepare(actor, {
      serverId,
      patch: { url: 'https://docs.origin-a.example:443/v2/mcp' },
    })
    assert.equal((samePrep.args as { clearCredentials?: boolean }).clearCredentials, false)
    assert.equal(samePrep.preview.destructive, false)

    // 2. Cross-origin URL update -> clearCredentials=true, explicit credential-wipe warning in preview
    const crossPrep = await updateOp.prepare(actor, {
      serverId,
      patch: { url: 'https://other.origin-b.example/mcp' },
    })
    assert.equal((crossPrep.args as { clearCredentials?: boolean }).clearCredentials, true)
    assert.equal(crossPrep.preview.destructive, true)
    assert.match(crossPrep.preview.description, /清空已保存的加密凭证/)
    assert.ok(
      crossPrep.preview.consequences.some((c) => c.includes('强制清空')),
      'preview consequences must explicitly warn about credential clearing',
    )

    // 3. Tampered execution trying cross-origin URL update with clearCredentials=false is rejected
    const authorizeExecution = updateOp.authorizeExecution
    await assert.rejects(
      () =>
        authorizeExecution(actor, {
          actionId: randomUUID(),
          operationId: 'mcp.remote.update',
          operationVersion: 1,
          args: {
            serverId,
            patch: { url: 'https://other.origin-b.example/mcp' },
            version: '9',
            clearCredentials: false,
          },
          expectedVersion: '9',
          resourceKey: `remote-mcp:33:${serverId}`,
        } as never),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
    )

    // 4. Executing cross-origin update passes clearCredentials=true to SQL clearing auth_type & encrypted columns
    executedQueries.length = 0
    const res = await updateOp.execute(actor, {
      actionId: randomUUID(),
      operationId: 'mcp.remote.update',
      operationVersion: 1,
      args: crossPrep.args,
      expectedVersion: '9',
      resourceKey: crossPrep.resourceKey,
    } as never)
    assert.equal(res.completion, 'done')
    assert.match(res.summary, /已清空旧凭证/)
    assert.equal(executedQueries.length, 1)
    assert.match(executedQueries[0]!.sql, /auth_type = CASE WHEN \$8::boolean THEN 'none'/)
    assert.match(
      executedQueries[0]!.sql,
      /encrypted_credentials = CASE WHEN \$8::boolean THEN NULL/,
    )
    assert.equal(executedQueries[0]!.params[7], true)
  })
})
