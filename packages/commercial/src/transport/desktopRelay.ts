import { request, type IncomingMessage } from 'node:http'

// Private relay.sock only. Never pool connections across desktop lanes.
export function postToDesktopRelay(
  socketPath: string, subPath: string, length: number,
  onResponse: (res: IncomingMessage) => void,
) {
  return request({
    socketPath, agent: false, method: 'POST', path: `/${subPath}`,
    headers: { 'content-type': 'application/json', 'content-length': String(length) },
  }, onResponse)
}
