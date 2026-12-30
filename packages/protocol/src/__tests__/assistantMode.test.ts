import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS,
  ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS,
  ASSISTANT_ORCHESTRATOR_DELEGATE_HOP_LIMIT,
  ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES,
  ASSISTANT_ORCHESTRATOR_MODE,
  ASSISTANT_PRIMARY_SESSION_PREFIX,
  ASSISTANT_SPECIALIST_AGENT_MAP,
  type AssistantMetricsResponse,
  type AssistantRoutingMetrics,
  type AssistantSpecialistKey,
  isAssistantOrchestratorMcpTool,
  isAssistantPrimarySessionId,
  normalizeAssistantCanonicalUid,
} from '../assistantMode.js'

test('ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS strictly excludes sync/exec tools and includes all 13 orchestrator tools plus audited task_approve', () => {
  const allowed = new Set<string>(ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS)
  assert.equal(ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES.length, 13)
  assert.equal(allowed.has('assistant_worker_steer'), true)
  assert.equal(allowed.has('assistant_confirmation_resolve'), true)
  assert.equal(allowed.has('assistant_cluster_get'), true)
  assert.equal(allowed.has('assistant_cluster_mutate'), true)
  assert.equal(allowed.has('assistant_cluster_operate'), true)
  assert.equal(allowed.has('task_approve'), true)

  for (const name of ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES) {
    assert.equal(allowed.has(name), true, `allowed list must include ${name}`)
    assert.equal(isAssistantOrchestratorMcpTool(name), true)
  }

  const forbidden = [
    'send_to_agent',
    'oc_bash',
    'oc_grep',
    'oc_glob',
    'delegate_task',
    'delegate_tasks',
    'skill_save',
    'skill_delete',
    'memory_archival_add',
    'memory_archival_delete',
    'media_index',
  ] as const

  for (const name of forbidden) {
    assert.equal(allowed.has(name), false, `allowed list must NOT include ${name}`)
    assert.equal(isAssistantOrchestratorMcpTool(name), false)
  }

  for (const ro of ['memory_core_search', 'memory_session_search', 'memory_archival_search', 'media_search']) {
    assert.equal(isAssistantOrchestratorMcpTool(ro), true, `read-only search tool ${ro} must be allowed`)
  }

  assert.equal(isAssistantOrchestratorMcpTool('nonexistent_tool'), false)
})

test('ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS is strictly empty (fail-closed)', () => {
  assert.equal(ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS.length, 0)
  assert.deepEqual([...ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS], [])
})

test('ASSISTANT_SPECIALIST_AGENT_MAP covers every AssistantSpecialistKey with non-empty agent ids', () => {
  const expectedKeys: readonly AssistantSpecialistKey[] = [
    'none',
    'coding',
    'frontend_site',
    'research',
    'business_bi',
    'office_writer',
    'ops_admin',
  ]
  assert.deepEqual(Object.keys(ASSISTANT_SPECIALIST_AGENT_MAP).sort(), [...expectedKeys].sort())
  for (const key of expectedKeys) {
    const target = ASSISTANT_SPECIALIST_AGENT_MAP[key]
    assert.equal(typeof target, 'string')
    assert.ok(target.trim().length > 0, `specialist key ${key} must map to non-empty agentId`)
  }
  assert.equal(Object.isFrozen(ASSISTANT_SPECIALIST_AGENT_MAP), true)
  assert.equal(ASSISTANT_ORCHESTRATOR_MODE, 'assistant_orchestrator')
  assert.equal(ASSISTANT_ORCHESTRATOR_DELEGATE_HOP_LIMIT, 1)
  assert.equal(normalizeAssistantCanonicalUid('c:2506'), '2506')
  assert.equal(normalizeAssistantCanonicalUid(' 2506 '), '2506')
  assert.equal(normalizeAssistantCanonicalUid('c:abc'), 'c:abc')
  assert.equal(normalizeAssistantCanonicalUid(undefined), '')
})

test('ASSISTANT_PRIMARY_SESSION_PREFIX, isAssistantPrimarySessionId and ASSISTANT_DEFAULT_MODEL_MAP satisfy Phase 2A contract', () => {
  assert.equal(ASSISTANT_PRIMARY_SESSION_PREFIX, 'web-assistant-')
  assert.equal(isAssistantPrimarySessionId('web-assistant-abc123'), true)
  assert.equal(isAssistantPrimarySessionId('web-abc123'), false)
  assert.equal(isAssistantPrimarySessionId(''), false)
  assert.equal(isAssistantPrimarySessionId(null), false)
  assert.equal(isAssistantPrimarySessionId(undefined), false)

  assert.equal(Object.isFrozen(ASSISTANT_DEFAULT_MODEL_MAP), true)
  assert.deepEqual(ASSISTANT_DEFAULT_MODEL_MAP, {
    light: 'deepseek-v4-flash',
    standard: 'antigravity-gemini-4-carbon',
    heavy: 'gpt-6.3-astra',
  })
})

test('AssistantMetricsResponse supports optional AssistantRoutingMetrics contract', () => {
  const retries = 0
  const routing: AssistantRoutingMetrics = {
    totalRoutes: 4,
    tier1Count: 1,
    tier2Count: 2,
    fallbackCount: 1,
    escalatedCount: 1,
    riskAlertCount: 1,
    budgetAlertCount: 0,
    avgLatencyMs: 55,
    p95LatencyMs: 120,
    bySource: { onnx: 1, platform_llm: 2, heuristic_fallback: 1 },
  }
  const withRouting: AssistantMetricsResponse = {
    ok: true,
    windowHours: 168,
    counts: {
      dispatches: 4,
      confirmationsRequested: 1,
      confirmationsApproved: 1,
      confirmationsCancelled: 0,
      completed: 3,
      failed: 0,
      cancelled: 0,
      retries,
    },
    avgDurationMs: 1000,
    routing,
    updatedAt: 1,
  }
  assert.equal(withRouting.routing?.totalRoutes, 4)
  assert.equal(withRouting.routing?.p95LatencyMs, 120)
})
