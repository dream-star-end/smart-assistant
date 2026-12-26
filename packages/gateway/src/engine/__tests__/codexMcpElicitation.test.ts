import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handlePermissionResponse, _autoDenyPendingPermissions, _forceDenyPendingPermission } from '../../askUserPermissions.js'
import { CodexAppServerRunner, type CodexAppServerRunnerOpts } from '../codexAppServerRunner.js'
import { getCodexNativeGeneration, bumpCodexNativeGeneration } from '../codexNativeGeneration.js'

const method = 'mcpServer/elicitation/request'
const sessionKey = 'agent:main:webchat:dm:mcp-test'
const denied = { action: 'decline', content: null, _meta: null }
const params = {
  threadId: 'thread-1', turnId: 'turn-1', mode: 'form', serverName: 'codex_apps',
  message: 'untrusted server text: https://example.invalid/?secret=do-not-forward',
  requestedSchema: { type: 'object', properties: {} },
  _meta: {
    codex_approval_kind: 'mcp_tool_call',
    tool_name: 'add_label', connector_name: 'GitHub',
    tool_params: { repo: 'project', issue: 123, label: 'reviewed' },
    persist: ['session', 'always'],
  },
}

type Prompt = { request_id: string; request: { tool_use_id: string; tool_name: string; input: { prompt: string } } }

function harness(opts: Partial<CodexAppServerRunnerOpts> = {}) {
  const runner = new CodexAppServerRunner({ sessionKey, agentId: 'main', cwd: '/', ...opts })
  const writes: { id: string | number; result: unknown }[] = []
  const prompts: Prompt[] = []
  const tape: unknown[] = []
  const proc = { stdin: { write(line: string) { writes.push(JSON.parse(line)); return true } } }
  Object.assign(runner, {
    proc, threadId: 'thread-1', activeTurnId: 'turn-1',
    spawnedNativeGeneration: getCodexNativeGeneration(), currentTurnCompleter: { resolve() {}, reject() {} },
  })
  runner.on('runtime_event', (payload: unknown) => tape.push(payload))
  runner.on('message', (msg) => {
    if (msg.type === 'control_request') prompts.push(msg as unknown as Prompt)
  })
  function send(overrides: Record<string, unknown> = {}, id: number | string = 'server-request') {
    runner['handleLine'](JSON.stringify({ id, method, params: { ...params, ...overrides } }))
  }
  function respond(frame: Prompt, changes: Record<string, unknown> = {}) {
    return runner.sendPermissionResponse(frame.request_id, {
      behavior: 'allow', toolUseID: frame.request.tool_use_id, updatedInput: frame.request.input, ...changes,
    })
  }
  return { runner, writes, prompts, proc, tape, send, respond }
}

function gateway(runner: CodexAppServerRunner, frame: Prompt) {
  const pending = {
    sessionKey, toolName: frame.request.tool_name, input: frame.request.input, toolUseId: frame.request.tool_use_id,
    channel: 'webchat', peer: { id: 'mcp-test', kind: 'dm' as const }, peerKey: 'peer', userId: 'uid',
  }
  return {
    sessions: { getByKey: () => ({ runner }) },
    _pendingPermissions: new Map([[frame.request_id, pending]]),
    _forceDenyPendingPermission,
    _recordSettlement() {}, _broadcastPermissionSettled() {},
    log: { warn() {}, info() {} },
  } as unknown as ThisParameterType<typeof handlePermissionResponse>
}

test('MCP stays pending until web permission; untrusted input never supplies approval or persistence', async () => {
  const h = harness()
  h.send()
  h.send()
  assert.equal(h.writes.length, 0)
  assert.equal(h.prompts.length, 1)
  assert.equal(h.runner.waitingForUserInput, true)
  assert.equal(h.runner['attemptHadToolOrPermission'], true)
  const frame = h.prompts[0]
  assert.notEqual(frame.request.tool_name, 'AskUserQuestion')
  assert.match(frame.request.input.prompt, /codex_apps.*GitHub.*add_label.*project.*123/)
  assert.doesNotMatch(JSON.stringify([h.tape, h.prompts]), /do-not-forward|persist|untrusted/)
  await handlePermissionResponse.call(gateway(h.runner, frame), {
    channel: 'webchat', peer: { id: 'mcp-test', kind: 'dm' }, requestId: frame.request_id,
    type: 'inbound.permission_response', behavior: 'allow', updatedInput: { persist: 'always' },
  })
  assert.equal(h.runner.waitingForUserInput, false)
  assert.equal(h.respond(frame), false)
  h.send()
  assert.equal(h.prompts.length, 1)
  assert.deepEqual(h.writes, [{ id: 'server-request', jsonrpc: '2.0', result: { action: 'accept', content: {}, _meta: null } }])
})

test('MCP disconnect and turn end explicitly deny, including concurrent numeric and string RPC ids', () => {
  const h = harness()
  h.send({}, 1)
  h.send({}, '1')
  _autoDenyPendingPermissions.call(gateway(h.runner, h.prompts[0]), 'peer')
  assert.equal(h.runner.waitingForUserInput, true)
  h.runner['settlePendingUserInputsForTurn']('turn-1', 'turn completed')
  assert.equal(h.runner.waitingForUserInput, false)
  assert.deepEqual(h.writes.map(w => [w.id, w.result]), [[1, denied], ['1', denied]])
  for (const p of h.prompts) assert.equal(h.respond(p), false)
})

test('MCP rejects OAuth, unsupported forms, sensitive fields and unbound requests without persisting secrets', () => {
  for (const invalid of [
    { mode: 'url', url: 'https://example.invalid/auth?token=x' },
    { mode: 'openai/form' }, { requestedSchema: {} }, { requestedSchema: { type: 'object', properties: { pin: {} } } },
    { turnId: null }, { turnId: 'wrong' }, { threadId: 'wrong' }, { _meta: {} },
    { _meta: { ...params._meta, tool_params: { api_key: 'sample' } } },
    { _meta: { ...params._meta, tool_params: { target: 'https://example.invalid/?code=sample' } } },
  ]) {
    const h = harness()
    h.send(invalid)
    assert.deepEqual(h.tape, [])
    assert.deepEqual(h.prompts, [])
    assert.deepEqual(h.writes[0]?.result, denied)
  }
  for (const opts of [
    { hermeticNoTools: true }, { delegationDepth: 1 },
    { sessionKey: 'agent:main:cron:dm:bg' }, { sessionKey: 'agent:main:webchat:group:g' },
  ]) {
    const h = harness(opts)
    h.send()
    assert.deepEqual(h.writes[0]?.result, denied)
    assert.equal(h.prompts.length, 0)
  }
})

test('MCP rejects deny, mismatched input, stale turns, expired grants and changed catalogs', () => {
  for (const reason of ['denied', 'wrong-item', 'wrong-prompt', 'turn', 'expired', 'catalog']) {
    const h = harness()
    h.send()
    const p = h.prompts[0]
    if (reason === 'turn') Object.assign(h.runner, { activeTurnId: 'next' })
    if (reason === 'expired') h.runner['pendingUserInputs'].get(p.request_id)!.mcpApproval!.expiresAt = Date.now() - 1
    if (reason === 'catalog') bumpCodexNativeGeneration()
    h.respond(p, reason === 'denied' ? { behavior: 'deny' } :
      reason === 'wrong-item' ? { toolUseID: 'x' } : reason === 'wrong-prompt' ? { updatedInput: {} } : {})
    assert.deepEqual(h.writes[0]?.result, denied, reason)
    assert.equal(h.respond(p), false)
  }
})

test('MCP approval cannot be retried after a failed write; other approval methods are unchanged', () => {
  const h = harness()
  h.send()
  const write = h.proc.stdin.write
  h.proc.stdin.write = () => { throw new Error('EPIPE') }
  assert.equal(h.respond(h.prompts[0]), false)
  h.proc.stdin.write = write
  assert.equal(h.respond(h.prompts[0]), false)
  h.runner['handleLine'](JSON.stringify({ id: 7, method: 'item/fileChange/requestApproval', params: {} }))
  assert.deepEqual(h.writes, [{ jsonrpc: '2.0', id: 7, result: { decision: 'acceptForSession' } }])
})
