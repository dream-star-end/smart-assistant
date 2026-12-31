import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpMemoryServer } from '../memoryServer.js'
import { createMcpSessionContext } from '../sessionContext.js'
import { handleSkillLearn } from '../memoryServerSkills.js'

const key = 'agent:main:webchat:dm:learn-test'
const proposal = {
  name: 'video-release-check',
  description: '收费视频发布前，核对授权版本与当前报价',
  body: '检查原版本，核对当前报价。若版本或报价变更则停止，等待本人重新授权。',
  verification: '对照两组版本变更样例，均在提交前停止，无重复发布。',
}

async function withSession(
  env: NodeJS.ProcessEnv,
  run: (client: Client, session: ReturnType<typeof createMcpMemoryServer>['session']) => Promise<void>,
) {
  const ctx = createMcpSessionContext({
    OPENCLAUDE_AGENT_ID: 'main', OPENCLAUDE_ENGINE: 'codex',
    OPENCLAUDE_SESSION_KEY: key, OPENCLAUDE_GATEWAY_PORT: '9', ...env,
  })
  const handle = createMcpMemoryServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'skill-learn-test', version: '1.0.0' }, { capabilities: {} })
  try {
    await Promise.all([handle.server.connect(b), client.connect(a)])
    await run(client, handle.session)
  } finally {
    await client.close()
    await handle.server.close()
    handle.dispose()
  }
}

test('learning is not manual saving or a training draft; restricted clients cannot call it by name', async () => {
  for (const env of [
    { OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'draft' }, { OPENCLAUDE_SKILL_EVAL_MODE: '1' },
    { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: 'example' }, { OPENCLAUDE_SKILL_EVAL_EXCLUDE: 'example' },
    { OPENCLAUDE_DELEGATION_DEPTH: '1' }, { OPENCLAUDE_ADVISOR_READ_ONLY: '1' },
    { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' }, { OPENCLAUDE_AGENT_ID: 'reviewer' },
    { OPENCLAUDE_SESSION_KEY: '' }, { OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:group:other' },
    { OPENCLAUDE_PROJECT_ID: 'private-project' }, { OPENCLAUDE_MCP_MEMORY_DISABLE: 'skill_save' },
    { OPENCLAUDE_MCP_MEMORY_DISABLE: 'skill_learn' },
  ]) {
    await withSession(env, async client => {
      const names = (await client.listTools()).tools.map(tool => tool.name)
      assert.equal(names.includes('skill_learn'), false)
      assert.equal(names.includes('skill_propose'), !!env.OPENCLAUDE_SKILL_TRAIN_RUN_ID)
      const result = await client.callTool({ name: 'skill_learn', arguments: proposal })
      assert.equal(result.isError, true)
    })
  }
})

test('relay pins the attempt, sends only validated fields once and never reports persistence', async () => {
  const seen: unknown[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    seen.push([req.method, req.url, req.headers['x-openclaude-delegate-context'], JSON.parse(raw)])
    if (seen.length === 1) res.end('{"allowed":true}')
    else if (seen.length === 2) res.end('{"allowed":false,"error":"private-reason"}')
    else if (seen.length === 3) res.writeHead(403).end('{"allowed":true}')
    else req.socket.destroy()
  })
  const root = await mkdtemp(join(tmpdir(), 'skill-learn-'))
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const caller = join(root, 'test-caller')
    await withSession({
      OPENCLAUDE_GATEWAY_PORT: String(addr.port), OPENCLAUDE_DELEGATE_CONTEXT_FILE: caller,
      OPENCLAUDE_GATEWAY_TOKEN: 'test-only',
    }, async (client, session) => {
      const catalog = await client.listTools()
      const schema = catalog.tools.find(tool => tool.name === 'skill_learn')?.inputSchema
      assert.equal(schema?.additionalProperties, false)
      assert.deepEqual(schema?.required, Object.keys(proposal))
      const submit = (args: Record<string, unknown>) => client.callTool({ name: 'skill_learn', arguments: args })
      assert.match(JSON.stringify(await submit(proposal)), /未采纳/) // no caller binding
      await writeFile(caller, 'issued-for-this-attempt')
      for (const bad of [
        { ...proposal, force: true }, { ...proposal, sessionKey: key }, { ...proposal, name: '../bad' },
        { ...proposal, description: 'x'.repeat(257) }, { ...proposal, body: 'x'.repeat(6001) },
        { ...proposal, body: '\u0000'.repeat(6000) }, { ...proposal, verification: 'x'.repeat(513) },
        { ...proposal, verification: '成功' }, { ...proposal, verification: 1 }, { ...proposal, verification: ' ' },
        { name: proposal.name, description: proposal.description, body: proposal.body },
      ]) assert.match(JSON.stringify(await submit(bad)), /未采纳/)
      assert.equal(seen.length, 0)
      const pending = handleSkillLearn(session, proposal)
      await writeFile(caller, 'next-attempt')
      const result = JSON.stringify(await pending)
      assert.match(result, /待本轮成功后处理/)
      assert.doesNotMatch(result, /收费视频|版本变更样例/)
      const { name, ...payload } = proposal
      assert.deepEqual(seen, [['POST', `/internal/v3/skill-local/skills/${name}/write-intent`, 'issued-for-this-attempt', {
        agentId: 'main', sessionKey: key, projectId: null, operation: 'learn', consume: true, proposal: payload,
      }]])
      for (const count of [2, 3, 4]) {
        const denied = JSON.stringify(await submit(proposal))
        assert.match(denied, /未采纳/)
        assert.doesNotMatch(denied, /private-reason|收费视频|提议已接收/)
        assert.equal(seen.length, count)
      }
      assert.deepEqual(await client.listTools(), catalog)
    })
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('bound selfhost methods use only the signed supplemental channel, never a personal save or anonymous read', async () => {
  const projectId = '0f4ba158-2000-4000-a123-000000000000'
  const root = await mkdtemp(join(tmpdir(), 'method-relay-'))
  const caller = join(root, 'attempt')
  const seen: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    assert.equal(input.projectId, projectId)
    assert.equal(req.headers['x-openclaude-delegate-context'], 'test-project-caller')
    assert.equal(input.consume, input.operation === 'learn')
    seen.push(input.operation)
    res.end(JSON.stringify({ allowed: true, text: input.operation === 'method-view'
      ? '[source: project method, read-only] 复核稿件版本' : '### project-method-53' }))
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    await writeFile(caller, 'test-project-caller')
    const env = {
      OPENCLAUDE_PROJECT_ID: projectId, OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      OPENCLAUDE_GATEWAY_PORT: String(addr.port), OPENCLAUDE_DELEGATE_CONTEXT_FILE: caller,
      OPENCLAUDE_GATEWAY_TOKEN: 'test-only',
    }
    await withSession(env, async client => {
      assert.ok((await client.listTools()).tools.some(t => t.name === 'skill_learn'))
      const call = (name: string, args: object) => client.callTool({ name, arguments: { ...args } })
      assert.match(JSON.stringify(await call('skill_learn', proposal)), /已接收/)
      assert.match(JSON.stringify(await call('skill_search', { query: '项目版本' })), /project-method-53/)
      assert.match(JSON.stringify(await call('skill_view', { name: 'project-method-53' })), /复核稿件版本/)
      assert.equal((await call('skill_view', { name: 'project-method-53', subfile: 'scripts/x' })).isError, true)
    })
    for (const extra of [{ OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' }, { OPENCLAUDE_ADVISOR_READ_ONLY: '1' }]) {
      await withSession({ ...env, ...extra }, async client => {
        assert.equal((await client.listTools()).tools.some(t => t.name === 'skill_learn'), false)
      })
    }
    assert.deepEqual(seen, ['learn', 'method-search', 'method-view'])
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})
