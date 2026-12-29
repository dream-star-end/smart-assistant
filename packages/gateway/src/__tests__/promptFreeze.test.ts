/**
 * OCV5-755: a session's platform prompt stays byte-identical across CCB
 * respawns while its explicit inputs are unchanged and the provider cache
 * window is still open.
 *
 * Run:
 *   npx tsx --test packages/gateway/src/__tests__/promptFreeze.test.ts
 */
import { spawnEnvIsolate } from './helpers/subprocessRunnerSpawnEnvIsolate.js'

import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

const HOME = mkdtempSync(join(spawnEnvIsolate.root, 'ocv5-755-home-'))
process.env.OPENCLAUDE_HOME = HOME
afterEach(() => { Reflect.deleteProperty(process.env, 'OC_PROMPT_FREEZE') })

const freeze = await import('../promptFreeze.js')
const { SubprocessRunner } = await import('../subprocessRunner.js')

function build(content: string, slots: Record<string, string>) {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  return {
    content,
    contentSha256: sha(content),
    applied: Object.entries(slots).map(([name, text]) => ({ name, bytes: text.length, sha256: sha(text) })),
  }
}

let n = 0
function key(): string {
  n += 1
  return `agent:main:webchat:dm:ocv5-755-unit-${n}`
}

test('mode: env wins, then the flag file, default enforce (OCV5-840)', () => {
  const home = mkdtempSync(join(spawnEnvIsolate.root, 'ocv5-755-mode-'))
  freeze.resetPromptFreezeFlagCache()
  assert.equal(freeze.resolvePromptFreezeMode(home, {}), 'enforce')
  mkdirSync(join(home, 'runtime-flags'))
  writeFileSync(join(home, 'runtime-flags', 'prompt-freeze'), 'shadow\n')
  freeze.resetPromptFreezeFlagCache()
  assert.equal(freeze.resolvePromptFreezeMode(home, {}), 'shadow')
  assert.equal(freeze.resolvePromptFreezeMode(home, { OC_PROMPT_FREEZE: 'off' }), 'off')
  writeFileSync(join(home, 'runtime-flags', 'prompt-freeze'), 'bogus')
  freeze.resetPromptFreezeFlagCache()
  assert.equal(freeze.resolvePromptFreezeMode(home, {}), 'enforce')
})

test('mode: runtime-flag file reads use 5s in-memory TTL cache with test reset export', () => {
  const home = mkdtempSync(join(spawnEnvIsolate.root, 'ocv5-755-ttl-'))
  mkdirSync(join(home, 'runtime-flags'))
  const flagPath = join(home, 'runtime-flags', 'prompt-freeze')
  writeFileSync(flagPath, 'shadow\n')
  freeze.resetPromptFreezeFlagCache()

  const t0 = 1_700_000_000_000
  assert.equal(freeze.resolvePromptFreezeMode(home, {}, t0), 'shadow')
  // Rewrite file on disk: within 5s TTL, cached value is served without re-reading disk
  writeFileSync(flagPath, 'off\n')
  assert.equal(freeze.resolvePromptFreezeMode(home, {}, t0 + freeze.PROMPT_FREEZE_FLAG_CACHE_TTL_MS - 1), 'shadow')
  // Explicit env var always bypasses the file cache immediately
  assert.equal(freeze.resolvePromptFreezeMode(home, { OC_PROMPT_FREEZE: 'enforce' }, t0 + 100), 'enforce')
  // Once 5s TTL expires, the updated flag file is read from disk
  assert.equal(freeze.resolvePromptFreezeMode(home, {}, t0 + freeze.PROMPT_FREEZE_FLAG_CACHE_TTL_MS), 'off')
  // Explicit reset immediately invalidates cached value
  writeFileSync(flagPath, 'enforce\n')
  assert.equal(freeze.resolvePromptFreezeMode(home, {}, t0 + freeze.PROMPT_FREEZE_FLAG_CACHE_TTL_MS + 10), 'off')
  freeze.resetPromptFreezeFlagCache()
  assert.equal(freeze.resolvePromptFreezeMode(home, {}, t0 + freeze.PROMPT_FREEZE_FLAG_CACHE_TTL_MS + 10), 'enforce')
})

test('enforce: a respawn with drifted memory index reuses the first prompt', () => {
  const sessionKey = key()
  const first = build('static\nMEMORY v1', { SOUL: 's', MEMORY_INDEX: 'v1' })
  const a = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: first })
  assert.equal(a.decision, 'fresh_first')
  assert.equal(a.chosen.content, first.content)
  const drifted = build('static\nMEMORY v2', { SOUL: 's', MEMORY_INDEX: 'v2' })
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: drifted })
  assert.equal(b.decision, 'reuse')
  assert.equal(b.reused, true)
  assert.equal(b.chosen.content, first.content)
  assert.deepEqual(b.chosen.applied, first.applied)
  assert.deepEqual(b.changedSlots, ['MEMORY_INDEX'])
  assert.equal(b.sameContent, false)
  assert.equal(b.ccbContextFile, freeze.ccbContextFreezePath(HOME, sessionKey))
})

test('shadow: records like enforce but always runs the fresh prompt', () => {
  const sessionKey = key()
  const first = build('p1', { MEMORY_INDEX: 'v1' })
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'shadow', inputsKey: 'k', fresh: first })
  const drifted = build('p2', { MEMORY_INDEX: 'v2' })
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'shadow', inputsKey: 'k', fresh: drifted })
  assert.equal(b.decision, 'reuse')
  assert.equal(b.reused, false)
  assert.equal(b.chosen.content, 'p2')
  assert.equal(b.ccbContextFile, '')
  // The stored prompt is still the first one, exactly what enforce would keep.
  assert.equal(freeze.readFrozenPrompt(HOME, sessionKey)?.record.content, 'p1')
})

test('enforce: changed explicit inputs (e.g. privacy fingerprint) take the fresh prompt and reset the CCB snapshot', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'privacy-a', fresh: build('old', { USER: 'a' }) })
  const ccb = freeze.ccbContextFreezePath(HOME, sessionKey)
  writeFileSync(ccb, '{"v":1}')
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'privacy-b', fresh: build('new', { USER: '' }) })
  assert.equal(b.decision, 'fresh_inputs')
  assert.equal(b.chosen.content, 'new')
  assert.equal(existsSync(ccb), false)
  assert.equal(freeze.readFrozenPrompt(HOME, sessionKey)?.record.content, 'new')
})

test('enforce: past the cache window the fresh prompt wins', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('old', {}) })
  const old = (Date.now() - freeze.PROMPT_FREEZE_TTL_MS - 60_000) / 1000
  utimesSync(freeze.promptFreezePath(HOME, sessionKey), old, old)
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('new', {}) })
  assert.equal(b.decision, 'fresh_ttl')
  assert.equal(b.chosen.content, 'new')
})

test('activity touch keeps the window open', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('old', {}) })
  const old = (Date.now() - freeze.PROMPT_FREEZE_TTL_MS - 60_000) / 1000
  utimesSync(freeze.promptFreezePath(HOME, sessionKey), old, old)
  freeze.touchFrozenPrompt(HOME, sessionKey)
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('new', {}) })
  assert.equal(b.decision, 'reuse')
  assert.equal(b.chosen.content, 'old')
})

test('shadow → enforce: the first enforce spawn adopts the live prompt, not the shadow-kept one', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'shadow', inputsKey: 'k', fresh: build('p1', {}) })
  // shadow kept p1 but the process actually ran p2
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'shadow', inputsKey: 'k', fresh: build('p2', {}) })
  const a = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('p3', {}) })
  assert.equal(a.decision, 'fresh_mode')
  assert.equal(a.chosen.content, 'p3')
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('p4', {}) })
  assert.equal(b.decision, 'reuse')
  assert.equal(b.chosen.content, 'p3')
})

test('clearFrozenPrompt: a reset conversation starts fresh', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('old', {}) })
  writeFileSync(freeze.ccbContextFreezePath(HOME, sessionKey), '{"v":1}')
  freeze.clearFrozenPrompt(HOME, sessionKey)
  assert.equal(existsSync(freeze.promptFreezePath(HOME, sessionKey)), false)
  assert.equal(existsSync(freeze.ccbContextFreezePath(HOME, sessionKey)), false)
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('new', {}) })
  assert.equal(b.decision, 'fresh_first')
})

test('a tampered record is ignored', () => {
  const sessionKey = key()
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('old', {}) })
  const path = freeze.promptFreezePath(HOME, sessionKey)
  const rec = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...rec, content: 'tampered' }))
  const b = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k', fresh: build('new', {}) })
  assert.equal(b.decision, 'fresh_first')
  assert.equal(b.chosen.content, 'new')
})

test('inputs key: tool order is irrelevant, policy fingerprint is not', () => {
  const base = {
    agentId: 'main', provider: 'ccb', cacheLayout: 'static-first', availableMcpTools: ['a', 'b'],
    intelligentUi: false, promptPolicyFingerprint: 'p1',
  }
  assert.equal(
    freeze.promptFreezeInputsKey(base),
    freeze.promptFreezeInputsKey({ ...base, availableMcpTools: ['b', 'a'] }),
  )
  assert.notEqual(
    freeze.promptFreezeInputsKey(base),
    freeze.promptFreezeInputsKey({ ...base, promptPolicyFingerprint: 'p2' }),
  )
})

// ── Real entry: SubprocessRunner.buildLearningContext writes extra-prompt.md ──

// One agent dir per session, as in production: the cwd is an explicit input.
const agentDirs = new Map<string, string>()
function runner(sessionKey: string) {
  let base = agentDirs.get(sessionKey)
  if (!base) {
    base = mkdtempSync(join(spawnEnvIsolate.root, 'ocv5-755-agent-'))
    agentDirs.set(sessionKey, base)
  }
  return new SubprocessRunner({
    sessionKey,
    peerId: 'ocv5-755-peer',
    agentId: 'main',
    agentBaseDir: base,
    harness: 'ccb',
    config: {
      auth: { mode: 'subscription', claudeCodePath: base, claudeCodeRuntime: 'node' },
      defaults: { permissionMode: 'default' },
      terminal: { type: 'local' },
    },
  } as never)
}

function writeMemoryIndex(text: string): void {
  const dir = join(HOME, 'agents', 'main')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'MEMORY.md'), text)
}

async function spawnPrompt(r: InstanceType<typeof SubprocessRunner>): Promise<string> {
  const out = (await (r as any).buildLearningContext(null)) as { extraPromptFile?: string }
  assert.ok(out.extraPromptFile, 'extra-prompt.md must be written')
  return readFileSync(out.extraPromptFile!, 'utf8')
}

async function respawnAcrossMemoryDrift(mode: 'shadow' | 'enforce'): Promise<[string, string]> {
  process.env.OC_PROMPT_FREEZE = mode
  const sessionKey = key()
  writeMemoryIndex(`- [first](memory/first.md) — ${mode} before`)
  const first = await spawnPrompt(runner(sessionKey))
  writeMemoryIndex(`- [second](memory/second.md) — ${mode} after`)
  // A fresh runner = a respawn after container rebuild / config restart.
  const second = await spawnPrompt(runner(sessionKey))
  return [first, second]
}

test('real spawn, shadow (pre-OCV5-755 behavior): memory drift changes the prompt', async () => {
  const [first, second] = await respawnAcrossMemoryDrift('shadow')
  assert.match(first, /shadow before/)
  assert.match(second, /shadow after/)
  assert.notEqual(first, second)
})

test('real spawn, enforce: the respawned process gets the byte-identical prompt', async () => {
  const [first, second] = await respawnAcrossMemoryDrift('enforce')
  assert.match(first, /enforce before/)
  assert.equal(second, first)
})

test('real spawn, enforce: an effort change is explicit and rebuilds the prompt', async () => {
  process.env.OC_PROMPT_FREEZE = 'enforce'
  const sessionKey = key()
  writeMemoryIndex('- [x](memory/x.md) — effort before')
  const r = runner(sessionKey)
  const first = await spawnPrompt(r)
  writeMemoryIndex('- [y](memory/y.md) — effort after')
  r.setEffortLevel('max')
  const second = await spawnPrompt(r)
  assert.match(second, /effort after/)
  assert.notEqual(second, first)
})

test('real spawn, enforce: CCB gets the session snapshot path; shadow gets none', async () => {
  process.env.OC_PROMPT_FREEZE = 'enforce'
  const sessionKey = key()
  const r = runner(sessionKey)
  await spawnPrompt(r)
  assert.equal((r as any)._ccbContextFreezeFile, freeze.ccbContextFreezePath(HOME, sessionKey))
  process.env.OC_PROMPT_FREEZE = 'shadow'
  await spawnPrompt(r)
  assert.equal((r as any)._ccbContextFreezeFile, '')
  const src = readFileSync(new URL('../subprocessRunner.ts', import.meta.url), 'utf8')
  const builder = readFileSync(new URL('../engine/runner/spawnEnvBuilder.ts', import.meta.url), 'utf8')
  assert.equal(src.split('ccbContextFreezeFile: this._ccbContextFreezeFile,').length - 1, 1)
  assert.equal(builder.split('OPENCLAUDE_CONTEXT_FREEZE_FILE: input.ccbContextFreezeFile,').length - 1, 1)
})

test('slotHashes persisted and legacy cache without slotHashes falls back to legacy_untracked on fresh_inputs', async () => {
  const { _peekPendingContextEvalEventsForTests, _resetContextEvalBufferForTests } = await import(
    '../v3ToolFailureReporter.js'
  )
  _resetContextEvalBufferForTests()
  const sessionKey = key()
  const first = build('p1', { SOUL: 's1', TOOLS: 't1' })
  freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k1', fresh: first })
  const stored = freeze.readFrozenPrompt(HOME, sessionKey)
  assert.ok(stored?.record.slotHashes, 'new records must persist slotHashes')
  assert.equal(stored!.record.slotHashes!.SOUL, first.applied[0]!.sha256)

  // Added/removed/modified slot diff via slotHashes
  const next = build('p2', { SOUL: 's1', TOOLS: 't2', RESEARCH: 'r1' })
  const diffed = freeze.applyPromptFreeze({ home: HOME, sessionKey, mode: 'enforce', inputsKey: 'k2', fresh: next })
  assert.equal(diffed.decision, 'fresh_inputs')
  assert.deepEqual(diffed.changedSlots, ['RESEARCH', 'TOOLS'])

  // Simulate legacy on-disk record lacking `slotHashes` and with unchanged/empty applied
  const legacyKey = key()
  const legacyBuild = build('legacy-prompt', {})
  freeze.writeFrozenPrompt(HOME, {
    v: 1,
    sessionKey: legacyKey,
    inputsKey: 'old-key',
    builtAt: Date.now(),
    mode: 'enforce',
    ...legacyBuild,
  })
  const legacyRead = freeze.readFrozenPrompt(HOME, legacyKey)
  assert.equal(legacyRead?.record.slotHashes, undefined)
  const legacyDecision = freeze.applyPromptFreeze({
    home: HOME,
    sessionKey: legacyKey,
    mode: 'enforce',
    inputsKey: 'new-key',
    fresh: build('legacy-prompt-2', {}),
  })
  assert.equal(legacyDecision.decision, 'fresh_inputs')
  assert.deepEqual(legacyDecision.changedSlots, ['legacy_untracked'])

  // Canonical decision enum alignment (Blocker #6)
  assert.equal(freeze.promptFreezeEvalDecision({ decision: 'reuse', reused: true }), 'prompt_freeze_reuse')
  assert.equal(freeze.promptFreezeEvalDecision({ decision: 'fresh_first', reused: false }), 'prompt_freeze_fresh_first')
  assert.equal(freeze.promptFreezeEvalDecision({ decision: 'fresh_inputs', reused: false }), 'prompt_freeze_fresh_inputs')
  assert.equal(freeze.promptFreezeEvalDecision({ decision: 'fresh_ttl', reused: false }), 'prompt_freeze_expired')

  // Real SubprocessRunner records canonical prompt_context_decision values into context eval buffer
  process.env.OC_PROMPT_FREEZE = 'enforce'
  try {
    const sk = key()
    writeMemoryIndex('- [z](memory/z.md) — obs')
    await spawnPrompt(runner(sk))
    await spawnPrompt(runner(sk))
    const events = _peekPendingContextEvalEventsForTests().filter((e) => e.sessionKey === sk)
    assert.equal(events.length, 2)
    assert.equal(events[0]!.eventKind, 'prompt_context_decision')
    assert.equal(events[0]!.decision, 'prompt_freeze_fresh_first')
    assert.equal(events[0]!.reason, 'fresh_first')
    assert.equal(events[1]!.decision, 'prompt_freeze_reuse')
    assert.equal(events[1]!.reason, 'reuse')
  } finally {
    _resetContextEvalBufferForTests()
  }
})

test('explicit opt-out and user edits retire frozen disk prompts, unlike automatic index drift', async () => {
  const { beginMemoryPromptScope, invalidateMemoryHints } = await import('../engine/memoryPromptPolicy.js')
  const sessionKey = key()
  const project = (text: string) => freeze.applyPromptFreeze({
    home: HOME, sessionKey, mode: 'enforce', inputsKey: 'intent', fresh: build(text, { MEMORY_INDEX: text }),
  })
  assert.equal(project('old').chosen.content, 'old')
  const deny = beginMemoryPromptScope(sessionKey, 'main', false, false)
  try {
    assert.equal(project('empty').chosen.content, 'empty')
  } finally { deny.end() }
  assert.equal(project('restored').chosen.content, 'restored')
  assert.equal(project('automatic drift').chosen.content, 'restored')
  invalidateMemoryHints('main')
  assert.equal(project('managed edit').chosen.content, 'managed edit')
})
