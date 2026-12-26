// The hook is a separate process. Keep this module and its imports Node-only.
import { createConnection, createServer, type Socket } from 'node:net'
import { verify, type KeyObject } from 'node:crypto'

export const endpoint = (key: string) => '\0oc-codex-' + key

export function createAdmissionListener(accept: (socket: Socket) => void) {
  const server = createServer({ allowHalfOpen: true }, accept)
  server.maxConnections = 8
  return server
}

export function requestAdmissionSignature(key: string, frame: Buffer, publicKey: KeyObject) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection(endpoint(key))
    const timer = setTimeout(() => socket.destroy(), 1800)
    const bytes: Buffer[] = []
    socket.once('error', () => socket.destroy())
    socket.once('close', () => { clearTimeout(timer); resolve(false) })
    socket.on('data', chunk => {
      if (socket.bytesRead > 64) socket.destroy()
      else bytes.push(chunk)
    })
    socket.once('end', () => {
      const signature = Buffer.concat(bytes)
      resolve(signature.length === 64 && verify(null, frame, publicKey, signature))
    })
    socket.end(frame)
  })
}
