/**
 * OCP-01 LimitRegistry declarations for the web-context MCP server (`mcpWebContextServer.ts`).
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

export const MCP_WEB_CONTEXT_LIMIT_IDS = {
  defaultTimeoutMs: 'mcp_web_context.child.default_timeout_ms',
  proxySocketTimeoutMs: 'mcp_web_context.proxy.socket_timeout_ms',
  minTimeoutMs: 'mcp_web_context.child.min_timeout_ms',
  maxTimeoutMs: 'mcp_web_context.child.max_timeout_ms',
  defaultMaxOutputChars: 'mcp_web_context.output.default_max_chars',
  maxOutputChars: 'mcp_web_context.output.max_chars',
  defaultMaxFileBytes: 'mcp_web_context.file.default_max_bytes',
  childStdoutCap: 'mcp_web_context.child.stdout_cap_bytes',
  childStderrCap: 'mcp_web_context.child.stderr_cap_bytes',
} as const

export const MCP_WEB_CONTEXT_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.defaultTimeoutMs,
    domain: 'gateway.mcp_web_context',
    tier: 'L2_budget',
    unit: 'ms',
    rationale: 'Default 150s parser/extraction deadline balances heavy PDF/JS pages against agent turn latency',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: true,
    value: 150_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.proxySocketTimeoutMs,
    domain: 'gateway.mcp_web_context',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Keep the proxy idle socket budget independent of the static page download window',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: false,
    value: 25_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.minTimeoutMs,
    domain: 'gateway.mcp_web_context',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Floor timeout at 3s so caller-supplied tiny values do not abort healthy parser cold starts',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: false,
    value: 3_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.maxTimeoutMs,
    domain: 'gateway.mcp_web_context',
    tier: 'L0_physical',
    unit: 'ms',
    rationale: 'Hard 300s ceiling on parser subprocesses to prevent hung Chromium/PDF children from leaking slots',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: true,
    value: 300_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.defaultMaxOutputChars,
    domain: 'gateway.mcp_web_context',
    tier: 'L2_budget',
    unit: 'chars',
    rationale: 'Default inline extracted markdown cap (24k chars) protects model context window while spilling overflow',
    onHit: 'truncate_with_ref',
    owner: 'gateway-runtime',
    tunable: true,
    value: 24_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.maxOutputChars,
    domain: 'gateway.mcp_web_context',
    tier: 'L2_budget',
    unit: 'chars',
    rationale: 'Upper bound (64k chars) on caller-requested inline preview length before artifact offload takes over',
    onHit: 'truncate_with_ref',
    owner: 'gateway-runtime',
    tunable: true,
    value: 64_000,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.defaultMaxFileBytes,
    domain: 'gateway.mcp_web_context',
    tier: 'L2_budget',
    unit: 'bytes',
    rationale: 'Default 25 MiB local document parse ceiling bounds parser memory and CPU per invocation',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: true,
    value: 25 * 1024 * 1024,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.childStdoutCap,
    domain: 'gateway.mcp_web_context',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale: 'Hard 4 MiB stdout ceiling kills runaway parser child output before exhausting gateway heap',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: true,
    value: 4 * 1024 * 1024,
  }),
  Object.freeze({
    id: MCP_WEB_CONTEXT_LIMIT_IDS.childStderrCap,
    domain: 'gateway.mcp_web_context',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale: 'Cap retained child stderr buffer at 64 KiB so verbose diagnostics cannot bloat error messages or heap',
    onHit: 'truncate_with_ref',
    owner: 'gateway-runtime',
    tunable: true,
    value: 64 * 1024,
  }),
])

export function createMcpWebContextLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({
    initial: MCP_WEB_CONTEXT_LIMITS,
    ...(onLimitHit ? { onLimitHit } : {}),
  })
}

export const mcpWebContextLimits: LimitRegistry = createMcpWebContextLimitRegistry()
