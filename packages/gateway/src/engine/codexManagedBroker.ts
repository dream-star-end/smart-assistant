import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { createAdmissionListener } from '../transport/managedSocket.js'
import { endpoint, maxFrame, spawnCall } from './codexManagedWire.js'

/** One Linux abstract socket, one process, one turn. No files, HTTP routes,
 * inherited bearer secrets or probe credentials. A lost reply never refunds
 * a reservation: only actual member evidence can settle an in-flight hold. */
export async function openManagedBroker(allow: (call: Record<string, unknown>) => boolean) {
  if (process.platform !== 'linux') throw new Error('CODEX_MANAGED_PLATFORM')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  let closed = false
  const sockets = new Set<Socket>()
  const server = createAdmissionListener(socket => {
    if (closed) return socket.destroy()
    sockets.add(socket)
    const timer = setTimeout(() => socket.destroy(), 1500)
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket) })
    socket.once('error', () => socket.destroy())
    const chunks: Buffer[] = []
    socket.on('data', chunk => {
      if (socket.bytesRead > maxFrame) socket.destroy()
      else chunks.push(chunk)
    })
    socket.once('end', () => {
      if (closed || socket.destroyed) return socket.destroy()
      try {
        const frame = Buffer.concat(chunks)
        const { nonce, call } = JSON.parse(frame.toString('utf8'))
        if (/^[a-f0-9]{48}$/.test(nonce) && spawnCall(call) && allow(call) === true) {
          socket.end(sign(null, frame, privateKey))
          return
        }
      } catch { /* malformed request or lost authority */ }
      socket.end()
    })
  })
  function close() {
    if (closed) return
    closed = true
    server.close()
    for (const s of sockets) s.destroy()
  }
  server.listen(endpoint(key))
  await once(server, 'listening')
  server.on('error', close)
  return { key, close }
}
