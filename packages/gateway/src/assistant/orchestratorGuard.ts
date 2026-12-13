import {
  ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS, ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS,
} from '@openclaude/protocol'
import { registerAssistantGuardProjection } from '../engine/antigravityBrokerHook.js'

const sessions = new Set<string>()
const mcp = new Set<string>(ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS)
const native = new Set<string>(ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS)
const prefixes = ['mcp__openclaude-memory__', 'mcp_openclaude-memory_']
const forbidden = 'ASSISTANT_ORCHESTRATOR_TOOL_FORBIDDEN'

function peer(key: string) {
  return key.trim().replace(/^agent:[^:]+:webchat:dm:/, '')
}
export function enableAssistantOrchestratorSession(key: string) {
  if (peer(key)) sessions.add(peer(key))
}
export function disableAssistantOrchestratorSession(key: string) {
  sessions.delete(peer(key))
}
export function isAssistantOrchestratorSession(key: string) {
  return sessions.has(peer(key))
}

function canonical(name: string) {
  const prefix = prefixes.find(p => name.startsWith(p))
  return prefix ? name.slice(prefix.length) : name
}

export function evaluateAssistantOrchestratorToolGuard(rawToolName: string, effectiveName = rawToolName) {
  const raw = canonical(rawToolName)
  const tool = canonical(effectiveName)
  // The broker unwraps only unambiguous wrappers and tags foreign MCP servers mcp_external_*.
  const wrapper = rawToolName === 'call_mcp_tool' ||
    (['ExecuteExtraTool', 'execute_extra_tool'].includes(rawToolName) && tool !== effectiveName)
  if ((mcp.has(tool) && (raw === tool || wrapper)) ||
      (native.has(rawToolName) && rawToolName === effectiveName)) return { allowed: true } as const
  return { allowed: false, code: forbidden, reason: '助理总管仅可使用授权编排工具，请异步委派给工作成员。' } as const
}

export function assistantToolDenial(key: string, raw: string, effective = raw) {
  if (!isAssistantOrchestratorSession(key)) return null
  const verdict = evaluateAssistantOrchestratorToolGuard(raw, effective)
  return verdict.allowed ? null : verdict
}
export function assistantInvokeDenial(key: string, name: string) {
  const denied = assistantToolDenial(key, name)
  return denied && { status: 403, body: { ok: false as const, errorCode: denied.code, errorMessage: denied.reason } }
}

// Offline projection when a turn has no online broker. Never fall back to unrestricted execution.
export function buildAssistantOrchestratorPretoolHookPy() {
  return `#!/usr/bin/env python3
import json, sys
MCP = set(${JSON.stringify([...mcp])})
NATIVE = set(${JSON.stringify([...native])})
PREFIXES = ${JSON.stringify(prefixes)}

def one(values):
    if not values or any(v != values[0] for v in values):
        raise ValueError()
    return values[0]

def allowed(payload):
    calls = [payload[k] for k in ('toolCall', 'tool_call') if k in payload]
    names = [payload[k] for k in ('toolName','tool_name') if k in payload]
    name = one(names + [c[k] for c in calls for k in ('name','toolName','tool_name') if k in c])
    if name in NATIVE:
        return True
    if name == 'call_mcp_tool':
        args = one([payload[k] for k in ('tool_input','toolInput') if k in payload] +
                   [c[k] for c in calls for k in ('args','arguments','input') if k in c])
        servers = [args[k] for k in ('ServerName','serverName','server_name') if k in args]
        tools = [args[k] for k in ('ToolName','toolName','tool_name') if k in args]
        return servers == ['openclaude-memory'] and len(tools) == 1 and tools[0] in MCP
    return name in MCP or any(name.startswith(p) and name[len(p):] in MCP for p in PREFIXES)

try:
    ok = allowed(json.load(sys.stdin))
except Exception:
    ok = False
print(json.dumps({'decision':'allow'} if ok else {'decision':'deny','reason':'${forbidden}'}))
`
}

registerAssistantGuardProjection(key =>
  isAssistantOrchestratorSession(key) ? buildAssistantOrchestratorPretoolHookPy() : undefined)
