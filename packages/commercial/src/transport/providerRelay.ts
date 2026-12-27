import type { Readable } from 'node:stream'
import { request, type Dispatcher } from 'undici'

// Relays have admitted a specific path and chosen an account. Credential
// acquisition, token lifetime, handoff, and retries stay with the caller.
// Every send uses that attempt's dispatcher, not a previous account's.
type RelayRoute = { dispatcher: Dispatcher; headers: Record<string, string> }

export function grokRelayTransport(
  injected: typeof request | undefined, base: string, suffix: string, search: string,
) {
  const url = base + suffix + search
  const send = injected ?? request
  return (route: RelayRoute & { method: 'GET' | 'POST'; signal: AbortSignal }, body?: Readable | Buffer) =>
    send(url, { ...route, body })
}

export function sendAntigravityRelay(
  injected: typeof request | undefined, base: string, rpc: string, search: string,
  method: 'GET' | 'POST', attempt: RelayRoute & { body?: Buffer },
) {
  return (injected ?? request)(`${base}/v1internal:${rpc}${search}`, {
    method, dispatcher: attempt.dispatcher, headers: attempt.headers, body: attempt.body,
  })
}

export function sendZcodeRelay(
  injected: typeof request | undefined, endpoint: string,
  input: { key: string; anthropicVersion: string; accept?: string; body: Buffer; dispatcher: Dispatcher; signal: AbortSignal },
) {
  return (injected ?? request)(endpoint, {
    method: 'POST',
    headers: {
      'x-api-key': input.key,
      authorization: `Bearer ${input.key}`,
      'anthropic-version': input.anthropicVersion,
      'content-type': 'application/json',
      accept: typeof input.accept === 'string' ? input.accept : 'application/json',
    },
    body: input.body,
    dispatcher: input.dispatcher,
    signal: input.signal,
  })
}
