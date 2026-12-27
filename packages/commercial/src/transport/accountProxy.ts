// Keep the optional proxy backend lazy; only validated candidate URLs reach
// this transport. The caller retains the configured URL cache and retry policy.
export async function createResearchProxy(u: string): Promise<typeof fetch> {
  const { ProxyAgent, fetch: undiciFetch } = await import('undici')
  const agent = new ProxyAgent(u)
  return (input, init) =>
    undiciFetch(input as never, { ...init, dispatcher: agent } as never) as unknown as Promise<Response>
}
