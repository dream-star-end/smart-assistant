import { TURN_PROMPT_SCOPE_HEADER } from '@openclaude/protocol/promptPrivacy'

// Only the fixed Master sync route. Full reconciliation and identity-only
// admission use different headers and deadlines; never interchange them.
export function requestMarketplaceSync(
  base: string,
  token: string,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`${base.replace(/\/+$/, '')}/internal/v3/marketplace/sync`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal,
  })
}

export function requestIdentityProjection(
  base: string,
  token: string,
  scope?: string,
): Promise<Response> {
  return fetch(`${base.replace(/\/+$/, '')}/internal/v3/marketplace/sync`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-oc-identity-only': '1',
      ...(scope ? { [TURN_PROMPT_SCOPE_HEADER]: scope } : {}),
    },
    signal: AbortSignal.timeout(10_000),
  })
}
