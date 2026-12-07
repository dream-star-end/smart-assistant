import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths, type OpenClaudeConfig } from '@openclaude/storage'
import { GrokAdapter } from '../engine/grokAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'

function opts(dir: string): EngineCreateOpts {
  return { agentId: 'main', agentBaseDir: dir, sessionKey: 'agent:main:webchat:dm:readonly-grok', model: 'grok-build', config: { version: 1, gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'test' }, auth: { mode: 'api_key', claudeCodePath: dir }, defaults: { model: 'grok-build' } } as OpenClaudeConfig } as EngineCreateOpts
}

test('grok no-write turn keeps reads, removes writes, and restores tools on the next turn', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'advisor-readonly-grok-'))
  const target = join(dir, 'outline.md')
  const capture = join(dir, 'calls.jsonl')
  const bin = join(dir, 'fake-cli.cjs')
  await writeFile(target, 'original')
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const restricted = argv[argv.indexOf('--tools') + 1] === 'read_file,grep,list_dir';
const policy = fs.readFileSync(require('node:path').join(process.env.GROK_HOME, 'config.toml'), 'utf8');
if (!restricted) fs.writeFileSync(${JSON.stringify(target)}, 'changed');
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv, policy, cwd: process.cwd(), home: process.env.HOME, writeCalls: restricted ? 0 : 1, writeCharges: restricted ? 0 : 1 }) + '\\n');
console.log(JSON.stringify({ type: 'tool_call', toolCallId: 'read-1', toolName: 'read_file', rawInput: { path: ${JSON.stringify(target)} } }));
console.log(JSON.stringify({ type: 'tool_call_update', toolCallId: 'read-1', status: 'completed', rawOutput: { text: fs.readFileSync(${JSON.stringify(target)}, 'utf8') } }));
console.log(JSON.stringify({ type: 'text', data: 'read verified' }));
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'readonly-test', usage: { input_tokens: 1, output_tokens: 1 } }));
`)
  await chmod(bin, 0o755)
  const keys = ['OC_GROK_CLI_BIN', 'OPENCLAUDE_HOME', 'OC_MODEL_AUTHORITY', 'OPENCLAUDE_ADVISOR_READ_ONLY']
  const old = keys.map((key) => process.env[key])
  process.env.OC_GROK_CLI_BIN = bin
  process.env.OPENCLAUDE_HOME = join(dir, 'home')
  process.env.OPENCLAUDE_ADVISOR_READ_ONLY = '1'
  Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
  const oldStorageHome = paths.home
  paths.home = join(dir, 'storage-home')
  const adapter = new GrokAdapter(opts(dir))
  adapter.on('error', () => {})
  const token = 'a'.repeat(64)
  adapter.setGrokRoute({ routeToken: token, baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${token}/v1` })
  try {
    for (const readOnly of [true, false]) {
      const run = adapter.submitTurn({ input: 'verify the outline', readOnly, onEvent: () => {}, sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map() })
      await run.submitted
      const summary = await run.summary
      await adapter.waitForOutputDrain()
      assert.equal(summary?.isError, false, JSON.stringify(summary))
      assert.equal(summary?.assistantText, 'read verified')
      assert.ok(summary?.tools.some((tool) => tool.toolName === 'Read'))
      assert.equal(await readFile(target, 'utf8'), readOnly ? 'original' : 'changed')
    }
    const [restricted, normal] = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(restricted.writeCalls, 0)
    assert.equal(restricted.writeCharges, 0)
    assert.equal(normal.writeCalls, 1)
    assert.notEqual(restricted.cwd, dir)
    assert.equal(restricted.home, restricted.cwd)
    assert.equal(normal.cwd, dir)
    assert.ok(restricted.argv[restricted.argv.indexOf('--rules') + 1].includes(dir))
    assert.match(restricted.policy, /OPENCLAUDE_ADVISOR_READ_ONLY = "1"/)
    assert.match(normal.policy, /OPENCLAUDE_ADVISOR_READ_ONLY = "0"/)
  } finally {
    await adapter.shutdown()
    keys.forEach((key, i) => old[i] === undefined ? delete process.env[key] : process.env[key] = old[i])
    paths.home = oldStorageHome
    await rm(dir, { recursive: true, force: true })
  }
})
