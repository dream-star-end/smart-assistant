import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, test } from 'node:test'
import { EXPERIENCE_POLICY } from '@openclaude/protocol'
import type { SavedMedia } from '../inbound/types.js'

const previousHome = process.env.OPENCLAUDE_HOME
const home = await mkdtemp(join(tmpdir(), 'experience-budgets-'))
process.env.OPENCLAUDE_HOME = home
const { runtimeConfigClient } = await import('../runtimeConfigClient.js')
const { formatSavedMediaPrompt } = await import('../inbound/mediaPrepare.js')
const {
  createTurnGuardState, observeToolUse, applyEfficiencyToolObservation, prepareEfficiencyTurnNote, evaluateShellForHook,
} = await import('../agentEfficiencyGuard.js')
const { readProbesWarn, bashWarn, toolWarn, inlineFileChars, inlineTurnChars } = EXPERIENCE_POLICY

afterEach(() => runtimeConfigClient._applySnapshotForTests(null))
after(async () => {
  if (previousHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
  else process.env.OPENCLAUDE_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

function project(runtime: Record<string, number>) {
  runtimeConfigClient._applySnapshotForTests({
    schema_version: 1, revision: 'abcde12345678900', config_epoch: '2',
    issued_at: new Date().toISOString(), features: {}, runtime,
  })
}

test('a hot update takes effect at the next turn boundary, not halfway through an existing counter', () => {
  project({})
  const existing = createTurnGuardState()
  project({
    [readProbesWarn.wireKey]: readProbesWarn.recommended,
    [bashWarn.wireKey]: bashWarn.recommended,
    [toolWarn.wireKey]: toolWarn.recommended,
  })
  const updated = createTurnGuardState()
  const events = (state: ReturnType<typeof createTurnGuardState>) => {
    const hits: string[] = []
    for (let count = 1; count <= toolWarn.recommended + 1; count++) {
      state.toolCount = count
      const tool = { name: 'Bash', input: { command: 'ls' } }
      for (const hit of observeToolUse(state, tool)) hits.push(`${hit.code}:${count}`)
    }
    return hits
  }
  assert.deepEqual(events(existing), ['fanout:15', 'bash_count:24', 'tool_count:80'])
  assert.deepEqual(events(updated), ['fanout:40', 'bash_count:80', 'tool_count:240'])
})

test('Codex can read through its shell without a false native-tool hint; stall protection remains', () => {
  const opts = { engine: 'codex' }
  assert.deepEqual(evaluateShellForHook('rg x packages/test.ts', 'deny', opts).hits, [])
  assert.equal(evaluateShellForHook('cat src/test.ts; sleep 70', 'deny', opts).decision, 'deny')
})

test('switching from a client with native file tools to Codex drops stale shell advice', async () => {
  const session = { sessionKey: 'agent:main:webchat:dm:engine-switch', providerTag: 'ccb' }
  const command = { name: 'Bash', input: { command: 'rg sample packages/sample.ts' } }
  assert.equal(applyEfficiencyToolObservation(session, command, 1)[0]?.code, 'local_file_via_shell')
  session.providerTag = 'codex'
  assert.doesNotMatch((await prepareEfficiencyTurnNote(session, '继续')) ?? '', /Read|Grep|Glob/)
})

test('a previous-turn warning is attributed once; native delegation prevents a follow-up fanout hint', async () => {
  project({ [readProbesWarn.wireKey]: readProbesWarn.min })
  const session = { sessionKey: 'agent:main:webchat:dm:budget-test', providerTag: 'codex' }
  const read = { name: 'Read' }
  for (let i = 1; i <= readProbesWarn.min; i++) applyEfficiencyToolObservation(session, read, i)
  const note = await prepareEfficiencyTurnNote(session, '继续')
  assert.match(note ?? '', new RegExp(`上一轮.*连续只读操作 ${readProbesWarn.min} 次`))
  assert.doesNotMatch(note ?? '', /本 turn 已|彼此独立的只读|最多 4 项/)
  applyEfficiencyToolObservation(session, { name: 'spawn_agent' }, 1)
  for (let i = 2; i <= readProbesWarn.min + 1; i++) applyEfficiencyToolObservation(session, read, i)
  assert.doesNotMatch((await prepareEfficiencyTurnNote(session, '继续')) ?? '', /连续只读操作/)
})

async function documents(contents: string[]): Promise<SavedMedia[]> {
  return Promise.all(contents.map(async (content, mediaIndex) => {
    const name = `sample-${mediaIndex}.txt`
    const path = join(home, name)
    await writeFile(path, content, 'utf8')
    return { kind: 'file', mediaIndex, name, path, mimeType: 'text/plain', sizeHint: 'test' }
  }))
}

test('per-document and shared caps constrain actual inline content without losing source references', async () => {
  const format = async (contents: string[]) => formatSavedMediaPrompt({
    text: 'review', peerId: 'budget', sessionKey: 'agent:main:webchat:dm:budget',
    savedMedia: await documents(contents),
  })
  const long = 'A'.repeat(inlineFileChars.value + 1)
  project({})
  const clipped = await format([long])
  assert.ok(!clipped.includes(long))
  const path = clipped.match(/本次解析文本已落盘:`([^`]+)`/)?.[1]
  assert.ok(path)
  assert.ok(path.startsWith(`${home}/`))
  assert.equal(await readFile(path, 'utf8'), long)
  project({ [inlineFileChars.wireKey]: inlineFileChars.recommended })
  assert.ok((await format([long])).includes(long))

  project({ [inlineFileChars.wireKey]: inlineFileChars.max, [inlineTurnChars.wireKey]: inlineTurnChars.min })
  const full = 'X'.repeat(inlineTurnChars.min)
  const exhausted = await format([full, 'should-not-leak'])
  assert.ok(exhausted.includes(full))
  assert.ok(!exhausted.includes('should-not-leak'))
  assert.match(exhausted, /文档正文额度已用完/)
  assert.match(exhausted, /sample-1\.txt/)
})
