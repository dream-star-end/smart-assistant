import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici'

/** Construct the two matching wire dependencies together. The resolver owns
 * the agent lifecycle and chooses each request's original account route. */
export function boxAccountTransport() {
  return {
    makeProxyAgent: (uri: string) => new ProxyAgent(uri),
    fetch: (url: string, init: RequestInit, dispatcher: Dispatcher | undefined) => undiciFetch(url,
      { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>,
  }
}
