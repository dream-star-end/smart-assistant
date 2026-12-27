import { Socket, isIPv4 } from 'node:net'
import type { Duplex } from 'node:stream'

export function isLocalChatSocket(socket: Duplex): socket is Socket {
  return socket instanceof Socket && socket.remoteAddress === '127.0.0.1' &&
    socket.localAddress === '127.0.0.1'
}

export function matchesPinnedDesktopOrigin(ip: string, origin: unknown): origin is string {
  return isIPv4(ip) && origin === `https://${ip}`
}
