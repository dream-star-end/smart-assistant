import test from 'node:test'
import assert from 'node:assert/strict'
import type { EnginePreheatRequest } from '../dispatch/enginePreheatClient.js'
import { makeEnginePreheatPreparation, makeDraftEnginePreparation } from '../dispatch/enginePreheatPreparation.js'
const unexpectedBindingRead = async (): Promise<never> => {
  throw new Error('project lookup only belongs to a viable local Codex route')
}
const args = { userId: 'c:3', sessionId: 'fixture-session', agentId: 'main', modelId: 'alias' }
function fixture(groups: Array<{ id: bigint; kind: string }>, active = new Set([1n])) {
  const reads: string[] = []
  const prepare = makeEnginePreheatPreparation({
    loadProjectBinding: async () => null,
    resolveAllowedModel: async (uid, model) => {
      reads.push('authorize'); assert.equal(uid, 3n); assert.equal(model, 'alias')
      return { engine: 'codex', canonicalModel: 'gpt-6.1-sol' }
    },
    listGroups: async model => { reads.push('groups'); assert.equal(model, 'gpt-6.1-sol'); return groups },
    hasOfficial: async id => { reads.push(id.toString()); return active.has(id) },
  })
  return { prepare, reads }
}
test('only the next usable official group produces a fixed credential-free marker', async () => {
  const f = fixture([{ id: 2n, kind: 'official_oauth' }, { id: 1n, kind: 'official_oauth' }])
  assert.deepEqual(await f.prepare(3n, args), { modelId: 'gpt-6.1-sol', codexRouteHint: { kind: 'official_oauth' } })
  assert.deepEqual(f.reads, ['authorize', 'groups', '2', '1'])
})
test('preferred API relay is never bypassed or allocated for speculation', async () => {
  const f = fixture([{ id: 2n, kind: 'api_relay' }, { id: 1n, kind: 'official_oauth' }])
  assert.equal(await f.prepare(3n, args), null)
  assert.deepEqual(f.reads, ['authorize', 'groups'])
})
test('empty official then API relay also skips without falling through to another official', async () => {
  const f = fixture([{ id: 2n, kind: 'official_oauth' }, { id: 3n, kind: 'api_relay' }, { id: 1n, kind: 'official_oauth' }])
  assert.equal(await f.prepare(3n, args), null)
  assert.deepEqual(f.reads, ['authorize', 'groups', '2'])
})
test('missing model, denied authorization, and unknown route never speculate', async () => {
  const f = fixture([{ id: 1n, kind: 'unknown' }])
  assert.equal(await f.prepare(3n, { ...args, modelId: undefined }), null)
  assert.deepEqual(f.reads, [])
  assert.equal(await f.prepare(3n, args), null)
  const denied = makeEnginePreheatPreparation({ loadProjectBinding: unexpectedBindingRead, resolveAllowedModel: async () => null,
    listGroups: async () => { throw Error('must not read groups') }, hasOfficial: async () => true })
  assert.equal(await denied(3n, args), null)
})
test('non-Codex authorization keeps its existing preparation without Codex group reads', async () => {
  const prepare = makeEnginePreheatPreparation({ loadProjectBinding: unexpectedBindingRead, resolveAllowedModel: async () => ({ engine: 'ccb', canonicalModel: 'fixture-ccb' }),
    listGroups: async () => { throw Error('must not read groups') }, hasOfficial: async () => true })
  assert.deepEqual(await prepare(3n, args), { modelId: 'fixture-ccb' })
})
test('fresh catalogue or account availability errors only skip the optimization', async () => {
  const prepare = makeEnginePreheatPreparation({ loadProjectBinding: unexpectedBindingRead, resolveAllowedModel: async () => { throw Error('unavailable') },
    listGroups: async () => [], hasOfficial: async () => true })
  assert.equal(await prepare(3n, args), null)
})

test('new-draft workspace mode uses server new-row policy, existing legacy remains legacy, and unlocks all engines', async () => {
  const sent: EnginePreheatRequest[] = []
  let mode: 'legacy' | null = null
  const prepare = makeDraftEnginePreparation({
    loadWorkspaceMode: async (uid, sid) => { assert.equal(uid, 3n); assert.equal(sid, args.sessionId); return mode },
    preheat: async value => { sent.push(value) },
  })
  const current = () => true
  const hint = { ...args, modelId: 'alias', revision: 1, viewId: 'view_12345', effortLevel: 'high' }
  await prepare(3n, hint, current)
  assert.equal(sent[0].workspaceMode, 'isolated_v1')
  assert.equal(sent[0].effortLevel, 'high')
  assert.equal(sent[0].codexOnly, undefined)
  assert.equal(sent[0].userId, 'c:3')
  mode = 'legacy'
  await prepare(3n, hint, current)
  assert.equal(sent[1].workspaceMode, 'legacy')
  let live = true
  const delayed = makeDraftEnginePreparation({
    loadWorkspaceMode: async () => { live = false; return null }, preheat: async value => { sent.push(value) },
  })
  await delayed(3n, hint, () => live)
  assert.equal(sent.length, 2)
})
test('explicit codexOnly guard still refuses non-Codex when requested', async () => {
  const prepare = makeEnginePreheatPreparation({ loadProjectBinding: unexpectedBindingRead, resolveAllowedModel: async () => ({ engine: 'ccb', canonicalModel: 'fixture-ccb' }),
    listGroups: async () => { throw Error('must not read groups') }, hasOfficial: async () => true })
  assert.equal(await prepare(3n, { ...args, codexOnly: true }), null)
})

test('local Antigravity and remote-pool models are admitted for preheat without Codex OAuth group reads', async () => {
  const prepareLocalAg = makeEnginePreheatPreparation({
    loadProjectBinding: unexpectedBindingRead,
    resolveAllowedModel: async () => ({ engine: 'antigravity', canonicalModel: 'antigravity-gemini-4-neon' }),
    listGroups: async () => { throw Error('must not read groups') },
    hasOfficial: async () => true,
  })
  assert.deepEqual(
    await prepareLocalAg(3n, { ...args, modelId: 'antigravity-gemini-4-neon' }),
    { modelId: 'antigravity-gemini-4-neon' },
  )

  const remoteCalls: Array<{ uid: string; sessionKey: string; canonicalModelId: string }> = []
  const prepareRemote = makeEnginePreheatPreparation({
    loadProjectBinding: unexpectedBindingRead,
    resolveAllowedModel: async () => ({ engine: 'antigravity', canonicalModel: 'antigravity-gemini-4-neon-remote' }),
    listGroups: async () => { throw Error('must not read groups') },
    hasOfficial: async () => true,
    preheatRemotePool: async (input) => { remoteCalls.push(input) },
  })
  assert.deepEqual(
    await prepareRemote(3n, { ...args, modelId: 'antigravity-gemini-4-neon-remote' }),
    { modelId: 'antigravity-gemini-4-neon-remote' },
  )
  assert.deepEqual(remoteCalls, [{
    uid: '3',
    sessionKey: 'agent:main:webchat:dm:fixture-session',
    canonicalModelId: 'antigravity-gemini-4-neon-remote',
  }])

  // Remote codex model also skips local official_oauth group reads.
  const prepareRemoteCodex = makeEnginePreheatPreparation({
    loadProjectBinding: unexpectedBindingRead,
    resolveAllowedModel: async () => ({ engine: 'codex', canonicalModel: 'gpt-5.4-codex-remote' }),
    listGroups: async () => { throw Error('must not read local codex groups for remote model') },
    hasOfficial: async () => true,
  })
  assert.deepEqual(
    await prepareRemoteCodex(3n, { ...args, modelId: 'gpt-5.4-codex-remote' }),
    { modelId: 'gpt-5.4-codex-remote' },
  )

  // Local Pi engine model is admitted for container preheat without Codex OAuth group reads.
  const prepareLocalPi = makeEnginePreheatPreparation({
    loadProjectBinding: unexpectedBindingRead,
    resolveAllowedModel: async () => ({ engine: 'pi', canonicalModel: 'pi-gemini-4-neon' }),
    listGroups: async () => { throw Error('must not read codex groups for pi model') },
    hasOfficial: async () => true,
  })
  assert.deepEqual(
    await prepareLocalPi(3n, { ...args, modelId: 'pi-gemini-4-neon' }),
    { modelId: 'pi-gemini-4-neon' },
  )
})

test('Codex open & draft skip unclaimable default runners without sending project data', async () => {
  const reads: string[] = []
  const prepare = makeEnginePreheatPreparation({
    resolveAllowedModel: async () => ({ engine: 'codex', canonicalModel: 'gpt-6.1-sol' }),
    listGroups: async () => [{ id: 1n, kind: 'official_oauth' }],
    hasOfficial: async () => true,
    loadProjectBinding: async id => {
      reads.push(id)
      if (id === 'unavailable') throw new Error('offline')
      return { userId: id === 'moved' ? 'c:7' : 'c:3', boardProjectId: id === 'bound' ? 'board' : null }
    },
  })
  for (const sessionId of ['bound', 'moved', 'unavailable']) {
    assert.equal(await prepare(3n, { ...args, sessionId }), null)
  }
  assert.equal(await prepare(3n, { ...args, sessionId: 'bound', workspaceMode: 'isolated_v1' }), null)
  assert.deepEqual(await prepare(3n, { ...args, sessionId: 'chat-only' }),
    { modelId: 'gpt-6.1-sol', codexRouteHint: { kind: 'official_oauth' } })
  assert.deepEqual(reads, ['bound', 'moved', 'unavailable', 'bound', 'chat-only'])
})
