/**
 * v3 commercial Codex container-local relay tests.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/v3CodexRelay.test.ts
 */

import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { takeCodexReplay } from '../engine/codexReplayReceipt.js'

import {
  V3_CODEX_RELAY_PREFIX,
  V3_CODEX_UPSTREAM_AUTH_HEADER,
  handleV3CodexRelayLocal,
  isLoopbackRemoteAddress,
  readV3CodexRelayConfig,
} from '../v3CodexRelay.js'

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
}

async function drainBody(body: unknown): Promise<string> {
  if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') return ''
  const chunks: Buffer[] = []
  for await (const chunk of body as AsyncIterable<Buffer | Uint8Array | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe('v3CodexRelay local gateway', () => {
  test('reads config only when master base and container token are present', () => {
    assert.equal(readV3CodexRelayConfig({}), null)
    assert.equal(readV3CodexRelayConfig({ OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18791' }), null)
    assert.deepEqual(
      readV3CodexRelayConfig({
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18791///',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.7.secret',
      }),
      { masterBaseUrl: 'http://127.0.0.1:18791', containerToken: 'oc-v3.7.secret' },
    )
  })

  test('accepts only loopback socket addresses', () => {
    assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true)
    assert.equal(isLoopbackRemoteAddress('::1'), true)
    assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true)
    assert.equal(isLoopbackRemoteAddress('172.30.0.9'), false)
    assert.equal(isLoopbackRemoteAddress(undefined), false)
  })

  test('only a trusted official or token-route POST replay receipt marks a turn, not other turns or client headers', async () => {
    const marker = 'x-openclaude-codex-replayed'
    const server = createServer((req, res) => {
      void handleV3CodexRelayLocal(req, res, { masterBaseUrl: 'http://master.internal', containerToken: 'test' }, {
        fetchImpl: async (url, init) => new Response(null, {
          status: new Headers(init.headers).has(marker) ? 400 : 200,
          headers: url.endsWith('?receipt') ? { [marker]: '1' } : {},
        }),
      })
    })
    const port = await listen(server)
    const post = async (path: string, metadata: string, method = 'POST') => {
      const res = await fetch(`http://127.0.0.1:${port}${V3_CODEX_RELAY_PREFIX}${path}`, {
        method, headers: { [marker]: '1', 'x-codex-turn-metadata': metadata },
      })
      assert.equal(res.status, 200)
      assert.equal(res.headers.has(marker), false)
      await res.text()
    }
    const meta = '{"turn_id":"t1","root_turn_id":"root"}'
    const path = '/backend-api/codex/responses?receipt'
    try {
      await post('/v1/responses?receipt', meta)
      await post('/route/invalid/responses?receipt', meta)
      await post(`/route/${'f'.repeat(64)}/responses`, meta)
      await post('/backend-api/codex/responses', meta)
      await post(path, meta, 'GET')
      await post(path, '{"root_turn_id":"root"}')
      await post(path, '{invalid')
      assert.equal(takeCodexReplay('t1'), false)
      assert.equal(takeCodexReplay('root'), false)
      await post(path, meta)
      assert.equal(takeCodexReplay('t2'), false)
      assert.equal(takeCodexReplay('t1'), true)
      assert.equal(takeCodexReplay('t1'), false)
      assert.equal(takeCodexReplay('root'), true)
      await post(`/route/${'f'.repeat(64)}/responses?receipt`, meta)
      assert.equal(takeCodexReplay('t1'), true)
      assert.equal(takeCodexReplay('root'), true)
    } finally {
      await close(server)
    }
  })

  test('moves upstream Authorization into the private header and overwrites spoofed private header', async () => {
    const captured: { url?: string; headers?: Headers; body?: string; duplex?: string } = {}
    const server = createServer((req, res) => {
      void handleV3CodexRelayLocal(
        req,
        res,
        { masterBaseUrl: 'http://master.internal:18791', containerToken: 'oc-v3.7.container' },
        {
          fetchImpl: async (input, init) => {
            captured.url = String(input)
            captured.headers = new Headers(init.headers)
            captured.body = await drainBody(init.body)
            captured.duplex = init.duplex
            return new Response('ok', { status: 202, headers: { 'content-type': 'text/plain' } })
          },
        },
      )
    })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${V3_CODEX_RELAY_PREFIX}/v1/responses?stream=true`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer upstream-token',
          [V3_CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer attacker-spoof',
          'content-type': 'application/json',
        },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 202)
      assert.equal(await res.text(), 'ok')
      assert.equal(captured.url, `http://master.internal:18791${V3_CODEX_RELAY_PREFIX}/v1/responses?stream=true`)
      assert.equal(captured.headers?.get('authorization'), 'Bearer oc-v3.7.container')
      assert.equal(captured.headers?.get(V3_CODEX_UPSTREAM_AUTH_HEADER), 'Bearer upstream-token')
      assert.equal(captured.headers?.get('content-type'), 'application/json')
      assert.equal(captured.body, '{"input":"hi"}')
      assert.equal(captured.duplex, 'half')
    } finally {
      await close(server)
    }
  })
})

test('plugin reads are not normalized into allowlisted routes by the local gateway', async () => {
  const forwarded: string[] = []
  const server = createServer((req, res) => {
    void handleV3CodexRelayLocal(req, res, { masterBaseUrl: 'http://master.internal', containerToken: 'test' }, {
      fetchImpl: async target => { forwarded.push(target); return new Response('{}') },
    })
  })
  const port = await listen(server)
  const prefix = V3_CODEX_RELAY_PREFIX + '/backend-api/codex/ps/plugins/'
  const plugin = 'Plugin_13c5903473e081919917a1070fad1dd1'
  const send = (path: string) => new Promise<number | undefined>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    }).on('error', reject).end()
  })
  try {
    for (const target of [prefix + 'a/../' + plugin, prefix + '%2e/' + plugin,
      prefix + plugin + '#fragment', 'http://local' + prefix + plugin]) {
      assert.equal(await send(target), 404)
    }
    assert.equal(await send(prefix + plugin), 200)
    assert.deepEqual(forwarded, ['http://master.internal' + prefix + plugin])
  } finally { await close(server) }
})
