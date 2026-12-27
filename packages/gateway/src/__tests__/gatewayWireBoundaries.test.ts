import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bridgePeer, createGatewayListener } from '../transport/gatewayListener.js'
import { type MasterRequest, postMasterJson, readMasterStream } from '../transport/masterRpc.js'
import { sendCliJson, postSearch, postOcrTicket } from '../transport/masterFetch.js'
import {
  gitCloneChildSettings,
  liveBrowserChildSettings,
  processShutdownTimeout,
  webBrowserChildSettings,
} from '../settings/toolProcesses.js'

test('master RPC preserves bytes, omitted vs zero timeouts, cancellation and the single response stream', async () => {
  const body = JSON.stringify({ message: '甲☂' })
  const signal = new AbortController().signal
  const seen: unknown[] = []
  const response = { body: { unread: true } }
  const send = ((url: string, options: unknown) => {
    seen.push([url, options])
    return Promise.resolve(response)
  }) as unknown as MasterRequest
  const url = 'https://master.invalid/path'
  assert.equal(await postMasterJson(url, {
    bearer: 'caller', body, signal, utf8: true, inactivityMs: 0,
  }, send), response)
  assert.equal(await postMasterJson(url, { bearer: 'caller', body, withLength: true }, send), response)
  assert.equal(await readMasterStream(url, 'caller', signal, send), response)
  const authorization = 'Bearer caller'
  assert.deepEqual(seen, [
    [url, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json; charset=utf-8' },
      body, signal, headersTimeout: 0, bodyTimeout: 0,
    }],
    [url, {
      method: 'POST', headers: {
        authorization, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
      }, body,
    }],
    [url, { method: 'GET', headers: { authorization }, signal }],
  ])
})

test('CLI wire keeps local tools anonymous, preserves falsy bodies per service and rejects search redirects', async (t) => {
  const seen: RequestInit[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    seen.push(init)
    return new Response(null)
  })
  const signal = new AbortController().signal
  const url = 'https://local.invalid/'
  await sendCliJson(url, { service: 'skills', method: 'POST' }, false, signal)
  await sendCliJson(url, { service: 'market', method: 'POST' }, false, signal)
  await sendCliJson(url, { service: 'tasks', token: 'task', method: 'PATCH' }, false, signal)
  const ep = { masterBaseUrl: url, containerToken: 'master' }
  await postSearch(ep, '/search', 'words', 1000)
  await postOcrTicket(ep, { operation: 'result', format: 'markdown', ticket: 'job' })
  assert.equal(seen.length, 5)
  assert.deepEqual(seen[0], {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: 'false', signal,
  })
  assert.deepEqual(seen[1], { method: 'POST', headers: {}, body: undefined, signal })
  assert.deepEqual(seen[2], {
    method: 'PATCH', headers: { authorization: 'Bearer task', 'content-type': 'application/json' },
    body: 'false', signal,
  })
  assert.equal(seen[3]?.redirect, 'error')
  assert.equal(seen[4]?.body, JSON.stringify({ ticket: 'job', format: 'markdown' }))
})

test('listener preserves pooled SSE deadlines and rejects malformed or mismatched bridge addresses', () => {
  const server = createGatewayListener(() => {})
  assert.equal(server.listening, false)
  assert.equal(server.requestTimeout, 0)
  assert.equal(server.keepAliveTimeout, 120_000)
  assert.equal(server.headersTimeout, 125_000)
  assert.equal(bridgePeer('192.0.2.256'), undefined)
  assert.equal(bridgePeer(' 192.0.2.1'), undefined)
  const match = bridgePeer('192.0.2.1')
  assert.ok(match)
  assert.ok(match('192.0.2.1'))
  assert.ok(match('::ffff:192.0.2.1'))
  assert.equal(match('192.0.2.11'), false)
})

test('injected child settings never merge the ambient process and preserve zero shutdown grace', () => {
  const source = { KEY: 'explicit', HOME: '/a' }
  assert.deepEqual(liveBrowserChildSettings('worker', source), {
    ...source, OPENCLAUDE_AGENT_ID: 'worker', OC_AGENT_ID: 'worker', OPENCLAUDE_LIVE_BROWSER_INTERNAL: '1',
  })
  assert.equal(gitCloneChildSettings('/ask', source).GIT_TERMINAL_PROMPT, '0')
  assert.equal(webBrowserChildSettings('/b', source).HOME, '/b')
  assert.equal(source.HOME, '/a')
  assert.equal(processShutdownTimeout('WAIT', 10, { WAIT: '0' }), 0)
  assert.equal(processShutdownTimeout('WAIT', 10, { WAIT: '-1' }), 10)
})
