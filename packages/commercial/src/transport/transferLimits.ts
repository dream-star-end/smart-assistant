import { createLimitRegistry } from '@openclaude/kernel'

// These are wire deadlines, not retry counts or overall business deadlines.
// Keep connect and total time separate: DNS and body reads use the latter.
const limits = createLimitRegistry()
limits.registerMany([
  {
    id: 'commercial.account_usage.cursor_request_timeout_ms', value: 15_000,
    domain: 'commercial.account_usage', owner: 'commercial-accounts',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Bound each Cursor usage endpoint independently while retaining other available surfaces',
  },
  {
    id: 'commercial.account_http.refresh_timeout_ms', value: 30_000,
    domain: 'commercial.account_http', owner: 'commercial-accounts',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Abort a stalled OAuth token exchange before it indefinitely occupies an account refresh slot',
  },
  {
    id: 'commercial.account_usage.grok_request_timeout_ms', value: 15_000,
    domain: 'commercial.account_usage', owner: 'commercial-accounts',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Bound each Grok usage request header and body wait so a stalled surface reports an error',
  },
  {
    id: 'commercial.pinned_transfer.connect_timeout_ms', value: 10_000,
    domain: 'commercial.pinned_transfer', owner: 'commercial-connectors',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Fail an unresponsive pinned socket without waiting for the entire connector operation budget',
  },
  {
    id: 'commercial.pinned_transfer.remote_mcp_call_timeout_ms', value: 90_000,
    domain: 'commercial.pinned_transfer', owner: 'commercial-connectors',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Bound a remote MCP tool invocation across initialization and dispatch, not its shorter discovery probe',
  },
  {
    id: 'commercial.pinned_transfer.total_timeout_ms', value: 60_000,
    domain: 'commercial.pinned_transfer', owner: 'commercial-connectors',
    unit: 'ms', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Abort pinned HTTPS work under one deadline spanning DNS validation and the request',
  },
])

export const CURSOR_USAGE_REQUEST_TIMEOUT_MS = limits.resolve('commercial.account_usage.cursor_request_timeout_ms')
export const REFRESH_FETCH_TIMEOUT_MS = limits.resolve('commercial.account_http.refresh_timeout_ms')
export const GROK_USAGE_REQUEST_TIMEOUT_MS = limits.resolve('commercial.account_usage.grok_request_timeout_ms')
export const CONNECT_TIMEOUT_MS = limits.resolve('commercial.pinned_transfer.connect_timeout_ms')
export const REMOTE_MCP_CALL_TIMEOUT_MS = limits.resolve('commercial.pinned_transfer.remote_mcp_call_timeout_ms')
export const TOTAL_TIMEOUT_MS = limits.resolve('commercial.pinned_transfer.total_timeout_ms')
