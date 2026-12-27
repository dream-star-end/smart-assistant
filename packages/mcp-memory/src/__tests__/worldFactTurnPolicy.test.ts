import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { WorldFactCliCommand } from '../worldFactTools.js'

const home = mkdtempSync(join(tmpdir(), 'oc-world-fact-policy-'))
const session = 'synthetic-fact-turn'
const project = '11111111-1111-4111-8111-111111111111'
process.env.OPENCLAUDE_HOME = home
process.env.OC_MEMORY_POLICY_HOME = home
process.env.OC_MANAGED_AGENT_RUNTIME = '1'
process.env.OPENCLAUDE_SESSION_KEY = session
delete process.env.OPENCLAUDE_PROJECT_ID
after(() => rmSync(home, { recursive: true, force: true }))

const { defaultOcp07MemoryDbPath, writeMemoryTurnPolicy } = await import('@openclaude/storage')
const { runWorldFactCliCommand } = await import('../worldFactTools.js')
const run = (cmd: WorldFactCliCommand, flags: Record<string, string> = {}, projectId?: string) =>
  runWorldFactCliCommand(cmd, [], flags, 'synthetic', { ...process.env, OPENCLAUDE_PROJECT_ID: projectId })

test('ignored and inherited-deny turns never open the ledger, including audit and explicit namespace reads', async () => {
  for (const reason of ['explicit_ignore', 'inherited_parent_deny'] as const) {
    await writeMemoryTurnPolicy(session, { allowed: false, reason })
    for (const cmd of ['fact-query', 'fact-history', 'world-get', 'world-list'] as const) {
      const result = await run(cmd, {
        entity: 'test', key: 'test', 'include-retracted': 'true',
        namespace: cmd.startsWith('fact-') ? 'project:' + project : 'project',
      }, project)
      assert.equal(result.telemetry?.outcome, 'denied')
      assert.equal(result.telemetry?.policyReason, reason)
      assert.equal(result.isError, true)
    }
  }
  assert.equal(existsSync(defaultOcp07MemoryDbPath(home)), false)
})

test('scope-bound corrections affect only the requested ledger; turn exceptions do not change stored values', async () => {
  const key = { entity: 'reports', predicate: 'style' }
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  assert.ok(!(await run('fact-assert', { ...key, value: 'personal' })).isError)
  assert.ok(!(await run('fact-assert', { ...key, value: 'original' }, project)).isError)
  assert.ok(!(await run('fact-assert', { ...key, value: 'corrected' }, project)).isError)
  const current = async (projectId?: string) =>
    JSON.parse((await run('fact-query', key, projectId)).content[0]!.text).facts.map((f: { value: string }) => f.value)
  assert.deepEqual(await current(), ['personal'])
  assert.deepEqual(await current(project), ['corrected'])
  await writeMemoryTurnPolicy(session, { allowed: false, reason: 'explicit_ignore' })
  const ignored = await run('fact-query', key, project)
  assert.equal(ignored.telemetry?.outcome, 'denied')
  assert.doesNotMatch(ignored.content[0]!.text, /corrected|original|personal/)
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'inherited_parent_core' })
  assert.deepEqual(await current(project), ['corrected'])
  assert.equal((await run('fact-history', key, project)).telemetry?.outcome, 'denied')
  assert.equal((await run('fact-query', { ...key, 'include-retracted': 'true' }, project)).telemetry?.outcome, 'denied')
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  const history = JSON.parse((await run('fact-history', key, project)).content[0]!.text).history
  assert.deepEqual(history.map((f: { value: string }) => f.value), ['original', 'corrected'])
})

test('a bound project cannot be overridden by command flags for reads or corrections', async () => {
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  const overrides: Record<string, string>[] = [{ namespace: 'agent:synthetic' }, { project: 'other' }, { project: ' ' }]
  for (const cmd of ['fact-query', 'fact-history', 'fact-assert', 'world-set', 'world-get', 'world-list'] as const) {
    for (const flags of overrides) {
      const result = await run(cmd, { ...flags, entity: 'topic', predicate: 'title', key: 'topic', value: 'wrong' }, project)
      assert.equal(result.telemetry?.policyReason, 'scope_mismatch')
    }
  }
  assert.equal((await run('fact-query', { namespace: 'agent:other' })).telemetry?.policyReason, 'scope_mismatch')
})
