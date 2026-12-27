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

/** Frames supply a path and headers, never the local connection target. */
export function openDesktopMuxRequest(
  origin: URL, frame: { path: string; method: string; headers: Record<string, string> },
  onResponse: (response: IncomingMessage) => void,
) {
  return request({
    hostname: origin.hostname,
    port: origin.port,
    path: frame.path,
    method: frame.method,
    headers: frame.headers,
  }, onResponse)
}
