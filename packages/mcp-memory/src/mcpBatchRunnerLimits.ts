/**
 * OCP-01 LimitRegistry declarations for `oc-memory mcp-batch` (`mcpBatchRunner.ts`).
 * Replaces module-level hardcoded numeric constants with audited limits carrying
 * explicit tier, unit, rationale, and onHit action.
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

export const MCP_BATCH_RUNNER_LIMIT_IDS = {
  defaultMaxCalls: 'mcp_batch.calls.default_max',
  hardMaxCalls: 'mcp_batch.calls.hard_max',
  defaultMaxConcurrency: 'mcp_batch.concurrency.default_max',
  hardMaxConcurrency: 'mcp_batch.concurrency.hard_max',
  defaultStepTimeoutMs: 'mcp_batch.timeout.default_step_ms',
  hardMaxStepTimeoutMs: 'mcp_batch.timeout.hard_max_step_ms',
  defaultTotalTimeoutMs: 'mcp_batch.timeout.default_total_ms',
  hardMaxTotalTimeoutMs: 'mcp_batch.timeout.hard_max_total_ms',
  maxStepResultBytes: 'mcp_batch.output.max_step_result_bytes',
  maxTotalOutputBytes: 'mcp_batch.output.max_total_output_bytes',
  maxToolDescriptionChars: 'mcp_batch.tools.max_description_chars',
  maxStderrTailBytes: 'mcp_batch.stdio.max_stderr_tail_bytes',
} as const

export const MCP_BATCH_RUNNER_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.defaultMaxCalls,
    domain: 'mcp_batch.calls',
    tier: 'L2_budget',
    unit: 'calls',
    rationale:
      'Default per-script mcp.call budget (25) to prevent runaway tool loops inside a single batch invocation',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: true,
    value: 25,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.hardMaxCalls,
    domain: 'mcp_batch.calls',
    tier: 'L2_budget',
    unit: 'calls',
    rationale:
      'Hard ceiling on mcp.call invocations per batch script to bound external MCP fan-out and side-effect blast radius',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: false,
    value: 50,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.defaultMaxConcurrency,
    domain: 'mcp_batch.concurrency',
    tier: 'L0_physical',
    unit: 'calls',
    rationale:
      'Default in-flight mcp.call concurrency (3) to balance batch throughput against external MCP server load',
    onHit: 'backpressure',
    owner: 'mcp-memory',
    tunable: true,
    value: 3,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.hardMaxConcurrency,
    domain: 'mcp_batch.concurrency',
    tier: 'L0_physical',
    unit: 'calls',
    rationale:
      'Hard ceiling on concurrent mcp.call invocations to prevent overwhelming stdio/HTTP MCP child servers',
    onHit: 'backpressure',
    owner: 'mcp-memory',
    tunable: false,
    value: 5,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.defaultStepTimeoutMs,
    domain: 'mcp_batch.timeout',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Default 30s timeout per mcp.call or mcp.tools step so hung upstream MCP calls fail predictably',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: true,
    value: 30_000,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.hardMaxStepTimeoutMs,
    domain: 'mcp_batch.timeout',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Hard 120s per-step timeout ceiling so CLI overrides cannot stall an agent turn indefinitely on one MCP call',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: false,
    value: 120_000,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.defaultTotalTimeoutMs,
    domain: 'mcp_batch.timeout',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Default 60s wall-clock budget for an entire mcp-batch VM script to keep agent tool latency responsive',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: true,
    value: 60_000,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.hardMaxTotalTimeoutMs,
    domain: 'mcp_batch.timeout',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Hard 5-minute ceiling for overall mcp-batch execution so long scripts stay within container tool execution limits',
    onHit: 'fail_loud',
    owner: 'mcp-memory',
    tunable: false,
    value: 300_000,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.maxStepResultBytes,
    domain: 'mcp_batch.output',
    tier: 'L2_budget',
    unit: 'bytes',
    rationale:
      'Cap each mcp.call return payload at 16 KiB UTF-8 so a single verbose MCP response cannot blow script or LLM context',
    onHit: 'truncate_with_ref',
    owner: 'mcp-memory',
    tunable: true,
    value: 16 * 1024,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.maxTotalOutputBytes,
    domain: 'mcp_batch.output',
    tier: 'L2_budget',
    unit: 'bytes',
    rationale:
      'Cap total buffered print/console stdout returned from a batch run at 64 KiB UTF-8 to protect turn context budgets',
    onHit: 'truncate_with_ref',
    owner: 'mcp-memory',
    tunable: true,
    value: 64 * 1024,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.maxToolDescriptionChars,
    domain: 'mcp_batch.tools',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Truncate slim MCP tool descriptions to 512 chars so --list-tools output stays compact for LLM consumption',
    onHit: 'truncate_with_ref',
    owner: 'mcp-memory',
    tunable: true,
    value: 512,
  }),
  Object.freeze({
    id: MCP_BATCH_RUNNER_LIMIT_IDS.maxStderrTailBytes,
    domain: 'mcp_batch.stdio',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Retain only the last 4 KiB of stdio MCP server stderr for error diagnostics without unbounded memory retention',
    onHit: 'truncate_with_ref',
    owner: 'mcp-memory',
    tunable: false,
    value: 4_096,
  }),
])

export function createMcpBatchRunnerLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({
    initial: MCP_BATCH_RUNNER_LIMITS,
    onLimitHit,
  })
}

export const mcpBatchRunnerLimits: LimitRegistry = createMcpBatchRunnerLimitRegistry()
