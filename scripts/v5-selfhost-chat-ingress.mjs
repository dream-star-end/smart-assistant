// OCV5-1330: independent private chat transport. No PG, user lookup, dispatch,
// billing or listening TCP port. Only the ordinary upstream may admit work.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'

const helper = fileURLToPath(new URL('./lib/selfhost-chat-fd.py', import.meta.url))
const bridge = '/ws/user-chat-bridge'
const renew = '/ws/user-chat-renew'
const maxPayload = 16 * 1024 * 1024
const maxHeld = 4 * 1024 * 1024
const restart = 4509

function readRoute(controlSocket) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath: controlSocket, path: '/status', agent: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', part => {
        body += part
        if (body.length > 8192) req.destroy(new Error('oversize status'))
      })
      res.once('end', () => {
        try {
          const { ok, slot, generation } = JSON.parse(body)
          if (res.statusCode !== 200 || ok !== true || !['A', 'B'].includes(slot) ||
              !Number.isSafeInteger(generation) || generation < 1) throw new Error('invalid route')
          resolve({ slot, generation })
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.setTimeout(1500, () => req.destroy(new Error('status timeout')))
  })
}

function controlFrame(data, binary) {
  if (binary || data.length > 512) return
  try { return JSON.parse(data.toString()) } catch { return undefined }
}

function relay(client, initialBearer, agent, { port, controlSocket, deadlineMs, observe, challenges }) {
  const connection = randomUUID()
  let upstream, deadline, route, cancelChallenge
  function report(event, code) {
    observe({ event, connection, slot: route?.slot, generation: route?.generation, code, held: pending.length })
  }
  let phase = 'connecting'
  const pending = []
  let bytes = 0

  function finish(code = restart, reason = 'server_restart') {
    if (phase === 'closed') return
    report('closed', code)
    phase = 'closed'
    clearTimeout(deadline)
    cancelChallenge?.()
    pending.length = 0
    if (client.readyState === WebSocket.OPEN) {
      if (code === 1005 || code === 1006 || code === 1015) client.terminate()
      else client.close(code, reason)
    }
    if (upstream?.readyState === WebSocket.OPEN) upstream.close()
    else if (upstream?.readyState === WebSocket.CONNECTING) upstream.terminate()
  }

  function send(dest, data, binary = false) {
    if (phase === 'closed') return
    if (dest?.readyState !== WebSocket.OPEN || dest.bufferedAmount >= maxHeld) return finish()
    dest.send(data, { binary }, err => { if (err) finish() })
  }

  function release() {
    clearTimeout(deadline)
    phase = 'live'
    bytes = 0
    // Remove BEFORE send. Even an ambiguous write must never be sent again.
    for (const [data, binary] of pending.splice(0)) send(upstream, data, binary)
  }

  client.on('error', () => finish())
  client.once('close', () => finish())
  client.on('message', (data, binary) => {
    if (phase === 'closed') return
    if (phase === 'live') return send(upstream, data, binary)
    const frame = controlFrame(data, binary)
    if (frame?.type === 'ping' && Number.isSafeInteger(frame.id)) {
      return send(client, JSON.stringify({ type: 'pong', id: frame.id }))
    }
    if (phase !== 'initial' && !binary && data.length <= maxHeld) {
      let hello
      try { hello = JSON.parse(data.toString()) } catch { /* ordinary opaque payload */ }
      if (hello?.type === 'inbound.hello') {
        // Unstamped or stale snapshots must not replace the new cursor later.
        if (phase !== 'hello' || !Array.isArray(hello.peers) || hello.ingressGeneration !== route.generation) return
        delete hello.ingressGeneration
        send(upstream, JSON.stringify(hello))
        if (phase !== 'closed') {
          report('resubscribed')
          release()
        }
        return
      }
    }
    bytes += data.length
    if (pending.length >= 128 || bytes > maxHeld) return finish()
    pending.push([data, binary])
  })

  function requestBearer(generation) {
    const nonce = randomUUID().replaceAll('-', '')
    return new Promise(resolve => {
      const settle = bearer => {
        challenges.delete(nonce)
        cancelChallenge = undefined
        resolve(bearer)
      }
      challenges.set(nonce, settle)
      cancelChallenge = () => settle(undefined)
      send(client, JSON.stringify({ type: 'sys.chat_renew', nonce, generation }))
    })
  }

  async function attach(previous, originalCode, originalReason) {
    phase = previous ? 'connecting' : 'initial'
    deadline = setTimeout(finish, deadlineMs)
    const next = await readRoute(controlSocket)
    if (phase === 'closed') return
    // No reconnect to a fenced or ambiguous slot. No search for a target,
    // retries of the same generation, or policy/authority error substitution.
    if (previous && (next.generation <= previous.generation || previous.slot === next.slot)) {
      return finish(originalCode, originalReason)
    }
    route = next
    let bearer = initialBearer
    if (previous && challenges) {
      bearer = await requestBearer(next.generation)
      if (!bearer || phase === 'closed') return
      const confirmed = await readRoute(controlSocket)
      if (phase === 'closed') return
      if (confirmed.generation !== next.generation || confirmed.slot !== next.slot) return finish()
      report('renewed')
    }
    if (challenges) initialBearer = undefined
    // Fixed loopback target, fresh authentication at each Master. Never use a
    // client-controlled URL, cookies, forwarded identity or status-supplied ports.
    const ws = new WebSocket('ws://127.0.0.1:' + port + bridge + '?via=chat-v1', ['bearer', bearer], {
      handshakeTimeout: 4000, perMessageDeflate: false, maxPayload, followRedirects: false,
      headers: { 'User-Agent': agent },
    })
    upstream = ws
    ws.on('error', () => { /* close owns the outcome */ })
    ws.on('message', (data, binary) => {
      if (ws !== upstream || phase === 'closed') return
      const marker = controlFrame(data, binary)
      if (marker?.type === 'sys.chat_renew' || marker?.type === 'sys.chat_reattach') return
      if (marker?.type !== 'sys.chat_attached') return send(client, data, binary)
      if (phase !== (previous ? 'connecting' : 'initial') || marker.slot !== next.slot) return finish()
      if (!previous) {
        report('attached')
        return release()
      }
      report('changed')
      phase = 'hello'
      // The browser owns its cursor and in-flight list, not this transport.
      send(client, JSON.stringify({ type: 'sys.chat_reattach', generation: next.generation }))
    })
    ws.once('close', (code, reason) => {
      if (ws !== upstream || phase === 'closed') return
      upstream = undefined
      if (phase !== 'live' || !(code === 1006 ||
          (code === restart && reason.toString() === 'server_restart'))) return finish(code, reason)
      void attach(next, code, reason).catch(() => finish())
    })
  }
  void attach().catch(() => finish())
}

export async function startChatIngress({
  directory, controlSocket = '/run/openclaude-v5-selfhost/frontdoor.sock',
  port = 18790, deadlineMs = 12000, observe = () => {},
}) {
  const dir = fs.lstatSync(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new Error('private directory required')
  const endpoint = path.join(directory, 'bridge.sock')
  const marker = path.join(directory, 'accepting')
  const readyForRenewal = path.join(directory, 'renew-ready')
  const handoff = path.join(directory, 'handoff.sock')
  if ([marker, handoff, readyForRenewal].some(p => fs.existsSync(p))) throw new Error('existing listener or marker')
  const challenges = new Map()
  let draining = false
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload })
  const server = http.createServer((_req, res) => res.writeHead(404).end())
  server.on('upgrade', (req, socket, head) => {
    const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map(v => v.trim())
    if (protocols[0] !== 'bearer' || !protocols.at(-1)) return socket.destroy()
    if (req.url === renew) {
      if (protocols.length !== 3 || !/^r-[a-f0-9]{32}$/.test(protocols[1])) return socket.destroy()
      const accept = challenges.get(protocols[1].slice(2))
      if (!accept) return socket.destroy()
      // No relay, input handling or business admission on the proof channel.
      return wss.handleUpgrade(req, socket, head, proof => {
        proof.on('error', () => {})
        accept(protocols[2])
        proof.close(1000)
      })
    }
    const renewable = protocols.length === 3 && protocols[1] === 'chat-renew-v1'
    if (draining || req.url !== bridge || (!renewable && protocols.length !== 2) ||
        wss.clients.size >= 64) return socket.destroy()
    wss.handleUpgrade(req, socket, head, client => {
      relay(client, protocols.at(-1), req.headers['user-agent'] || '', {
        port, controlSocket, deadlineMs, observe, challenges: renewable ? challenges : undefined,
      })
    })
  })
  server.listen(endpoint)
  await once(server, 'listening')
  fs.chmodSync(endpoint, 0o600)
  const child = spawn('/usr/bin/python3', ['-IS', helper, 'serve', directory], {
    stdio: ['ignore', 'pipe', 'inherit'], env: {},
  })
  const drain = () => {
    draining = true
    fs.rmSync(marker, { force: true })
  }
  let closing = false
  const exit = once(child, 'exit')
  const close = async (graceful = false) => {
    if (closing) return
    closing = true
    drain()
    // Keep proof upgrades available to draining connections until they leave.
    if (graceful) await Promise.all([...wss.clients].map(ws => new Promise(done => ws.once('close', done))))
    fs.rmSync(readyForRenewal, { force: true })
    server.close()
    server.closeAllConnections()
    if (!graceful) for (const client of wss.clients) client.terminate()
    await new Promise(resolve => wss.close(resolve))
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exit.catch(() => {})
    fs.rmSync(handoff, { force: true })
  }
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), exit])
    if (ready[0]?.toString().trim() !== 'ready') throw new Error('handoff listener unavailable')
    fs.writeFileSync(readyForRenewal, '', { mode: 0o600, flag: 'wx' })
    fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx' })
  } catch (err) {
    await close()
    throw err
  }
  return { close, exit, drain, active: () => wss.clients.size }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const service = await startChatIngress({
    directory: '/run/openclaude-v5-selfhost-chat',
    observe: record => console.info(JSON.stringify({ service: 'chat-ingress', ...record })),
  })
  let stopping = false
  process.on('SIGUSR1', service.drain)
  process.on('SIGTERM', () => {
    if (stopping) return
    stopping = true
    void service.close(true)
  })
  await service.exit
  if (!stopping) {
    await service.close()
    process.exitCode = 1
  }
}
