import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS } from '@openclaude/protocol'
import { GatewayToolBrokerRuntime } from '../../toolBrokerRuntime.js'
import { resolveDelegateToolsets } from '../../toolsetIntent.js'
import {
  buildAssistantOrchestratorPretoolHookPy, disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession, evaluateAssistantOrchestratorToolGuard,
  isAssistantOrchestratorSession,
} from '../orchestratorGuard.js'

const key = 'agent:main:webchat:dm:web-test'
const forbidden = 'ASSISTANT_ORCHESTRATOR_TOOL_FORBIDDEN'
const blocked = [
  'run_command','oc_bash','delegate_task','task_approve','invoke_subagent','read_file','write_file',
  'edit_file','search_web','define_subagent','swarm','oc_grep','oc_glob','delegate_tasks','unknown',
]

test('broker physically denies leader native/MCP and wrapper bypasses without narrowing worker authority', async () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'assistant-broker-'))
  const runtime = new GatewayToolBrokerRuntime({ homeDir, turnKeepaliveIntervalMs: 0 })
  const hook = runtime.issueTurnHookToken({ sessionKey: key })
  enableAssistantOrchestratorSession('web-test')
  try {
    assert.equal(isAssistantOrchestratorSession(key), true)
    assert.equal(isAssistantOrchestratorSession('agent:main:delegate:dm:web-test'), false)
    for (const name of blocked) {
      const result = await runtime.handleHookEvaluate(hook.token, { toolName: name })
      assert.equal(result.body.decision, 'deny', name)
      assert.equal(result.body.code, forbidden, name)
    }
    for (const [serverName, toolName] of [['openclaude-memory','oc_bash'], ['other','assistant_dispatch_async']]) {
      const result = await runtime.handleHookEvaluate(hook.token, { toolName: 'call_mcp_tool', arguments: { serverName, toolName } })
      assert.equal(result.body.code, forbidden)
    }
    const mcp = runtime.issueTurnMcpToken({ sessionKey: key })
    const direct = await runtime.handleMcpExecute(mcp.token, { toolName: 'oc_bash' })
    assert.equal(direct.status, 403)
    const full = ['coding','research','browser','web_context']
    const config = { defaults: { model: 'primary', permissionMode: 'default' as const, toolsets: full } }
    const worker = { id: 'coding-assistant', toolsets: [...full] }
    assert.deepEqual(resolveDelegateToolsets(worker, config, undefined, '编程并检索科研论文', full), full)
    assert.deepEqual(resolveDelegateToolsets(worker, config, undefined, '编程', ['coding']), ['coding'])
    assert.equal(isAssistantOrchestratorSession('agent:coding-assistant:delegate:dm:worker'), false)
  } finally {
    disableAssistantOrchestratorSession(key)
    runtime.dispose()
    rmSync(homeDir, { recursive: true, force: true })
  }
  assert.equal(isAssistantOrchestratorSession('web-test'), false)
})

test('protocol whitelist only: reject mismatched effective name, unknown namespace and nested wrappers', () => {
  for (const name of ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS) {
    for (const prefix of ['', 'mcp_openclaude-memory_', 'mcp__openclaude-memory__']) {
      assert.equal(evaluateAssistantOrchestratorToolGuard(prefix + name, name).allowed, true)
    }
  }
  for (const raw of ['run_command','mcp__other__skill_view','skill_search','ExecuteExtraTool'])
    assert.equal(evaluateAssistantOrchestratorToolGuard(raw,'skill_view').allowed, false)
  assert.equal(evaluateAssistantOrchestratorToolGuard('call_mcp_tool','delegate_task').allowed, false)
})

test('actual Python pretool hook accepts memory MCP, rejects ambiguous and foreign payloads', () => {
  function decide(payload: unknown) {
    const run = spawnSync('python3', ['-I','-B','-c',buildAssistantOrchestratorPretoolHookPy()],
      { input: JSON.stringify(payload), encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout)
  }
  assert.equal(decide({ toolCall: { name: 'mcp_openclaude-memory_assistant_session_list' } }).decision, 'allow')
  for (const payload of [{}, { tool_name: 'oc_bash' }, { toolName: 'skill_view', tool_call: { name: 'run_command' } },
    { tool_name: 'call_mcp_tool', tool_input: { serverName: 'other', toolName: 'skill_view' } }])
    assert.deepEqual(decide(payload), { decision: 'deny', reason: forbidden })
})
