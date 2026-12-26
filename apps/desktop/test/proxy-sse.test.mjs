import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { createIdentityBridge } from '../src/host/identityBridge.mjs'
import { createLahGwToken, createLahToken, createLocalBridgeToken, LOCAL_BRIDGE_HEADER } from '../src/host/tokens.mjs'
import { createEgressProxy, createMasterProxy, MAX_PROXY_BODY_BYTES } from '../src/host/localProxy.mjs'
import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function identityWithSession() {
  const identity = createIdentityBridge({
    deviceId: '11111111-1111-1111-1111-111111111111',
    containerId: 42,
    device_cert: pem('device.crt'),
    device_key: pem('device.key'),
    device_credential: `oc-dv.11111111-1111-1111-1111-111111111111.${'ab'.repeat(32)}`,
  })
  identity.setSession(`oc-v3.42.${'e'.repeat(64)}`, 1, 42)
  return identity
}

function serveOrigin(handler) {
  const server = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }, handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

async function startEgress(originPort) {
  const lah = createLahToken()
  const proxy = createEgressProxy({
    port: 0,
    lahToken: lah,
    identity: identityWithSession(),
    egressOrigin: `https://127.0.0.1:${originPort}`,
    spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
    deviceCaPem: pem('ca.crt'),
  })
  await proxy.start()
  return { proxy, lah }
}

function postMessages(port, { token, body, headers = {}, onChunk }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      },
    }, (res) => {
      const chunks = []
      const times = []
      res.on('data', (c) => {
        chunks.push(c)
        times.push(Date.now())
        onChunk?.(c)
      })
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        chunks: chunks.map((c) => c.toString('utf8')),
        times,
      }))
    })
    req.on('error', reject)
    req.end(body ?? '{"model":"x","stream":true}')
  })
}

test('18791 forwards SSE chunks without buffering the whole package', async () => {
  const firstEvent = 'data: {"text":"one"}\n\n'
  const secondEvent = 'data: {"text":"two"}\n\n'
  let allowEnd
  const firstDelivered = new Promise((resolve) => { allowEnd = resolve })
  let timedOut = false
  let timer
  const origin = await serveOrigin((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      })
      res.write(firstEvent)
      timer = setTimeout(() => {
        timedOut = true
        allowEnd()
      }, 3_000)
      void firstDelivered.then(() => {
        clearTimeout(timer)
        res.end(secondEvent)
      })
    })
  })
  const { proxy, lah } = await startEgress(origin.port)
  try {
    let received = ''
    const result = await postMessages(proxy.port, {
      token: lah,
      onChunk(chunk) {
        received += chunk.toString('utf8')
        if (received.startsWith(firstEvent)) allowEnd()
      },
    })
    assert.equal(timedOut, false, 'the first SSE event must arrive while upstream is still open')
    assert.equal(result.status, 200)
    assert.match(String(result.headers['content-type'] || ''), /text\/event-stream/)
    assert.equal(result.body, firstEvent + secondEvent)
    assert.equal(proxy.stats.success >= 1, true)
    assert.ok(result.chunks.length >= 2)
  } finally {
    clearTimeout(timer)
    allowEnd()
    await proxy.stop()
    await origin.close()
  }
})

test('18791 passes upstream 4xx/5xx status and body through unchanged', async () => {
  const payload = JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } })
  const origin = await serveOrigin((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(429, { 'content-type': 'application/json', 'x-upstream': 'yes' })
      res.end(payload)
    })
  })
  const { proxy, lah } = await startEgress(origin.port)
  try {
    const result = await postMessages(proxy.port, { token: lah, body: '{"model":"x"}' })
    assert.equal(result.status, 429)
    assert.equal(result.body, payload)
    assert.equal(result.headers['x-upstream'], 'yes')
    assert.equal(proxy.stats.upstreamError >= 1, true)
  } finally {
    await proxy.stop()
    await origin.close()
  }
})

test('18791 rejects request bodies larger than 8 MiB', async () => {
  let outboundHits = 0
  const origin = await serveOrigin((req, res) => {
    outboundHits += 1
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  const { proxy, lah } = await startEgress(origin.port)
  try {
    const result = await postMessages(proxy.port, {
      token: lah,
      body: '{}',
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_PROXY_BODY_BYTES + 64),
      },
    })
    assert.equal(result.status, 413)
    assert.match(result.body, /BODY_TOO_LARGE/)
    assert.equal(proxy.stats.tooLarge >= 1, true)
    assert.equal(outboundHits, 0)
  } finally {
    await proxy.stop()
    await origin.close()
  }
})

test('18792 masterProxy streams remote-relay SSE without buffering and destroys upstream on client disconnect', async () => {
  const laneId = '11111111-2222-4333-8444-555555555555'
  const streamPath = `/internal/v3/remote-relay/lanes/${laneId}/stream`

  let releaseSecondChunk
  const secondChunkGate = new Promise((resolve) => { releaseSecondChunk = resolve })
  let firstDeadline
  let closeDeadline
  let timedOut = false
  let upstreamDisconnected
  const upstreamDisconnectedPromise = new Promise((resolve) => { upstreamDisconnected = resolve })
  let requestCount = 0

  const origin = await serveOrigin((req, res) => {
    requestCount += 1
    const currentReq = requestCount
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      if (currentReq === 1) {
        res.write('event: frame\ndata: {"seq":1}\n\n')
        firstDeadline = setTimeout(() => {
          timedOut = true
          releaseSecondChunk()
        }, 3_000)
        void secondChunkGate.then(() => {
          clearTimeout(firstDeadline)
          res.write('event: end\ndata: {"seq":2}\n\n')
          res.end()
        })
        return
      }
      // Second request stays open until client aborts; must detect close promptly.
      res.write('event: heartbeat\ndata: {"seq":1}\n\n')
      const onClose = () => {
        if (!res.writableEnded) upstreamDisconnected()
      }
      res.once('close', onClose)
    })
  })

  const gwToken = createLahGwToken()
  const bridgeToken = createLocalBridgeToken()
  const master = createMasterProxy({
    port: 0,
    lahGwToken: gwToken,
    localBridgeToken: bridgeToken,
    identity: identityWithSession(),
    registerOrigin: `https://127.0.0.1:${origin.port}`,
    spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
    deviceCaPem: pem('ca.crt'),
  })
  await master.start()

  try {
    // 1. Prove chunk 1 is flushed to client BEFORE upstream sends chunk 2 or ends.
    const fullStream = await new Promise((resolve, reject) => {
      let received = ''
      let released = false
      const req = http.request({
        host: '127.0.0.1',
        port: master.port,
        path: streamPath,
        method: 'POST',
        headers: {
          [LOCAL_BRIDGE_HEADER]: bridgeToken,
          'content-type': 'application/json',
        },
      }, (res) => {
        assert.equal(res.statusCode, 200)
        assert.match(String(res.headers['content-type'] || ''), /text\/event-stream/)
        res.on('data', (chunk) => {
          received += chunk.toString('utf8')
          if (!released && received.includes('"seq":1')) {
            released = true
            releaseSecondChunk()
          }
        })
        res.on('end', () => resolve({ received, released }))
      })
      req.on('error', reject)
      req.end('{"afterSeq":0}')
    })
    assert.equal(timedOut, false, 'stream remained buffered until upstream ended')
    assert.equal(fullStream.released, true)
    assert.match(fullStream.received, /"seq":1/)
    assert.match(fullStream.received, /"seq":2/)

    // 2. Prove client abort immediately destroys upstream HTTPS request (no connection leak).
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: master.port,
        path: streamPath,
        method: 'POST',
        headers: {
          [LOCAL_BRIDGE_HEADER]: bridgeToken,
          'content-type': 'application/json',
        },
      }, (res) => {
        res.once('data', () => {
          req.destroy()
          resolve()
        })
      })
      req.on('error', (err) => {
        if (err?.code === 'ECONNRESET') resolve()
        else reject(err)
      })
      req.end('{"afterSeq":0}')
    })

    const disconnectedInTime = await Promise.race([
      upstreamDisconnectedPromise.then(() => true),
      new Promise((resolve) => { closeDeadline = setTimeout(() => resolve(false), 3_000) }),
    ])
    assert.equal(disconnectedInTime, true, 'upstream SSE connection must close promptly when client disconnects')
  } finally {
    clearTimeout(firstDeadline)
    clearTimeout(closeDeadline)
    releaseSecondChunk()
    await master.stop()
    await origin.close()
  }
})
