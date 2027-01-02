#!/usr/bin/env node
/**
 * Stub gateway child for Host tests. Binds loopback, echoes local-bridge,
 * healthz capabilities, optional /ws upgrade.
 */
import fs from 'node:fs'
import http from 'node:http'
import { attachWssUpgrade } from '../../src/tunnel/wss.mjs'

const port = Number(process.env.OPENCLAUDE_GATEWAY_PORT || process.env.PORT || 18789)
const bind = process.env.OPENCLAUDE_GATEWAY_BIND || '127.0.0.1'
const caps = String(process.env.STUB_HEALTHZ_CAPS || 'durable-turn-dispatch-v1')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const crashAfter = Number(process.env.STUB_CRASH_AFTER_MS || 0)

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/healthz') {
    const body = JSON.stringify({
      ok: true,
      capabilities: caps,
      desktopExecution: {
        version: 1, routes: 1, bootId: process.env.OC_DESKTOP_BOOT_ID,
        workspace: true, nativeTools: true, authority: true,
      },
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
    return
  }
  if (url.pathname === '/env-probe') {
    const body = JSON.stringify({
      hasTrust: Object.prototype.hasOwnProperty.call(process.env, 'OPENCLAUDE_TRUST_BRIDGE_IP'),
      hasCid: Object.prototype.hasOwnProperty.call(process.env, 'OC_CONTAINER_ID'),
      hasNonce: Object.prototype.hasOwnProperty.call(process.env, 'OC_BRIDGE_NONCE'),
      hasBridge: Boolean(process.env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN),
      bind: process.env.OPENCLAUDE_GATEWAY_BIND || null,
      master: process.env.OPENCLAUDE_V3_MASTER_BASE_URL || null,
      tokenPrefix: String(process.env.OPENCLAUDE_V3_CONTAINER_TOKEN || '').slice(0, 10),
      tokenIsOcV3: String(process.env.OPENCLAUDE_V3_CONTAINER_TOKEN || '').startsWith('oc-v3.'),
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
    return
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'x-echo-bridge': req.headers['x-openclaude-local-bridge'] || '',
      'x-echo-path': url.pathname,
    })
    res.end(Buffer.concat(chunks).length ? Buffer.concat(chunks) : Buffer.from('gateway-ok'))
  })
})

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  attachWssUpgrade(req, socket, head, {
    onOpen(ws) {
      ws.on('message', (data, isBinary) => {
        if (isBinary) ws.sendBinary(data)
        else ws.sendText(data.toString('utf8'))
      })
    },
  })
})

server.listen({ host: bind, port, exclusive: true }, () => {
  if (process.send) process.send({ type: 'listening', port })
})

if (crashAfter > 0) {
  setTimeout(() => process.exit(2), crashAfter).unref?.()
}

let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  server.close(() => process.exit(0))
  server.closeAllConnections?.()
  setTimeout(() => process.exit(0), 200).unref?.()
}

function readCurrentPpid() {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync('/proc/self/stat', 'utf8')
      const rparen = stat.lastIndexOf(')')
      if (rparen !== -1) {
        const ppid = Number(stat.slice(rparen + 2).split(' ')[1])
        if (Number.isInteger(ppid) && ppid > 0) return ppid
      }
    } catch { /* fallback to kill(0) */ }
  }
  return process.ppid
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
if (process.send) {
  process.on('disconnect', shutdown)
}

// Exit promptly if the parent test runner or hostMain is SIGKILL'd and this
// fixture is reparented to init/subreaper or its original parent disappears.
const initialPpid = process.ppid
if (initialPpid > 1) {
  const parentWatch = setInterval(() => {
    if (readCurrentPpid() !== initialPpid) {
      shutdown()
      return
    }
    try {
      process.kill(initialPpid, 0)
    } catch (err) {
      if (err && err.code === 'ESRCH') shutdown()
    }
  }, 500)
  parentWatch.unref?.()
}
