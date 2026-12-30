import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { DnsResolver } from '../../connectors/outboundPolicy.js'
import {
  RemoteMcpError,
  applyAuthQueryParams,
  buildAuthHeaders,
  buildAuthQueryParams,
  callRemoteMcpTool,
  parseSseEvents,
  probeRemoteMcpServer,
  validateRemoteMcpUrl,
} from '../remoteMcpClient.js'

const PUBLIC_DNS: DnsResolver = {
  resolve4: async () => ['93.184.216.34'],
  resolve6: async () => [],
}

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
}

describe('remoteMcpClient', () => {
  test('Streamable HTTP: initialize -> notifications/initialized -> paginated tools/list with Mcp-Session-Id', async (t) => {
    const timers = t.mock.method(AbortSignal, 'timeout')
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchImpl = async (input: string, init: Record<string, unknown>): Promise<Response> => {
      const headers = (init.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      calls.push({ url: input, headers, body })

      if (body.method === 'initialize') {
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'gnss-x', version: '1.2.0' },
            },
          },
          { headers: { 'mcp-session-id': 'sess-abc-123' } },
        )
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 })
      }
      if (body.method === 'tools/list') {
        const params = (body.params ?? {}) as { cursor?: string }
        if (!params.cursor) {
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [{ name: 'time', description: 'Convert GNSS time' }],
              nextCursor: 'page-2',
            },
          })
        }
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'orbit', description: 'Compute satellite orbit' }],
          },
        })
      }
      throw new Error(`unexpected method ${String(body.method)}`)
    }

    const res = await probeRemoteMcpServer(
      {
        url: 'https://mcp.gnss-x.ac.cn/rpc',
        transport: 'streamable-http',
        credentials: { authType: 'bearer', token: 'secret-token-xyz' },
      },
      { resolver: PUBLIC_DNS, fetchImpl },
    )

    assert.equal(res.ok, true)
    assert.equal(timers.mock.calls[0]?.arguments[0], 25_000, 'probe keeps its short overall deadline')
    assert.equal(timers.mock.calls[1]?.arguments[0], 60_000, 'ordinary pinned transport is unchanged')
    assert.equal(res.serverInfo?.name, 'gnss-x')
    assert.equal(res.tools.length, 2)
    assert.deepEqual(
      res.tools.map((t) => t.name),
      ['time', 'orbit'],
    )
    assert.equal(calls.length, 4)
    assert.equal(calls[0]!.headers.Authorization, 'Bearer secret-token-xyz')
    assert.equal(calls[1]!.headers['Mcp-Session-Id'], 'sess-abc-123')
    assert.equal(calls[2]!.headers['Mcp-Session-Id'], 'sess-abc-123')
  })

  test('Streamable HTTP parses text/event-stream responses for tools/call', async (t) => {
    const timers = t.mock.method(AbortSignal, 'timeout')
    const fetchImpl = async (_input: string, init: Record<string, unknown>): Promise<Response> => {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      if (body.method === 'initialize') {
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'sse-streamable' } },
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 204 })
      }
      if (body.method === 'tools/call') {
        return new Response(
          `: keepalive\n\nevent: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: 'UTC 2026-12-03T12:00:00Z' }],
              isError: false,
            },
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      throw new Error(`unexpected ${String(body.method)}`)
    }

    const result = await callRemoteMcpTool(
      {
        url: 'https://mcp.example.com/mcp',
        transport: 'streamable-http',
        credentials: { authType: 'headers', headers: { 'X-API-Key': 'k-123' } },
      },
      'time',
      { utc: true },
      { resolver: PUBLIC_DNS, fetchImpl },
    )

    assert.equal(result.isError, false)
    // One shared timebox plus HTTPS pinning for initialize, notification and tools/call.
    assert.deepEqual(timers.mock.calls.map(c => c.arguments[0]), [90_000, 90_000, 90_000, 90_000])
    assert.deepEqual(result.content, [{ type: 'text', text: 'UTC 2026-12-03T12:00:00Z' }])
  })

  test('Legacy SSE transport discovers same-origin endpoint and reads async SSE response', async () => {
    const encoder = new TextEncoder()
    let sseController!: ReadableStreamDefaultController<Uint8Array>
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        sseController = controller
        controller.enqueue(encoder.encode('event: endpoint\ndata: /messages?session=42\n\n'))
      },
    })

    const postedUrls: string[] = []
    const fetchImpl = async (input: string, init: Record<string, unknown>): Promise<Response> => {
      if (init.method === 'GET') {
        return new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      postedUrls.push(input)
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      if (body.method === 'initialize') {
        sseController.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2024-11-05', serverInfo: { name: 'legacy-sse' } },
            })}\n\n`,
          ),
        )
        return new Response('', { status: 202 })
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 })
      }
      if (body.method === 'tools/list') {
        sseController.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'ping', description: 'Ping server' }] },
            })}\n\n`,
          ),
        )
        return new Response('', { status: 202 })
      }
      throw new Error(`unexpected ${String(body.method)}`)
    }

    const res = await probeRemoteMcpServer(
      { url: 'https://mcp.example.com/sse', transport: 'sse' },
      { resolver: PUBLIC_DNS, fetchImpl },
    )
    assert.equal(res.serverInfo?.name, 'legacy-sse')
    assert.equal(res.tools[0]?.name, 'ping')
    assert.equal(postedUrls[0], 'https://mcp.example.com/messages?session=42')
  })

  test('SSRF protection blocks http://, IP literals, userinfo, and private/metadata DNS records', async () => {
    assert.throws(
      () => validateRemoteMcpUrl('http://mcp.example.com/rpc'),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )
    assert.throws(
      () => validateRemoteMcpUrl('https://127.0.0.1/rpc'),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )
    assert.throws(
      () => validateRemoteMcpUrl('https://user:pass@mcp.example.com/rpc'),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )

    // Private/metadata IP returned by DNS
    const metadataDns: DnsResolver = {
      resolve4: async () => ['169.254.169.254'],
      resolve6: async () => [],
    }
    await assert.rejects(
      () =>
        probeRemoteMcpServer(
          { url: 'https://evil.example.com/rpc', transport: 'streamable-http' },
          { resolver: metadataDns },
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )

    // Cross-origin SSE endpoint redirect blocked
    const crossOriginSse = async (): Promise<Response> =>
      new Response('event: endpoint\ndata: https://169.254.169.254/latest/meta-data\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    await assert.rejects(
      () =>
        probeRemoteMcpServer(
          { url: 'https://mcp.example.com/sse', transport: 'sse' },
          { resolver: PUBLIC_DNS, fetchImpl: crossOriginSse },
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'SSRF_BLOCKED',
    )
  })

  test('blocks CRLF injection and reserved headers, enforces response byte limit and auth errors', async () => {
    assert.throws(
      () => buildAuthHeaders({ authType: 'bearer', token: 'abc\r\nX-Evil: 1' }),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )
    assert.throws(
      () => buildAuthHeaders({ authType: 'headers', headers: { Host: 'evil.com' } }),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )

    // Response size cap
    const bigFetch = async (): Promise<Response> =>
      new Response('x'.repeat(2048), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    await assert.rejects(
      () =>
        probeRemoteMcpServer(
          { url: 'https://mcp.example.com/rpc', transport: 'streamable-http' },
          { resolver: PUBLIC_DNS, fetchImpl: bigFetch, maxResponseBytes: 512 },
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'RESPONSE_TOO_LARGE',
    )

    // 401 -> UPSTREAM_AUTH_FAILED
    const authFailFetch = async (): Promise<Response> =>
      new Response('Unauthorized', { status: 401 })
    await assert.rejects(
      () =>
        probeRemoteMcpServer(
          { url: 'https://mcp.example.com/rpc', transport: 'streamable-http' },
          { resolver: PUBLIC_DNS, fetchImpl: authFailFetch },
        ),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'UPSTREAM_AUTH_FAILED',
    )

    // SSE parser helper sanity
    const events = parseSseEvents('event: message\ndata: {"ok":true}\n\nevent: endpoint\ndata: /msg\n\n')
    assert.equal(events.length, 2)
    assert.equal(events[1]!.event, 'endpoint')
    assert.equal(events[1]!.data, '/msg')
  })

  test('buildAuthQueryParams validates names, limits, control chars and never echoes secret values', () => {
    assert.deepEqual(buildAuthQueryParams(undefined), {})
    assert.deepEqual(buildAuthQueryParams({ authType: 'none' }), {})
    assert.deepEqual(buildAuthQueryParams({ authType: 'none', queryParams: {} }), {})

    // Valid on all credential variants
    assert.deepEqual(
      buildAuthQueryParams({ authType: 'none', queryParams: { ' key ': ' amap-val-123 ', 'ak.v1_a-b': 'ok' } }),
      { key: 'amap-val-123', 'ak.v1_a-b': 'ok' },
    )
    assert.deepEqual(
      buildAuthQueryParams({ authType: 'bearer', token: 'tok', queryParams: { key: 'k1' } }),
      { key: 'k1' },
    )
    assert.deepEqual(
      buildAuthQueryParams({
        authType: 'headers',
        headers: { 'X-Api': 'v' },
        queryParams: { ak: 'v2' },
      }),
      { ak: 'v2' },
    )

    // Invalid parameter name
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { 'bad=name': 'secret-val-abc' } }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes('secret-val-abc'),
    )
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { ['a'.repeat(65)]: 'secret-val-abc' } }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes('secret-val-abc'),
    )

    // Exceeds max 10 params
    const elevenParams: Record<string, string> = {}
    for (let i = 0; i < 11; i++) elevenParams[`k${i}`] = `secret-${i}`
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: elevenParams }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes('secret-0'),
    )

    // Empty / whitespace value
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { key: '   ' } }),
      (e: unknown) => e instanceof RemoteMcpError && e.code === 'BAD_REQUEST',
    )

    // Length > 512
    const longSecret = `secret-${'x'.repeat(510)}`
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { key: longSecret } }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes(longSecret),
    )

    // Control characters (including trailing CRLF before trim)
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { key: 'secret-crlf\r\n' } }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes('secret-crlf'),
    )
    assert.throws(
      () => buildAuthQueryParams({ authType: 'none', queryParams: { key: 'secret\x00null' } }),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'BAD_REQUEST' &&
        !e.message.includes('secret'),
    )
  })

  test('applyAuthQueryParams clones URL, preserves existing params, and injects on Streamable HTTP & SSE without leaking on error', async () => {
    const base = new URL('https://mcp.map.qq.com/mcp?format=0')
    const applied = applyAuthQueryParams(base, { key: 'qq-secret-123' })
    assert.equal(base.toString(), 'https://mcp.map.qq.com/mcp?format=0')
    assert.equal(applied.toString(), 'https://mcp.map.qq.com/mcp?format=0&key=qq-secret-123')

    // Streamable HTTP preserves format=0 and attaches encrypted queryParams
    const seenUrls: string[] = []
    const httpFetch = async (input: string, init: Record<string, unknown>): Promise<Response> => {
      seenUrls.push(input)
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      if (body.method === 'initialize') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'tencent-map' } },
        })
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 })
      }
      if (body.method === 'tools/list') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'geocoder', description: 'Geocode address' }] },
        })
      }
      throw new Error(`unexpected ${String(body.method)}`)
    }

    const httpRes = await probeRemoteMcpServer(
      {
        url: 'https://mcp.map.qq.com/mcp?format=0',
        transport: 'streamable-http',
        credentials: { authType: 'none', queryParams: { key: 'qq-secret-123' } },
      },
      { resolver: PUBLIC_DNS, fetchImpl: httpFetch },
    )
    assert.equal(httpRes.tools[0]?.name, 'geocoder')
    assert.ok(seenUrls.length >= 3)
    for (const u of seenUrls) {
      assert.equal(u, 'https://mcp.map.qq.com/mcp?format=0&key=qq-secret-123')
    }

    // Legacy SSE attaches queryParams on initial GET
    const encoder = new TextEncoder()
    let sseController!: ReadableStreamDefaultController<Uint8Array>
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        sseController = controller
        controller.enqueue(encoder.encode('event: endpoint\ndata: /messages?session=99\n\n'))
      },
    })
    const sseGetUrls: string[] = []
    const sseFetch = async (input: string, init: Record<string, unknown>): Promise<Response> => {
      if (init.method === 'GET') {
        sseGetUrls.push(input)
        return new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      if (body.method === 'initialize') {
        sseController.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2024-11-05', serverInfo: { name: 'amap-sse' } },
            })}\n\n`,
          ),
        )
        return new Response('', { status: 202 })
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 })
      }
      if (body.method === 'tools/list') {
        sseController.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'maps_weather', description: 'Weather' }] },
            })}\n\n`,
          ),
        )
        return new Response('', { status: 202 })
      }
      throw new Error(`unexpected ${String(body.method)}`)
    }

    const sseRes = await probeRemoteMcpServer(
      {
        url: 'https://mcp.amap.com/sse',
        transport: 'sse',
        credentials: { authType: 'none', queryParams: { key: 'amap-secret-456' } },
      },
      { resolver: PUBLIC_DNS, fetchImpl: sseFetch },
    )
    assert.equal(sseRes.tools[0]?.name, 'maps_weather')
    assert.equal(sseGetUrls[0], 'https://mcp.amap.com/sse?key=amap-secret-456')

    // Upstream error message echoing query secret MUST be redacted
    const secretVal = 'super-secret-amap-key-999'
    const leakyFetch = async (input: string): Promise<Response> =>
      new Response(`Upstream error for ${input}`, { status: 500 })
    await assert.rejects(
      () =>
        probeRemoteMcpServer(
          {
            url: 'https://mcp.amap.com/mcp',
            transport: 'streamable-http',
            credentials: { authType: 'none', queryParams: { key: secretVal } },
          },
          { resolver: PUBLIC_DNS, fetchImpl: leakyFetch },
        ),
      (e: unknown) =>
        e instanceof RemoteMcpError &&
        e.code === 'UPSTREAM_ERROR' &&
        !e.message.includes(secretVal) &&
        e.message.includes('[REDACTED]'),
    )
  })
})
