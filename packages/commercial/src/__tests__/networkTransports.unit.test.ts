import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Dispatcher } from 'undici'
import { sendFixedConnector } from '../transport/connectorHttp.js'
import { openContainerBridge, type BridgeRequest } from '../transport/containerHttp.js'
import { parseIpLiteral, validClientIp } from '../transport/ipLiteral.js'
import { readPinnedMediaHop, sendPinnedTransfer } from '../transport/pinnedTransfer.js'

test('wire parsing does not silently canonicalize a mapped or wildcard address', () => {
  assert.equal(parseIpLiteral(' 192.0.2.1 '), null)
  assert.equal(parseIpLiteral('[::1]'), null)
  assert.equal(parseIpLiteral('127.1'), null)
  assert.equal(parseIpLiteral('::')?.family, 6)
  assert.equal(validClientIp('::'), null)
  assert.deepEqual(parseIpLiteral('::ffff:192.0.2.1'), { ip: '::ffff:192.0.2.1', family: 6 })
  assert.equal(validClientIp(' ::ffff:192.0.2.1 '), '192.0.2.1')
})

test('pinned transfers reject redirects; the media loop alone receives each hop to revalidate', async () => {
  const route = {} as Dispatcher
  const signal = new AbortController().signal
  const url = new URL('https://transfer.invalid/source')
  const calls: Record<string, unknown>[] = []
  const inject = async (input: string, init: Record<string, unknown>) => {
    assert.equal(input, url.href)
    assert.equal(init.dispatcher, route)
    assert.equal(init.signal, signal)
    calls.push(init)
    return new Response()
  }
  const body = Buffer.from('payload')
  await sendPinnedTransfer(inject, url, route, { method: 'POST', body, signal })
  await readPinnedMediaHop(inject, url, route, signal)
  assert.equal(calls[0]?.body, body)
  assert.deepEqual(calls.map(({ method, redirect }) => [method, redirect]), [
    ['POST', 'error'], ['GET', 'manual'],
  ])
})

test('fixed connector fixtures do not instantiate a live dispatcher or lose cancellation', async () => {
  const signal = new AbortController().signal
  const url = new URL('https://connector.invalid/input')
  const expected = new Error('fixture refused')
  await assert.rejects(sendFixedConnector(async (input, init) => {
    assert.equal(input, url.href)
    assert.equal(init.signal, signal)
    assert.equal(init.redirect, 'error')
    assert.equal('dispatcher' in init, false)
    throw expected
  }, url, { method: 'GET', signal }, () => assert.fail('unexpected route lookup')), (err) => err === expected)
})

test('container bridge pins IPv4 and never spreads unrelated endpoint metadata into request options', () => {
  const endpoint = { boundIp: '192.0.2.4', port: 1234, path: '/unused', family: 6 }
  const sentinel = {}
  const injected = ((options: unknown) => {
    assert.deepEqual(options, {
      host: endpoint.boundIp, port: endpoint.port, method: 'GET', path: '/view?test=1',
      headers: {}, family: 4, timeout: 700,
    })
    return sentinel
  }) as BridgeRequest
  assert.equal(openContainerBridge(injected, endpoint, 'GET', '/view?test=1', {}, 700), sentinel)
})
