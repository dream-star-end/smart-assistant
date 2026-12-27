import { createConnection, createServer } from 'node:net'

export const BROKER_SOCKET = '/run/oc-browser-broker/tls.sock'

export interface BrokerProxyHandle {
  proxy: string
  close(): Promise<void>
}

export function brokerFrame(token: string, host: string, port: number): Buffer {
  const body = Buffer.from(JSON.stringify({ token, host, port }))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export async function openBrokerProxy(
  token: string,
  allowedHosts: ReadonlySet<string>,
): Promise<BrokerProxyHandle> {
  const server = createServer((client) => {
    client.setTimeout(15_000, () => {
      client.destroy()
    })
    let pending = Buffer.alloc(0)
    const readConnect = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk])
      if (pending.length > 8192) {
        client.destroy()
        return
      }
      const end = pending.indexOf('\r\n\r\n')
      if (end < 0) return
      client.off('data', readConnect)
      const first = pending.subarray(0, end).toString('ascii').split('\r\n')[0] || ''
      const match = /^CONNECT ([a-z0-9.-]+):(443) HTTP\/1\.[01]$/.exec(first)
      const host = match ? match[1] : ''
      if (!host || !allowedHosts.has(host)) {
        client.destroy()
        return
      }
      const tunnel = createConnection(BROKER_SOCKET)
      let acknowledged = false
      tunnel.once('connect', () => {
        tunnel.write(brokerFrame(token, host, 443))
      })
      tunnel.once('data', (ack: Buffer) => {
        if (ack.length < 1 || ack[0] !== 0) {
          client.destroy()
          return
        }
        acknowledged = true
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const remainder = pending.subarray(end + 4)
        if (remainder.length) tunnel.write(remainder)
        if (ack.length > 1) client.write(ack.subarray(1))
        client.pipe(tunnel).pipe(client)
      })
      const close = (): void => {
        client.destroy()
        tunnel.destroy()
      }
      tunnel.once('error', close)
      tunnel.once('close', () => {
        if (acknowledged) client.end()
        else close()
      })
      client.once('error', close)
      client.once('close', () => {
        tunnel.destroy()
      })
    }
    client.on('data', readConnect)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('relay')
  return {
    proxy: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}
