import { type Dispatcher, request } from 'undici'
import { GROK_USAGE_REQUEST_TIMEOUT_MS } from './transferLimits.js'

export const ANTIGRAVITY_QUOTA_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com'
/**
 * Google only returns the current tier and project to the Antigravity client:
 * without this user-agent loadCodeAssist answers allowedTiers/ineligibleTiers
 * only (no project), so the quota call cannot be made. Matches the pinned CLI.
 */
export const ANTIGRAVITY_QUOTA_USER_AGENT =
  'antigravity/cli/1.6.4 (aidev_client; os_type=linux; arch=amd64; cl=1051926885; auth_method=consumer)'
const TIMEOUT_MS = 8_000

export async function readAntigravityQuota(
  path: string,
  token: string,
  body: unknown,
  dispatcher: Dispatcher,
  requestFn: typeof request = request,
  acceptLanguage?: string,
): Promise<{ status: number; json: unknown }> {
  const res = await requestFn(`${ANTIGRAVITY_QUOTA_BASE_URL}${path}`, {
    method: 'POST',
    dispatcher,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': ANTIGRAVITY_QUOTA_USER_AGENT,
      'accept-language': acceptLanguage ?? 'en-US,en;q=0.9',
    },
    body: JSON.stringify(body),
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
  })
  const text = await res.body.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    /* non-JSON error body */
  }
  return { status: res.statusCode, json }
}

export const GROK_USAGE_UPSTREAM_BASE_URL = 'https://cli-chat-proxy.grok.com/v1'

export async function readGrokUsage(
  path: string,
  args: { accessToken: string; dispatcher?: Dispatcher; requestFn?: typeof request; timeoutMs?: number },
  buildGrokUsageHeaders: (token: string) => Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const requestFn = args.requestFn ?? request
  const res = await requestFn(`${GROK_USAGE_UPSTREAM_BASE_URL}${path}`, {
    method: 'GET',
    headers: buildGrokUsageHeaders(args.accessToken),
    ...(args.dispatcher ? { dispatcher: args.dispatcher } : {}),
    headersTimeout: args.timeoutMs ?? GROK_USAGE_REQUEST_TIMEOUT_MS,
    bodyTimeout: args.timeoutMs ?? GROK_USAGE_REQUEST_TIMEOUT_MS,
  })
  const text = await res.body.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: res.statusCode, body }
}
