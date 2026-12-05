import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  RemoteMcpProxyError,
  callContainerRemoteMcpTool,
  hasContainerRemoteMcpEndpoint,
  listContainerRemoteMcpServers,
} from '../ocRemoteMcpClient.js'

describe('ocRemoteMcpClient (container -> Master /v3/mcp/* proxy)', () => {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://172.30.0.1:18791',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.9.' + 'b'.repeat(64),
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

  test('callContainerRemoteMcpTool posts tool name and args to Master proxy', async () => {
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
    assert.equal(hasContainerRemoteMcpEndpoint({}, () => { throw new Error('ENOENT') }), false)
  })
})
