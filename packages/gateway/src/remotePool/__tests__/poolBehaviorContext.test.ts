import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  authoritySigningInput, buildRemoteReceiptV4, encodeAuthorityEnvelope, encodeTurnLeaseEnvelope,
  remotePoolBackendOf, turnLeaseSigningInput, zeroCountersForUsagePolicy,
  type GoalStateSnapshot, type ModelAuthorityPayload, type RemotePoolBinding, type TurnLease,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { renderCcbGoalPrompt } from '../../contracts/engineGoalPrompt.js'
import type { TurnParams } from '../../engine/engineAdapter.js'
import { attachHistoricalContextImages, buildHistoricalContextPayload, buildHistoricalContextPrompt } from '../../historicalContextPayload.js'
import { buildModeTitle, withBuildModeWorkflow } from '../../inbound/appDevelopmentMode.js'
import { resolveCompactionPlan } from '../../session/compactionPolicy.js'
import { resolveModelSwitchAdmission } from '../../session/submitAdmission.js'
import { prepareSubmitRunnerPayload } from '../../session/submitContextPrep.js'
import { prepareModelSwitch, type SessionLifecycleHost } from '../../sessionLifecycle.js'
import type { AgentSession } from '../../sessionTypes.js'
import { REMOTE_DRIVER_CONTRACT } from '../driverContract.js'
import { validateRemoteTurnContentBlocks } from '../relay.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import { isRemoteV4ResumeId, parseRemoteV4ResumeId } from '../resumeId.js'

type Engine = 'codex' | 'antigravity'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const peerId = `pool_context_${randomUUID()}`
const sessionKey = `agent:main:webchat:dm:${peerId}`
const goal: GoalStateSnapshot = {
  sessionId: peerId, goalId: randomUUID(), objective: 'finish A', status: 'active', tokenBudget: 2000,
  creditBudget: '35', tokensUsed: 0, creditsUsed: '0', timeUsedSeconds: 0, stateRevision: 1,
  snapshotRevision: 1, createdAt: '', updatedAt: '', statusChangedAt: '',
}

// Only the node and tool subprocess are external seams. Submit through the real adapter,
// verify each signed authority/lease in the lane, and inspect the actual newTurn wire payload.
function fixture(t: TestContext, engine: Engine) {
  const root = mkdtempSync(join(tmpdir(), 'oc-pool-context-'))
  const keyId = 'context-fixture'
  const kp = generateKeyPairSync('ed25519')
  const upstreamModel = engine === 'codex' ? 'gpt-6.2-sol' : 'gemini-4-carbon-medium'
  const canonicalModel = engine === 'codex' ? `${upstreamModel}-remote` : 'antigravity-gemini-4-carbon-remote'
  const binding: RemotePoolBinding = {
    version: 4, backendKind: 'remote-driver-v4', operationId: randomUUID(), runId: randomUUID(),
    uid: '3', containerDbId: '7', dockerId: 'd'.repeat(64), sessionKey, canonicalModel, upstreamModel,
    engineId: engine, driverId: engine, authorityEngine: engine, driverVersion: '1.0.0',
    driverDigest: 'a'.repeat(64), coreDigest: 'b'.repeat(64), probeFingerprint: 'c'.repeat(64),
    manifestSha256: 'd'.repeat(64), generation: '1', profileId: 'context-fixture', authEpoch: 'auth-1',
    capability: 'e'.repeat(64), expiresAt: Date.now() + 600_000,
  }
  const executionBackend = remotePoolBackendOf(binding)
  const opts = {
    agentId: 'main', peerId, sessionKey, model: canonicalModel, executionBackend, agentBaseDir: root,
    config: { auth: {}, gateway: { port: 0, accessToken: '' }, mcpServers: [] } as unknown as OpenClaudeConfig,
  }
  const policy = REMOTE_DRIVER_CONTRACT.drivers[engine]!.usagePolicy
  const zero = zeroCountersForUsagePolicy(policy)
  const nativeSessionId = 'native-context'
  const commands: Record<string, unknown>[] = []
  let turnKey = ''
  let seq = 0
  let frame: unknown
  const adapter = new RemoteEngineAdapter(opts, {
    binding, keyring: new Map([[keyId, Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url')]]),
    executionRoot: root,
    hostFactory: () => ({
      async tools() { return [{ name: 'Read', description: 'Read', inputSchema: { type: 'object' } }] },
      async execute() { throw new Error('unexpected tool call') },
      async close() {},
    }),
    toolContextFactory: async () => ({
      profile: { cwd: root, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      env: {}, platformPrompt: 'stable-prefix', cleanup() {},
    }),
    async call(path, body) {
      if (path === '/admit') {
        turnKey = String(body.turnKey)
        return { ok: true, ready: true, seq, nativeSessionId }
      }
      if (path === '/command') {
        const cmd = body.command as Record<string, unknown>
        assert.equal(cmd.kind, 'newTurn')
        commands.push(cmd)
        const requestId = randomUUID()
        const receipt = buildRemoteReceiptV4({
          ...binding, policy, nativeSessionId, requestId, turnKey, terminalId: randomUUID(),
          authorityTurnId: String(cmd.commandId).slice('turn-'.length), nativeStatus: 'success',
          countersBaseline: policy.mode === 'per_turn' ? null : zero,
          countersFinal: { ...zero, [policy.inputField]: 10, [policy.outputField]: 1 },
          rawEvidenceDigest: 'e'.repeat(64),
          provenance: {
            generation: binding.generation, manifestHash: binding.manifestSha256,
            coreDigest: binding.coreDigest, probeFingerprint: binding.probeFingerprint,
          },
        })
        frame = { seq: ++seq, frame: { kind: 'turn_settled', receipt, outcome: { state: 'proven', requestId } } }
        return { ok: true, dispatched: true }
      }
      if (path === '/poll') return { ok: true, frames: Number(body.afterSeq) < seq ? [frame] : [] }
      if (path === '/stop') return { ok: true, remoteStopped: true }
      if (path === '/recycle') return { ok: true, appStopped: true }
      return { ok: true }
    },
  })
  const errors: Error[] = []
  adapter.on('error', e => errors.push(e))
  t.after(async () => {
    try { await adapter.shutdown() } finally { rmSync(root, { force: true, recursive: true }) }
  })
  async function submit(input: TurnParams['input']) {
    const now = Date.now()
    const lease: TurnLease = {
      v: 1, keyId, uid: 3, containerId: 7, authorityTurnId: randomBytes(16).toString('hex'),
      connectionChallenge: 'context-challenge', canonicalModel, securityEpoch: 1,
      issuedAt: now - 1000, expiresAt: now + 60_000,
    }
    const payload: ModelAuthorityPayload = {
      ...lease, engine, executionBackend, executionRevision: 'rev-1',
      executionDescriptor: {
        capabilityProfile: {}, capabilitySchemaVersion: 1, contextWindow: 200_000,
        supportedEfforts: ['high'], supportsVision: true,
      },
    }
    const before = commands.length
    const run = adapter.submitTurn({
      input, turnKey: randomBytes(32).toString('hex'), onEvent() {}, toolUseIdToName: new Map(),
      sessionTotals: { totalCostUSD: 0, turns: before },
      modelAuthority: {
        authorityEnvelope: encodeAuthorityEnvelope(payload, sign(null, authoritySigningInput(payload), kp.privateKey)),
        leaseEnvelope: encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), kp.privateKey)),
        executionDescriptor: {
          canonicalModel, executionBackend, capabilityZero: false, supportsThinking: true,
          contextWindow: 200_000, supportedEfforts: ['high'], supportsVision: true,
        },
      },
    })
    await run.submitted
    const result = await run.summary
    if (errors.length) throw errors[0]
    assert.equal(result?.isError, false)
    assert.equal(commands.length, before + 1)
    return commands[before]!
  }
  return { adapter, submit, commands, opts }
}

for (const engine of ['codex', 'antigravity'] as const) {
  test(`${engine}: active goal reaches text and multimodal requests, not cached instructions or another chat`, async t => {
    const { adapter, submit } = fixture(t, engine)
    const original = { ...goal }
    await adapter.setGoalState(original)
    original.objective = 'mutated after handoff'
    await assert.rejects(submit('  '), /REMOTE_PROMPT_EMPTY/)
    assert.equal((await submit('/compact')).prompt, '/compact')
    const text = await submit('continue')
    assert.equal(text.prompt, `${renderCcbGoalPrompt(goal)}\n\ncontinue`)
    assert.doesNotMatch(String(text.instructions), /finish A|openclaude_active_goal/)
    const edited = { ...goal, objective: 'B </openclaude_active_goal> &', stateRevision: 2 }
    await adapter.setGoalState(edited)
    const input = [{ type: 'text', text: 'review' }, { type: 'image', mimeType: 'image/png', data: png }]
    const prior = structuredClone(input)
    const mixed = await submit(input)
    assert.deepEqual(input, prior)
    assert.equal(mixed.prompt, `${renderCcbGoalPrompt(edited)}\n\nreview\n[image]`)
    assert.deepEqual(mixed.content, [{ type: 'text', text: `${renderCcbGoalPrompt(edited)}\n\nreview` }, prior[1]])
    assert.equal(mixed.instructions, text.instructions)
    assert.equal(mixed.nativeSessionId, text.nativeSessionId)
    for (const inactive of ['paused', 'blocked', 'completed', 'cleared'] as const) {
      await adapter.setGoalState({ ...edited, status: inactive })
      assert.equal((await submit('continue')).prompt, 'continue')
      await adapter.setGoalState(edited)
    }
    await adapter.setGoalState(null)
    assert.equal((await submit('continue')).prompt, 'continue')
    await adapter.setGoalState(edited)
    assert.equal((await submit('again')).prompt, `${renderCcbGoalPrompt(edited)}\n\nagain`)
    await adapter.setGoalState({ ...edited, sessionId: 'foreign-chat' })
    assert.equal((await submit('continue')).prompt, 'continue')
  })
}

test('remote Codex: compress-and-switch uses bounded history without changing the live lane or ordinary compact', async t => {
  const { adapter, commands, opts } = fixture(t, 'codex')
  adapter.setResumeSessionId(`remotev4:${opts.executionBackend.operationId}:native-context`)
  const resume = adapter.nativeSessionId
  const session = {
    sessionKey, peerId, agentId: 'main', userId: '3', providerTag: 'codex', model: opts.model,
    turns: 3, runner: adapter, lock: Promise.resolve(),
  } as unknown as AgentSession
  const host = { submit: async () => { throw new Error('must not submit slash compact') } } as unknown as SessionLifecycleHost
  const target = fixture(t, 'antigravity')
  const transition = () => session._modelSwitchTransition
  const prepare = (history: unknown[]) => prepareModelSwitch.call(
    host, session, opts.model, target.opts.model, 'switch-session-001',
    { loadHistoryMessages: async () => history },
  )
  assert.equal(resolveCompactionPlan(session, 'codex', {}).mode, 'checkpoint_reset')
  await assert.rejects(prepare([]), /MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE/)
  assert.equal(transition(), undefined)
  await prepare([{ role: 'user', content: 'Preserve the amber release goal' }])
  assert.equal(transition()?.state, 'prepared')
  assert.match(transition()?.summaryText ?? '', /amber release goal/)
  assert.equal(adapter.nativeSessionId, resume)
  assert.equal(commands.length, 0)
  const next: AgentSession = { ...session, providerTag: 'antigravity', runner: target.adapter, model: target.opts.model }
  const options = { modelSwitchId: 'switch-session-001', historicalMessages: [] }
  assert.throws(() => resolveModelSwitchAdmission(next, opts.model, options), /MODEL_SWITCH_IN_PROGRESS/)
  assert.throws(() => resolveModelSwitchAdmission(next, next.model, {}), /MODEL_SWITCH_IN_PROGRESS/)
  const admission = resolveModelSwitchAdmission(next, next.model, options)
  const prepared = await prepareSubmitRunnerPayload({
    session: next, userTextOrBlocks: 'next step', opts: options, ...admission,
    deps: {
      buildModeTitle, withBuildModeWorkflow, attachHistoricalContextImages,
      isRemoteV4ResumeId, parseRemoteV4ResumeId, buildHistoricalContextPrompt, buildHistoricalContextPayload,
      prepareEfficiencyTurnNote: async () => null,
      getResumeMapId: () => undefined, getResumeHeadPromotedFromHistory: () => undefined,
      forgetResumeEntry() {}, saveResumeMap() {}, awaitResumeMapFlush: async () => {},
      cursorWorkspacePathForSession: () => undefined, ccbJsonlExists: () => false, resumeIdFor: () => undefined,
    },
  })
  const sent = await target.submit(prepared.runnerPayload)
  assert.match(String(sent.prompt), /amber release goal[\s\S]+next step/)
  assert.equal(String(sent.prompt).split('<openclaude_native_model_handoff>').length, 2)
  assert.equal(transition()?.summaryInjected, true)
  assert.throws(() => resolveModelSwitchAdmission(next, next.model, options), /MODEL_SWITCH_IN_PROGRESS/)
})

test('a goal preserves V4 content limits and produces exactly one text hint for an image-only request', async t => {
  const { adapter, submit } = fixture(t, 'codex')
  await adapter.setGoalState(goal)
  const image = { type: 'image', mimeType: 'image/png', data: png }
  const only = await submit([image])
  assert.deepEqual(validateRemoteTurnContentBlocks(only.content), [{ type: 'text', text: renderCcbGoalPrompt(goal) }, image])
  const max = REMOTE_DRIVER_CONTRACT.wire.maxContentBlocksPerTurn
  const rest = Array.from({ length: max - 1 }, (_, i) => ({ type: 'text', text: `part ${i}` }))
  const full = await submit([image, ...rest])
  const blocks = validateRemoteTurnContentBlocks(full.content)
  assert.equal(blocks.length, max)
  assert.deepEqual(blocks[0], image)
  assert.deepEqual(blocks[1], { type: 'text', text: `${renderCcbGoalPrompt(goal)}\n\npart 0` })
  assert.deepEqual(blocks.slice(2), rest.slice(1))
})

test('V4 Antigravity keeps the engine search and recovery rules with container-side tool names', async t => {
  const { opts } = fixture(t, 'antigravity')
  await import('../registerRemoteDriver.js')
  const { resolveEngineRemoteContextBuilder } = await import('../../engine/registry.js')
  const build = resolveEngineRemoteContextBuilder('antigravity')
  assert.ok(build)
  // Build the old CCB-host default first, with the same session and model: its
  // frozen prompt must not mask the actual signed engine's policy on a warm run.
  const hostOnly = await build({ opts: { ...opts, executionBackend: undefined }, supportsVision: false, promptOnly: true })
  try {
    assert.ok(!hostOnly.platformPrompt.includes('## 工具失败自恢复'))
  } finally {
    hostOnly.cleanup()
  }
  const context = await build({ opts, supportsVision: false, promptOnly: true })
  try {
    const prompt = context.platformPrompt
    assert.ok(prompt.includes('## 联网检索纪律'))
    assert.ok(prompt.includes('## 工具失败自恢复'))
    assert.ok(prompt.includes('Read/Edit 失败先重新 Read 或 Glob'))
    assert.ok(prompt.includes('AskUserQuestion'))
  } finally {
    context.cleanup()
  }
})
