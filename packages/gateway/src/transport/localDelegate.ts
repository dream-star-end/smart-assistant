// Local only. The caller retains the admission context and retry decision.
export async function postLocalDelegate(
  port: number | string, targetAgentId: string, context: Record<string, string>,
  body: Record<string, unknown>, originAgentId: string,
) {
  return fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(targetAgentId)}/delegate`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', ...context },
    body: JSON.stringify({ ...body, allowSelf: targetAgentId === originAgentId }),
  })
}
