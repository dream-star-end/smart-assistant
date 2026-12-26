import { createServer, connect, type Server as NetServer, type Socket } from 'node:net'
import { unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

function probeAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socketPath)
    const done = (alive: boolean) => {
      probe.destroy()
      resolve(alive)
    }
    probe.once('connect', () => done(true))
    probe.once('error', () => done(false))
  })
}

async function listenExclusive(srv: NetServer, socketPath: string): Promise<'listening' | 'already-running'> {
  const tryListen = () =>
    new Promise<'ok' | 'inuse'>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        srv.off('listening', onListening)
        if (err.code === 'EADDRINUSE') resolve('inuse')
        else reject(err)
      }
      const onListening = () => {
        srv.off('error', onError)
        resolve('ok')
      }
      srv.once('error', onError)
      srv.once('listening', onListening)
      srv.listen(socketPath)
    })
  if ((await tryListen()) === 'ok') return 'listening'
  if (await probeAlive(socketPath)) return 'already-running'
  // Stale socket file from a crashed daemon.
  try {
    unlinkSync(socketPath)
  } catch {
    /* raced with another cleaner */
  }
  if ((await tryListen()) === 'ok') return 'listening'
  return 'already-running'
}

export async function openDaemonSocket(
  path: string, accept: (socket: Socket) => void, ensurePrivate: (dir: string) => void,
) {
  const srv = createServer(accept)
  ensurePrivate(dirname(path))
  const status = await listenExclusive(srv, path)
  return { srv, status }
}
