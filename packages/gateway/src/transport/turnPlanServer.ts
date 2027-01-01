import { once } from 'node:events'
import { join } from 'node:path'
import { createServer, type Socket } from 'node:net'

const MAX_CONNECTIONS = 128 // limit-registered: gateway.turn_plan.connections
const MAX_FRAME_BYTES = 512 // limit-registered: gateway.turn_plan.frame_bytes
const MAX_ARGUMENTS = 16 // limit-registered: gateway.turn_plan.arguments
const IDLE_TIMEOUT_MS = 90_000 // limit-registered: gateway.turn_plan.idle_ms
const DRAIN_TIMEOUT_MS = 12 * 60 * 60_000 // limit-registered: gateway.turn_plan.drain_ms

interface PlanSocketOptions {
  directory: string
  nonce: string
  digest: string
  published(): Promise<boolean>
  plan(args: readonly number[]): number[]
  idleMs?: number
  drainMs?: number
}

function handle(socket: Socket, opts: PlanSocketOptions, hello: string): void {
  // Only complete requests renew the lease; trickled bytes can't keep it alive.
  const idle = setTimeout(() => socket.destroy(), opts.idleMs ?? IDLE_TIMEOUT_MS)
  socket.once('close', () => clearTimeout(idle))
  socket.on('error', () => socket.destroy())
  // Do not buffer anything from an unadmitted peer in application memory.
  socket.pause()
  void opts.published().then(ok => {
    if (!ok || socket.destroyed || !socket.write(hello)) return socket.destroy()
    let tail = ''
    socket.on('data', (chunk: Buffer) => {
      // Latin-1 preserves exact byte length. Valid requests are ASCII only.
      const input = tail + chunk.toString('latin1')
      let start = 0
      for (;;) {
        const end = input.indexOf('\n', start)
        if (end < 0) {
          if (input.length - start > MAX_FRAME_BYTES) return socket.destroy()
          tail = input.slice(start)
          return
        }
        if (end - start > MAX_FRAME_BYTES) return socket.destroy()
        const line = input.slice(start, end)
        start = end + 1
        try {
          let reply = 'pong'
          if (line !== 'ping') {
            const args: unknown = JSON.parse(line)
            if (!Array.isArray(args) || args.length > MAX_ARGUMENTS ||
                !args.every(x => Number.isSafeInteger(x) && x >= 0)) return socket.destroy()
            reply = JSON.stringify(opts.plan(args))
          }
          if (!socket.write(reply + '\n')) return socket.destroy()
          idle.refresh()
        } catch {
          // This endpoint has no messages, credentials or dispatch authority.
          // Malformed requests cannot reach any other connection or the logs.
          return socket.destroy()
        }
      }
    })
    socket.resume()
  }).catch(() => socket.destroy())
}

export async function listenTurnPlans(opts: PlanSocketOptions) {
  const hello = `hello ${opts.nonce} ${opts.digest}\n`
  const peers = new Set<Socket>()
  const server = createServer(socket => {
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
    handle(socket, opts, hello)
  })
  server.maxConnections = MAX_CONNECTIONS
  server.listen({ path: join(opts.directory, 'turn.sock') })
  await once(server, 'listening')
  let deadline: ReturnType<typeof setTimeout> | undefined
  const closed = new Promise<void>(resolve => server.once('close', () => {
    clearTimeout(deadline)
    resolve()
  }))
  function retire() {
    if (!server.listening) return
    // Closing the listener leaves previously pinned turns alone. A peer that
    // never stops pinging can't retain an obsolete container indefinitely.
    deadline = setTimeout(() => {
      for (const socket of peers) socket.destroy()
    }, opts.drainMs ?? DRAIN_TIMEOUT_MS)
    server.close()
  }
  server.on('error', retire)
  return { closed, retire }
}
