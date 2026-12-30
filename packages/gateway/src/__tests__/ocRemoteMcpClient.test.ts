import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { runOcConnectCli, runOcPluginCli } from '../ocConnectCli.js'
import {
  RemoteMcpProxyError,
  addContainerRemoteMcpServer,
  callContainerRemoteMcpTool,
  hasContainerRemoteMcpEndpoint,
  listContainerRemoteMcpServers,
  probeContainerRemoteMcpServer,
} from '../ocRemoteMcpClient.js'

describe('ocRemoteMcpClient (container -> Master /v3/mcp/* proxy)', () => {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://172.30.0.1:18791',
    OPENCLAUDE_V3_CONTAINER_TOKEN: `oc-v3.9.${'b'.repeat(64)}`,
  }

  test('listContainerRemoteMcpServers authenticates with container token only', async () => {
    let seenUrl = ''
    let seenAuth = ''
    const fetchImpl: typeof fetch = async (input, init) => {
      seenUrl = String(input)
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '')
      return new Response(
        JSON.stringify({
          servers: [
            {
              slug: 'gnss-x',
              name: 'GNSS-X',
              transport: 'streamable-http',
              tools: [{ name: 'time', description: 'Convert time' }],
              lastProbedAt: '2026-12-03T12:00:00.000Z',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const servers = await listContainerRemoteMcpServers({ env, fetchImpl })
    assert.equal(seenUrl, 'http://172.30.0.1:18791/v3/mcp/servers')
    assert.equal(seenAuth, `Bearer ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`)
    assert.equal(servers.length, 1)
    assert.equal(servers[0]!.slug, 'gnss-x')
  })

  test('callContainerRemoteMcpTool posts tool name and args to Master proxy', async (t) => {
    const timers = t.mock.method(AbortSignal, 'timeout')
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    const fetchImpl: typeof fetch = async (input, init) => {
      seenUrl = String(input)
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          ok: true,
          result: { content: [{ type: 'text', text: 'ok-from-master' }], isError: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const res = await callContainerRemoteMcpTool(
      'gnss-x',
      'time',
      { utc: '2026-12-03' },
      { env, fetchImpl },
    )
    assert.equal(timers.mock.calls[0]?.arguments[0], 105_000)
    assert.equal(seenUrl, 'http://172.30.0.1:18791/v3/mcp/servers/gnss-x/call')
    assert.deepEqual(seenBody, { tool: 'time', arguments: { utc: '2026-12-03' } })
    assert.deepEqual(res.content, [{ type: 'text', text: 'ok-from-master' }])
  })

  test('parses Master JSON error envelope into RemoteMcpProxyError and redacts container token', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'UPSTREAM_AUTH_FAILED',
            message: `upstream rejected near ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`,
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      )

    await assert.rejects(
      () => callContainerRemoteMcpTool('amap-maps', 'maps_geo', {}, { env, fetchImpl }),
      (err: unknown) => {
        assert.ok(err instanceof RemoteMcpProxyError)
        assert.equal(err.httpStatus, 502)
        assert.equal(err.remoteCode, 'UPSTREAM_AUTH_FAILED')
        assert.equal(err.remoteMessage?.includes(env.OPENCLAUDE_V3_CONTAINER_TOKEN!), false)
        assert.match(err.remoteMessage ?? '', /\[REDACTED\]/)
        return true
      },
    )
  })

  test('hasContainerRemoteMcpEndpoint checks endpoint availability without throwing', () => {
    assert.equal(hasContainerRemoteMcpEndpoint(env), true)
    assert.equal(
      hasContainerRemoteMcpEndpoint({}, () => {
        throw new Error('ENOENT')
      }),
      false,
    )
  })

  test('probeContainerRemoteMcpServer posts to /v3/mcp/servers/probe and returns probe result', async () => {
    let seenUrl = ''
    let seenMethod = ''
    let seenBody: Record<string, unknown> = {}
    const fetchImpl: typeof fetch = async (input, init) => {
      seenUrl = String(input)
      seenMethod = String(init?.method ?? '')
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          ok: true,
          probe: {
            ok: true,
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'context7', version: '1.0.0' },
            tools: [{ name: 'resolve-library-id', description: 'Resolve library ID' }],
            latencyMs: 85,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const probe = await probeContainerRemoteMcpServer(
      { url: 'https://mcp.context7.com/mcp', transport: 'streamable-http' },
      { env, fetchImpl },
    )
    assert.equal(seenUrl, 'http://172.30.0.1:18791/v3/mcp/servers/probe')
    assert.equal(seenMethod, 'POST')
    assert.deepEqual(seenBody, {
      url: 'https://mcp.context7.com/mcp',
      transport: 'streamable-http',
    })
    assert.equal(probe.protocolVersion, '2025-03-26')
    assert.equal(probe.tools.length, 1)
    assert.equal(probe.tools[0]!.name, 'resolve-library-id')
  })

  test('addContainerRemoteMcpServer posts to /v3/mcp/servers and surfaces Master error envelope', async () => {
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    const okFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input)
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          ok: true,
          server: {
            slug: 'context7',
            name: 'Context7',
            transport: 'streamable-http',
            toolCount: 2,
            tools: [
              { name: 'resolve-library-id', description: 'Resolve ID' },
              { name: 'get-library-docs', description: 'Get docs' },
            ],
            lastProbedAt: '2026-12-06T08:00:00.000Z',
          },
          probe: {
            ok: true,
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'context7' },
            tools: [
              { name: 'resolve-library-id', description: 'Resolve ID' },
              { name: 'get-library-docs', description: 'Get docs' },
            ],
            latencyMs: 120,
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }

    const res = await addContainerRemoteMcpServer(
      {
        name: 'Context7',
        url: 'https://mcp.context7.com/mcp',
        slug: 'context7',
        transport: 'streamable-http',
      },
      { env, fetchImpl: okFetch },
    )
    assert.equal(seenUrl, 'http://172.30.0.1:18791/v3/mcp/servers')
    assert.deepEqual(seenBody, {
      name: 'Context7',
      url: 'https://mcp.context7.com/mcp',
      slug: 'context7',
      transport: 'streamable-http',
    })
    assert.equal(res.server.slug, 'context7')
    assert.equal(res.server.toolCount, 2)
    assert.equal(res.probe.latencyMs, 120)

    const failFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'PROBE_FAILED',
            message: 'MCP 服务探测失败，已自动回滚取消挂载',
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      )
    await assert.rejects(
      () =>
        addContainerRemoteMcpServer(
          { name: 'Broken', url: 'https://broken.example.com/mcp' },
          { env, fetchImpl: failFetch },
        ),
      (err: unknown) => {
        assert.ok(err instanceof RemoteMcpProxyError)
        assert.equal(err.httpStatus, 502)
        assert.equal(err.remoteCode, 'PROBE_FAILED')
        assert.match(err.remoteMessage ?? '', /已自动回滚/)
        return true
      },
    )
  })
})

describe('oc-plugin mcp CLI subcommands', () => {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://172.30.0.1:18791',
    OPENCLAUDE_V3_CONTAINER_TOKEN: `oc-v3.9.${'b'.repeat(64)}`,
  }

  test('oc-plugin mcp list prints enabled Remote MCP servers summary JSON', async () => {
    const r = await runOcPluginCli(['mcp', 'list'], {
      env,
      mcp: {
        list: async () => [
          {
            slug: 'context7',
            name: 'Context7',
            transport: 'streamable-http',
            tools: [
              { name: 'resolve-library-id', description: 'Resolve library ID' },
              { name: 'get-library-docs', description: 'Fetch latest docs' },
            ],
            lastProbedAt: '2026-12-06T08:00:00.000Z',
          },
        ],
      },
    })
    assert.equal(r.exitCode, 0)
    assert.equal(r.stderr, '')
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean
      count: number
      servers: Array<{
        slug: string
        name: string
        transport: string
        toolCount: number
        tools: Array<{ name: string; description?: string }>
      }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.count, 1)
    assert.equal(parsed.servers[0]!.slug, 'context7')
    assert.equal(parsed.servers[0]!.toolCount, 2)
    assert.equal(parsed.servers[0]!.tools[0]!.name, 'resolve-library-id')
  })

  test('oc-plugin mcp probe parses url and --transport and outputs discovered tools JSON', async () => {
    let seenInput: unknown = null
    const r = await runOcPluginCli(
      ['mcp', 'probe', 'https://mcp.deepwiki.com/mcp', '--transport', 'sse'],
      {
        env,
        mcp: {
          probe: async (input) => {
            seenInput = input
            return {
              ok: true,
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'deepwiki', version: '2.0' },
              tools: [{ name: 'ask_question', description: 'Ask about a GitHub repo' }],
              latencyMs: 64,
            }
          },
        },
      },
    )
    assert.equal(r.exitCode, 0)
    assert.deepEqual(seenInput, {
      url: 'https://mcp.deepwiki.com/mcp',
      transport: 'sse',
    })
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean
      toolCount: number
      serverInfo: { name: string }
      tools: Array<{ name: string }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.toolCount, 1)
    assert.equal(parsed.serverInfo.name, 'deepwiki')
    assert.equal(parsed.tools[0]!.name, 'ask_question')
  })

  test('oc-plugin mcp add mounts server and prints activation hint', async () => {
    let seenInput: unknown = null
    const r = await runOcPluginCli(
      [
        'mcp',
        'add',
        '--name',
        'DeepWiki',
        '--url=https://mcp.deepwiki.com/mcp',
        '--slug',
        'deepwiki',
        '--transport=streamable-http',
      ],
      {
        env,
        mcp: {
          add: async (input) => {
            seenInput = input
            return {
              server: {
                slug: 'deepwiki',
                name: 'DeepWiki',
                transport: 'streamable-http',
                toolCount: 1,
                tools: [{ name: 'ask_question', description: 'Ask repo question' }],
                lastProbedAt: '2026-12-06T08:10:00.000Z',
              },
              probe: {
                ok: true,
                protocolVersion: '2025-03-26',
                serverInfo: { name: 'deepwiki' },
                tools: [{ name: 'ask_question', description: 'Ask repo question' }],
                latencyMs: 92,
              },
            }
          },
        },
      },
    )
    assert.equal(r.exitCode, 0)
    assert.deepEqual(seenInput, {
      name: 'DeepWiki',
      url: 'https://mcp.deepwiki.com/mcp',
      slug: 'deepwiki',
      transport: 'streamable-http',
    })
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean
      server: { slug: string; toolCount: number }
      message: string
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.server.slug, 'deepwiki')
    assert.equal(parsed.server.toolCount, 1)
    assert.match(parsed.message, /已生效，可直接在对话中使用或在「插件」页管理/)
  })

  test('oc-plugin mcp validates arguments, blocks credential flags, redacts errors, and does not affect oc-connect', async () => {
    // Missing args -> exit 2
    const missingUrl = await runOcPluginCli(['mcp', 'probe'], { env })
    assert.equal(missingUrl.exitCode, 2)
    assert.match(missingUrl.stderr, /mcp probe requires <url>/)

    const badTransport = await runOcPluginCli(
      ['mcp', 'probe', 'https://mcp.exa.ai/mcp', '--transport', 'websocket'],
      { env },
    )
    assert.equal(badTransport.exitCode, 2)
    assert.match(badTransport.stderr, /--transport must be/)

    const missingName = await runOcPluginCli(['mcp', 'add', '--url', 'https://mcp.exa.ai/mcp'], {
      env,
    })
    assert.equal(missingName.exitCode, 2)
    assert.match(missingName.stderr, /requires --name/)

    // Credential flags are rejected locally before any network call
    const credFlag = await runOcPluginCli(
      ['mcp', 'add', '--name', 'Secret', '--url', 'https://x.com/mcp', '--bearer-token', 'sk-123'],
      { env },
    )
    assert.equal(credFlag.exitCode, 2)
    assert.match(credFlag.stderr, /免鉴权公开 MCP/)

    // RemoteMcpProxyError prints remoteCode/message and redacts container token
    const proxyErr = await runOcPluginCli(['mcp', 'probe', 'https://bad.example.com/mcp'], {
      env,
      mcp: {
        probe: async () => {
          throw new RemoteMcpProxyError('CONNECTOR_RPC_HTTP', '400 BAD_REQUEST', {
            httpStatus: 400,
            remoteCode: 'BAD_REQUEST',
            remoteMessage: `rejected ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`,
          })
        },
      },
    })
    assert.equal(proxyErr.exitCode, 1)
    assert.match(proxyErr.stderr, /BAD_REQUEST/)
    assert.equal(proxyErr.stderr.includes(env.OPENCLAUDE_V3_CONTAINER_TOKEN!), false)
    assert.match(proxyErr.stderr, /\[REDACTED\]/)

    // Help mentions mcp subcommands on oc-plugin, while oc-connect does not accept mcp
    const pluginHelp = await runOcPluginCli(['--help'], { env })
    assert.equal(pluginHelp.exitCode, 0)
    assert.match(pluginHelp.stdout, /mcp probe/)
    assert.match(pluginHelp.stdout, /mcp add/)

    const connectReject = await runOcConnectCli(['mcp', 'list'], { env })
    assert.equal(connectReject.exitCode, 2)
    assert.match(connectReject.stderr, /unknown command 'mcp'/)
  })
})
