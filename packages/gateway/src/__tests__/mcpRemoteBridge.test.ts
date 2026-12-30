/**
 * Container-side Remote MCP Bridge unit + end-to-end stdio integration tests.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/mcpRemoteBridge.test.ts
 */
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { buildCodexLaunchOverrides } from '../codexLaunchOverrides.js'
import { cleanupAntigravityLaunch, projectAntigravityPlatform } from '../engine/antigravityPlatform.js'
import { projectGrokPlatform } from '../engine/grokPlatform.js'
import { cleanupZcodePlatformArtifacts, createZcodePlatformArtifacts } from '../engine/zcodePlatform.js'
import {
  buildExposedRemoteMcpToolName,
  compileRemoteMcpToolCatalog,
  createRemoteMcpBridge,
  normalizeRemoteMcpInputSchema,
} from '../mcpRemoteBridgeCore.js'
import {
  OPENCLAUDE_REMOTE_MCP_CODEX_ID,
  OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC,
  OPENCLAUDE_REMOTE_MCP_SERVER_ID,
  buildRemoteMcpBridgeEnv,
  hasRemoteMcpBridgeEndpoint,
  resolveMcpRemoteBridgeLaunch,
} from '../mcpRemoteBridgeEntry.js'
import {
  CONNECTOR_NO_MASTER_BASE,
  CONNECTOR_RPC_HTTP,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
} from '../ocConnectorsClient.js'
import {
  type ContainerRemoteMcpServer,
  RemoteMcpProxyError,
} from '../ocRemoteMcpClient.js'

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) Reflect.deleteProperty(process.env, key)
  else process.env[key] = prev
}

describe('Remote MCP tool catalog compilation & namespacing', () => {
  test('namespaces tools under <slug>__<tool>, enforces <=48 ASCII chars, and disambiguates collisions', () => {
    const servers: ContainerRemoteMcpServer[] = [
      {
        slug: 'amap-maps',
        name: '高德地图',
        transport: 'streamable-http',
        lastProbedAt: '2026-12-05T00:00:00.000Z',
        tools: [
          {
            name: 'maps_geo',
            description: '将详细的结构化地址转换为经纬度坐标',
            inputSchema: {
              type: 'object',
              properties: { address: { type: 'string' }, city: { type: 'string' } },
              required: ['address'],
            },
          },
          {
            name: 'very_long_tool_name_that_definitely_exceeds_the_forty_eight_character_limit_in_agents',
            description: 'Long tool',
          },
        ],
      },
      // Two servers/tools that would collide after sanitization: foo-bar + a.b vs foo-bar + a/b
      {
        slug: 'foo-bar',
        name: 'Foo Bar',
        transport: 'sse',
        lastProbedAt: null,
        tools: [
          { name: 'search.v1', description: 'Search dot' },
          { name: 'search/v1', description: 'Search slash' },
        ],
      },
      // Malformed server/tools should be skipped without breaking others
      {
        slug: '',
        name: 'Broken',
        transport: 'sse',
        lastProbedAt: null,
        tools: [{ name: 'ignored', description: 'nope' }],
      },
    ]

    const catalog = compileRemoteMcpToolCatalog(servers)
    assert.equal(catalog.tools.length, 4)
    assert.equal(catalog.serverCount, 2)

    const geoTool = catalog.tools.find((t) => t.name === 'amap-maps__maps_geo')
    assert.ok(geoTool)
    assert.match(geoTool.description ?? '', /^\[高德地图 \(amap-maps\)\]/)
    assert.deepEqual(geoTool.inputSchema, {
      type: 'object',
      properties: { address: { type: 'string' }, city: { type: 'string' } },
      required: ['address'],
    })

    // All names obey safe ASCII + <=48 char limit and are unique
    const seen = new Set<string>()
    for (const tool of catalog.tools) {
      assert.match(tool.name, /^[A-Za-z0-9_-]{1,48}$/)
      assert.equal(seen.has(tool.name), false, `duplicate exposed name ${tool.name}`)
      seen.add(tool.name)
    }

    // Both colliding foo-bar tools are preserved and route to distinct raw tool names
    const fooRoutes = [...catalog.routes.values()].filter((r) => r.slug === 'foo-bar')
    assert.equal(fooRoutes.length, 2)
    assert.deepEqual(
      fooRoutes.map((r) => r.rawToolName).sort(),
      ['search.v1', 'search/v1'],
    )
  })

  test('normalizeRemoteMcpInputSchema repairs missing/invalid schemas and preserves valid constraints', () => {
    assert.deepEqual(normalizeRemoteMcpInputSchema(undefined), { type: 'object', properties: {} })
    assert.deepEqual(normalizeRemoteMcpInputSchema(['invalid']), { type: 'object', properties: {} })
    assert.deepEqual(
      normalizeRemoteMcpInputSchema({
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
        additionalProperties: false,
      }),
      {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
        additionalProperties: false,
      },
    )
  })

  test('buildExposedRemoteMcpToolName is deterministic across calls', () => {
    const a = buildExposedRemoteMcpToolName('bailian-websearch', 'bailian_web_search_with_very_long_suffix_name')
    const b = buildExposedRemoteMcpToolName('bailian-websearch', 'bailian_web_search_with_very_long_suffix_name')
    assert.equal(a, b)
    assert.ok(a.length <= 48)
  })
})

describe('Remote MCP bridge controller — degradation, circuit breaker & isolation', () => {
  test('calls have return time inside the engine window, without lengthening list discovery', async () => {
    assert.equal(OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC, 120)
    for (const override of [undefined, '41000']) {
      const deadlines: Array<number | undefined> = []
      const bridge = createRemoteMcpBridge({
        env: { OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS: override },
        listServers: async opts => {
          deadlines.push(opts.timeoutMs)
          return [{
            name: 'Demo', slug: 'demo', transport: 'streamable-http', lastProbedAt: null,
            tools: [{ name: 'echo', description: 'Echo' }],
          }]
        },
        callTool: async (_slug, _tool, _args, opts) => {
          deadlines.push(opts.timeoutMs)
          return { content: [{ type: 'text', text: 'ok' }] }
        },
      })
      await bridge.listTools()
      await bridge.callTool('demo__echo', {})
      assert.deepEqual(deadlines, [10_000, override ? 41_000 : 105_000])
    }
  })

  test('zero-config environment degrades silently to empty tools list with zero errors', async () => {
    const bridge = createRemoteMcpBridge({
      env: {},
      listServers: async () => {
        throw new ConnectorError(CONNECTOR_NO_MASTER_BASE)
      },
    })
    const listed = await bridge.listTools()
    assert.deepEqual(listed.tools, [])

    const called = await bridge.callTool('amap-maps__maps_geo', { address: 'Beijing' })
    assert.equal(called.isError, true)
    assert.match(String(called.content[0]?.text ?? ''), /未找到已启用的 Remote MCP 工具/)
  })

  test('per-server circuit breaker isolates one failing server without degrading healthy servers', async () => {
    let nowMs = 1_000_000
    let brokenCalls = 0
    let healthyCalls = 0

    const servers: ContainerRemoteMcpServer[] = [
      {
        slug: 'broken-mcp',
        name: '异常插件',
        transport: 'streamable-http',
        lastProbedAt: '2026-12-05T00:00:00.000Z',
        tools: [{ name: 'search', description: 'Broken search' }],
      },
      {
        slug: 'amap-maps',
        name: '高德地图',
        transport: 'streamable-http',
        lastProbedAt: '2026-12-05T00:00:00.000Z',
        tools: [{ name: 'maps_geo', description: 'Geocode' }],
      },
    ]

    const bridge = createRemoteMcpBridge({
      env: { OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.9.super-secret-token-never-leak' },
      clock: () => nowMs,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 30_000,
      listServers: async () => servers,
      callTool: async (slug, tool) => {
        if (slug === 'broken-mcp') {
          brokenCalls += 1
          if (brokenCalls <= 3) {
            throw new RemoteMcpProxyError(CONNECTOR_RPC_HTTP, '504 UPSTREAM_TIMEOUT', {
              httpStatus: 504,
              remoteCode: 'UPSTREAM_TIMEOUT',
              remoteMessage: 'upstream timed out',
            })
          }
          return { content: [{ type: 'text', text: `recovered:${tool}` }] }
        }
        healthyCalls += 1
        return { content: [{ type: 'text', text: `healthy:${slug}:${tool}` }] }
      },
    })

    const listed = await bridge.listTools()
    assert.equal(listed.tools.length, 2)

    // Fail broken-mcp 3 times -> trips circuit breaker
    for (let i = 0; i < 3; i++) {
      const res = await bridge.callTool('broken-mcp__search', { q: 'test' })
      assert.equal(res.isError, true)
      assert.match(String(res.content[0]?.text ?? ''), /超时/)
    }
    assert.equal(brokenCalls, 3)
    assert.equal(bridge.getCircuitState('broken-mcp').state, 'open')
    assert.equal(bridge.getCircuitState('amap-maps').state, 'closed')

    // 4th call to broken-mcp fails fast WITHOUT calling Master/upstream
    const fastFail = await bridge.callTool('broken-mcp__search', { q: 'test' })
    assert.equal(fastFail.isError, true)
    assert.match(String(fastFail.content[0]?.text ?? ''), /熔断保护/)
    assert.equal(brokenCalls, 3, 'open breaker must fail fast without hitting upstream')

    // Meanwhile healthy server continues succeeding unimpeded!
    const okRes = await bridge.callTool('amap-maps__maps_geo', { address: '故宫' })
    assert.equal(okRes.isError, undefined)
    assert.equal(okRes.content[0]?.text, 'healthy:amap-maps:maps_geo')
    assert.equal(healthyCalls, 1)

    // Advance past cooldown -> half-open probe succeeds -> circuit closes!
    nowMs += 31_000
    assert.equal(bridge.getCircuitState('broken-mcp').state, 'half-open')
    const recovered = await bridge.callTool('broken-mcp__search', { q: 'after-cooldown' })
    assert.equal(recovered.isError, undefined)
    assert.equal(recovered.content[0]?.text, 'recovered:search')
    assert.equal(bridge.getCircuitState('broken-mcp').state, 'closed')
  })

  test('redacts container bearer token and translates Master error codes into actionable text', async () => {
    const token = 'oc-v3.7.token-value-must-never-leak-123456'
    const bridge = createRemoteMcpBridge({
      env: { OPENCLAUDE_V3_CONTAINER_TOKEN: token },
      listServers: async () => [
        {
          slug: 'bocha-search',
          name: '博查搜索',
          transport: 'streamable-http',
          lastProbedAt: null,
          tools: [{ name: 'web_search', description: 'Search' }],
        },
      ],
      callTool: async () => {
        throw new RemoteMcpProxyError(CONNECTOR_RPC_HTTP, '502 UPSTREAM_AUTH_FAILED', {
          httpStatus: 502,
          remoteCode: 'UPSTREAM_AUTH_FAILED',
          remoteMessage: `rejected key near ${token}`,
        })
      },
    })
    await bridge.listTools()
    const res = await bridge.callTool('bocha-search__web_search', { query: 'news' })
    assert.equal(res.isError, true)
    const text = String(res.content[0]?.text ?? '')
    assert.match(text, /鉴权失败/)
    assert.equal(text.includes(token), false, 'container token must be redacted from tool error')
  })

  test('uses LKG stale catalog during transient Master list outage and refreshes when Master recovers', async () => {
    let nowMs = 10_000
    let listFails = false
    let serverList: ContainerRemoteMcpServer[] = [
      {
        slug: 'amap-maps',
        name: '高德地图',
        transport: 'streamable-http',
        lastProbedAt: null,
        tools: [{ name: 'maps_geo', description: 'Geocode' }],
      },
    ]
    let catalogChangeCount = 0

    const bridge = createRemoteMcpBridge({
      clock: () => nowMs,
      listCacheTtlMs: 5_000,
      staleLkgMaxMs: 60_000,
      onCatalogChanged: () => {
        catalogChangeCount += 1
      },
      listServers: async () => {
        if (listFails) throw new RemoteMcpProxyError(CONNECTOR_RPC_TIMEOUT)
        return serverList
      },
    })

    assert.equal((await bridge.listTools()).tools.length, 1)

    // Master temporarily times out after TTL -> serves LKG snapshot
    nowMs += 6_000
    listFails = true
    assert.equal((await bridge.listTools()).tools.length, 1)

    // Master recovers with an added server -> picks up dynamically & notifies change
    listFails = false
    serverList = [
      ...serverList,
      {
        slug: 'bocha-search',
        name: '博查搜索',
        transport: 'streamable-http',
        lastProbedAt: null,
        tools: [{ name: 'web_search', description: 'Search web' }],
      },
    ]
    nowMs += 6_000
    const updated = await bridge.listTools()
    assert.equal(updated.tools.length, 2)
    assert.equal(catalogChangeCount, 1)
  })
})

describe('Remote MCP bridge launcher & container engine injection', () => {
  test('buildRemoteMcpBridgeEnv never copies raw container token into config/argv env', () => {
    const env = buildRemoteMcpBridgeEnv({
      openclaudeHome: '/home/agent/.openclaude',
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://172.30.0.1:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.secret-literal-forbidden',
        OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: '/run/oc/token',
      },
    })
    assert.equal(env.OPENCLAUDE_HOME, '/home/agent/.openclaude')
    assert.equal(env.OPENCLAUDE_V3_MASTER_BASE_URL, 'http://172.30.0.1:18791')
    assert.equal(env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE, '/run/oc/token')
    assert.equal('OPENCLAUDE_V3_CONTAINER_TOKEN' in env, false)
    assert.equal(JSON.stringify(env).includes('secret-literal-forbidden'), false)
  })

  test('resolveMcpRemoteBridgeLaunch resolves dev source entry and respects disabled flag', () => {
    const launch = resolveMcpRemoteBridgeLaunch(undefined, {
      fallback: 'npx-tsx',
      nodeBin: '/nonexistent-node-bin',
    })
    assert.ok(launch)
    assert.equal(launch.precompiled, false)
    assert.equal(launch.command, 'npx')
    assert.equal(launch.args[0], 'tsx')
    assert.ok(launch.args[1]!.endsWith('mcpRemoteBridgeServer.ts'))

    assert.equal(
      hasRemoteMcpBridgeEndpoint({
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.1.tok',
        OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED: '1',
      }),
      false,
    )
  })

  test('container engines register openclaude-remote-mcp when container-auth.json exists, without leaking tokens, and omit on readOnly', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'oc-remote-mcp-engines-'))
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'oc-remote-mcp-codex-'))
    const prevHome = process.env.OPENCLAUDE_HOME
    const prevMaster = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const prevTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    process.env.OPENCLAUDE_HOME = home
    Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')

    const secretToken = 'oc-v3.42.container-secret-must-stay-in-file'
    writeFileSync(
      path.join(home, 'container-auth.json'),
      JSON.stringify({ masterBaseUrl: 'http://127.0.0.1:18791', containerToken: secretToken }),
      { mode: 0o600 },
    )

    try {
      // 1. Codex
      const codexNormal = await buildCodexLaunchOverrides({
        agentId: 'main',
        sessionDir,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        openclaudeHome: home,
      })
      assert.ok(
        codexNormal.argvOverrides.some((a) =>
          a.startsWith(`mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.command=`),
        ),
        'Codex normal turn must register openclaude_remote_mcp',
      )
      assert.equal(
        codexNormal.argvOverrides.some((a) => a.includes(secretToken)),
        false,
        'Codex argvOverrides must NEVER include container token literal',
      )

      const codexReadOnly = await buildCodexLaunchOverrides({
        agentId: 'main',
        sessionDir,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        openclaudeHome: home,
        readOnly: true,
      })
      assert.equal(
        codexReadOnly.argvOverrides.some((a) =>
          a.startsWith(`mcp_servers.${OPENCLAUDE_REMOTE_MCP_CODEX_ID}.`),
        ),
        false,
        'Codex readOnly turn must omit openclaude_remote_mcp',
      )

      // 2. Antigravity
      const agy = projectAntigravityPlatform({
        credential: { accessToken: 'tok', accessTokenExpiresAt: '2026-12-31T00:00:00Z' },
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:remote-mcp-test',
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        delegationDepth: 0,
        hostBin: null,
      })
      try {
        const mcpCfgRaw = readFileSync(
          path.join(agy.launchHome, '.gemini', 'config', 'mcp_config.json'),
          'utf8',
        )
        const mcpCfg = JSON.parse(mcpCfgRaw) as { mcpServers: Record<string, unknown> }
        assert.ok(mcpCfg.mcpServers[OPENCLAUDE_REMOTE_MCP_SERVER_ID])
        assert.equal(mcpCfgRaw.includes(secretToken), false)
      } finally {
        cleanupAntigravityLaunch(agy)
      }

      // 3. Grok
      const grok = projectGrokPlatform({
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:remote-mcp-grok',
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        delegationDepth: 0,
      })
      const grokToml = readFileSync(path.join(grok.launchHome, 'config.toml'), 'utf8')
      assert.match(grokToml, /\[mcp_servers\."openclaude-remote-mcp"\]/)
      assert.equal(grokToml.includes(secretToken), false)

      // 4. Zcode
      const zcode = createZcodePlatformArtifacts({
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:remote-mcp-zcode',
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        delegationDepth: 0,
      })
      try {
        const zRaw = readFileSync(zcode.platformConfigFile!, 'utf8')
        const zCfg = JSON.parse(zRaw) as { mcp: { servers: Record<string, unknown> } }
        assert.ok(zCfg.mcp.servers[OPENCLAUDE_REMOTE_MCP_CODEX_ID])
        assert.equal(zRaw.includes(secretToken), false)
      } finally {
        cleanupZcodePlatformArtifacts(zcode)
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(sessionDir, { recursive: true, force: true })
      restoreEnv('OPENCLAUDE_HOME', prevHome)
      restoreEnv('OPENCLAUDE_V3_MASTER_BASE_URL', prevMaster)
      restoreEnv('OPENCLAUDE_V3_CONTAINER_TOKEN', prevTok)
    }
  })
})

describe('End-to-end stdio MCP bridge <-> mock Master /v3/mcp/* integration', () => {
  test('dynamically lists tools, proxies tool calls with credential isolation, isolates upstream failure, and picks up newly enabled servers without restart', async () => {
    const containerToken = 'oc-v3.88.e2e-container-bearer-token-abcdef'
    const masterSecretApiKey = 'amap-kms-decrypted-secret-key-never-enters-container'
    const seenAuthHeaders: string[] = []
    const seenCalls: Array<{ slug: string; tool: string; args: Record<string, unknown> }> = []
    let includeDynamicServer = false

    const masterServer = createHttpServer((req, res) => {
      const auth = String(req.headers.authorization ?? '')
      seenAuthHeaders.push(auth)
      if (auth !== `Bearer ${containerToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'bad container token' } }))
        return
      }

      if (req.method === 'GET' && req.url === '/v3/mcp/servers') {
        const servers: ContainerRemoteMcpServer[] = [
          {
            slug: 'amap-maps',
            name: '高德地图',
            transport: 'streamable-http',
            lastProbedAt: '2026-12-05T00:00:00.000Z',
            tools: [
              {
                name: 'maps_geo',
                description: '地址解析经纬度',
                inputSchema: {
                  type: 'object',
                  properties: { address: { type: 'string' } },
                  required: ['address'],
                },
              },
            ],
          },
          {
            slug: 'flaky-custom',
            name: '故障服务',
            transport: 'sse',
            lastProbedAt: '2026-12-05T00:00:00.000Z',
            tools: [{ name: 'ping', description: 'Always fails upstream' }],
          },
        ]
        if (includeDynamicServer) {
          servers.push({
            slug: 'bocha-search',
            name: '博查搜索',
            transport: 'streamable-http',
            lastProbedAt: '2026-12-05T00:01:00.000Z',
            tools: [{ name: 'web_search', description: '实时联网搜索' }],
          })
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ servers }))
        return
      }

      const callMatch = /^\/v3\/mcp\/servers\/([^/]+)\/call$/.exec(req.url ?? '')
      if (req.method === 'POST' && callMatch) {
        const slug = decodeURIComponent(callMatch[1]!)
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            tool: string
            arguments: Record<string, unknown>
          }
          seenCalls.push({ slug, tool: body.tool, args: body.arguments })
          if (slug === 'flaky-custom') {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { code: 'UPSTREAM_ERROR', message: 'flaky upstream 500' },
              }),
            )
            return
          }
          // Master internally uses masterSecretApiKey to call upstream; never returns it to container
          assert.ok(masterSecretApiKey.length > 0)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      slug,
                      tool: body.tool,
                      location: '116.397428,39.90923',
                      address: body.arguments.address ?? '',
                    }),
                  },
                ],
                isError: false,
              },
            }),
          )
        })
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
    })

    await new Promise<void>((resolveListen) => masterServer.listen(0, '127.0.0.1', resolveListen))
    const addr = masterServer.address() as AddressInfo
    const masterBaseUrl = `http://127.0.0.1:${addr.port}`

    const home = mkdtempSync(path.join(tmpdir(), 'oc-e2e-remote-mcp-'))
    writeFileSync(
      path.join(home, 'container-auth.json'),
      JSON.stringify({ masterBaseUrl, containerToken }),
      { mode: 0o600 },
    )

    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const serverEntry = path.resolve(process.cwd(), 'packages/gateway/src/mcpRemoteBridgeServer.ts')

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, serverEntry],
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: home,
        OPENCLAUDE_HOME: home,
        OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS: '1',
      },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'test-agent-client', version: '1.0.0' })

    try {
      await client.connect(transport)

      // 1. Dynamic tools/list exposes both enabled servers
      const listed1 = await client.listTools()
      const names1 = listed1.tools.map((t) => t.name).sort()
      assert.deepEqual(names1, ['amap-maps__maps_geo', 'flaky-custom__ping'])
      const geo = listed1.tools.find((t) => t.name === 'amap-maps__maps_geo')
      assert.deepEqual(geo?.inputSchema, {
        type: 'object',
        properties: { address: { type: 'string' } },
        required: ['address'],
      })

      // 2. Call healthy tool -> forwarded to Master with container bearer only, zero secret leaked
      const geoResult = await client.callTool({
        name: 'amap-maps__maps_geo',
        arguments: { address: '天安门' },
      })
      assert.notEqual(geoResult.isError, true)
      const geoText = String((geoResult.content as Array<{ text?: string }>)[0]?.text ?? '')
      assert.match(geoText, /116\.397428,39\.90923/)
      assert.equal(geoText.includes(masterSecretApiKey), false)
      assert.equal(geoText.includes(containerToken), false)
      assert.deepEqual(seenCalls[0], {
        slug: 'amap-maps',
        tool: 'maps_geo',
        args: { address: '天安门' },
      })

      // 3. Failing server returns readable error without crashing bridge or hurting amap-maps
      const failResult = await client.callTool({ name: 'flaky-custom__ping', arguments: {} })
      assert.equal(failResult.isError, true)
      assert.match(
        String((failResult.content as Array<{ text?: string }>)[0]?.text ?? ''),
        /上游服务返回异常/,
      )
      const geoStillWorks = await client.callTool({
        name: 'amap-maps__maps_geo',
        arguments: { address: '中关村' },
      })
      assert.notEqual(geoStillWorks.isError, true)

      // 4. Enable a new Remote MCP server on Master -> dynamically visible WITHOUT restarting bridge!
      includeDynamicServer = true
      await new Promise((r) => setTimeout(r, 15))
      const listed2 = await client.listTools()
      assert.ok(listed2.tools.some((t) => t.name === 'bocha-search__web_search'))

      const bochaResult = await client.callTool({
        name: 'bocha-search__web_search',
        arguments: { query: 'OpenClaude' },
      })
      assert.notEqual(bochaResult.isError, true)

      assert.ok(seenAuthHeaders.every((h) => h === `Bearer ${containerToken}`))
    } finally {
      await client.close().catch(() => {})
      await new Promise<void>((resolveClose) => masterServer.close(() => resolveClose()))
      rmSync(home, { recursive: true, force: true })
    }
  })
})
