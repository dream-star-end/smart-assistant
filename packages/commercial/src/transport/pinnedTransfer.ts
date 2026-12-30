import { Agent, type Dispatcher, fetch as undiciFetch } from 'undici'
import type { Readable } from 'node:stream'
import { CONNECT_TIMEOUT_MS, TOTAL_TIMEOUT_MS } from './transferLimits.js'

export interface PinnedAddress {
  ip: string
  family: 4 | 6
}

export { CONNECT_TIMEOUT_MS, TOTAL_TIMEOUT_MS }
export { REMOTE_MCP_CALL_TIMEOUT_MS } from './transferLimits.js'

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void

/**
 * 生成 net/tls `lookup` 覆盖:任何主机名都返回钉死 IP。
 * imapflow / nodemailer 不走 undici,直接 host=IP + tls.servername,不用本函数。
 */
export function makePinnedLookup(pin: PinnedAddress) {
  return (
    _hostname: string,
    options: { all?: boolean } | LookupCallback,
    callback?: LookupCallback,
  ): void => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback
    const all = typeof options === 'object' && options !== null && options.all === true
    if (all) cb(null, [{ address: pin.ip, family: pin.family }])
    else cb(null, pin.ip, pin.family)
  }
}

/**
 * 建一个"钉死 IP"的 undici Agent:TCP 连到 pin.ip,TLS SNI / 证书校验仍用请求
 * URL 里的 hostname(undici 从 URL host 推导 servername;lookup 只改建连地址)。
 * **一次性使用**:调用方用完必须 close()(防 FD 泄漏)。
 */
export function makePinnedDispatcher(pin: PinnedAddress): Dispatcher {
  return new Agent({
    connect: {
      lookup: makePinnedLookup(pin) as never,
      timeout: CONNECT_TIMEOUT_MS,
    },
  })
}

type WireFetch = (input: string, init: Record<string, unknown>) => Promise<Response>
type Transfer = {
  method: string
  headers?: Record<string, string>
  body?: string | Buffer | Readable
  duplex?: 'half'
  signal?: AbortSignal
}

/** The caller owns the dispatcher and its lifetime. Redirects may only be
 * surfaced to the QQ media loop, which vets and re-pins every new destination. */
export function sendPinnedTransfer(
  injected: WireFetch | undefined, url: URL, dispatcher: Dispatcher, transfer: Transfer,
): Promise<Response> {
  const init = { ...transfer, redirect: 'error' as const, dispatcher }
  return injected ? injected(url.toString(), init)
    : undiciFetch(url.toString(), init as never) as unknown as Promise<Response>
}

export function readPinnedMediaHop(
  injected: WireFetch | undefined, url: URL, dispatcher: Dispatcher, signal: AbortSignal,
): Promise<Response> {
  const init = { method: 'GET', redirect: 'manual' as const, dispatcher, signal }
  return injected ? injected(url.toString(), init)
    : undiciFetch(url.toString(), init as never) as unknown as Promise<Response>
}
