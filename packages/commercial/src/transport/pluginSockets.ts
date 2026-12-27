/** Socket lifecycle for both Unix plugin brokers. These functions never
 * choose a hostname, authenticate a frame, or change socket permissions. */
import { createConnection, createServer, type Server, type Socket } from 'node:net'

export function connectPinnedIpv4(host: string, port: number): Socket {
  return createConnection({ host, port, family: 4 })
}

export function createBrokerSocket(onConnection: (socket: Socket) => void): Server {
  return createServer(onConnection)
}

export function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolveListen, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(socketPath, () => {
      server.off('error', onError)
      resolveListen()
    })
  })
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()))
}
