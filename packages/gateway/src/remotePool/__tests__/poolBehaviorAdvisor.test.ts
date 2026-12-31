import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  authoritySigningInput, encodeAuthorityEnvelope, encodeTurnLeaseEnvelope, turnLeaseSigningInput,
  type AuthorityKeyring, type ModelAuthorityPayload, type TurnLease,
} from '@openclaude/protocol'
import { hashConsultTurnToken, inspectConsultTurnToken } from '../../callerIdentity.js'
import { getEngineCapabilities, resolveAdvisorConsultKind } from '../../contracts/engineProfiles.js'
import type { TurnParams } from '../../engine/engineAdapter.js'
import type { EngineCreateOpts } from '../../engine/registry.js'
import { SubprocessRunner } from '../../subprocessRunner.js'
import { RemoteContainerLane, type RemoteContainerLaneOptions } from '../containerLane.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import { isAllowedInReadOnlyTurn } from '../swarmReadOnlyLeasePolicy.js'
import { remotePoolBackendOf, type RemotePoolBinding } from '../types.js'

const consultTool = 'mcp__openclaude-memory__consult_advisor'
const configVersion = 'v1:advisor:fixture'
const handlers = {
  onNativeSession() {}, onSubmitted() {}, onSecurityEvent() {}, onPresentationItem() {},
}

function setup(t: TestContext, engine: 'codex' | 'antigravity', fault?: 'tool' | 'caller') {
  const dir = mkdtempSync(join(tmpdir(), 'pool-advisor-'))
  const upstreamModel = engine === 'codex' ? 'gpt-6.3-astra' : 'gemini-4-neon-high'
  const canonicalModel = engine === 'codex' ? 'gpt-6.3-astra-remote' : 'antigravity-gemini-4-neon-remote'
  const binding: RemotePoolBinding = {
    version: 4, backendKind: 'remote-driver-v4', operationId: randomUUID(), runId: randomUUID(),
    uid: '42', containerDbId: '7', dockerId: 'fixture', sessionKey: 'agent:main:webchat:dm:sample123',
    canonicalModel, upstreamModel, driverId: engine, engineId: engine, authorityEngine: engine,
    driverVersion: '1.0.0', driverDigest: 'a'.repeat(64), coreDigest: 'b'.repeat(64),
    probeFingerprint: 'c'.repeat(64), manifestSha256: 'd'.repeat(64), generation: '1',
    profileId: randomUUID(), authEpoch: 'auth-epoch-1', capability: 'e'.repeat(64), expiresAt: Date.now() + 600_000,
  }
  const backend = remotePoolBackendOf(binding)
  const keyId = 'test-advisor'
  const kp = generateKeyPairSync('ed25519')
  const keyring: AuthorityKeyring = new Map([
    [keyId, Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url')],
  ])
  const params = (turnIndex: number): TurnParams => {
    const shared = {
      v: 1 as const, keyId, uid: 42, containerId: 7, authorityTurnId: randomUUID(),
      canonicalModel, securityEpoch: 1, connectionChallenge: 'fixture', issuedAt: Date.now() - 1000,
    }
    const authority: ModelAuthorityPayload = {
      ...shared, engine, executionBackend: backend, executionRevision: 'rev-1', expiresAt: Date.now() + 120_000,
      executionDescriptor: {
        capabilityProfile: {}, capabilitySchemaVersion: 1, contextWindow: 200_000,
        supportedEfforts: ['high'], supportsVision: true,
      },
    }
    const lease: TurnLease = { ...shared, expiresAt: Date.now() + 600_000 }
    return {
      input: 'test', turnKey: randomBytes(32).toString('hex'), readOnly: true,
      consultTurn: { configVersion, turnIndex }, traceId: 'a'.repeat(32),
      modelAuthority: {
        authorityEnvelope: encodeAuthorityEnvelope(authority, sign(null, authoritySigningInput(authority), kp.privateKey)),
        leaseEnvelope: encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), kp.privateKey)),
        executionDescriptor: {
          canonicalModel, executionBackend: backend, contextWindow: 200_000,
          capabilityZero: false, supportsThinking: true, supportsVision: true, supportedEfforts: ['high'],
        },
      },
      onEvent() {}, sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
    }
  }
  const opts: EngineCreateOpts = {
    agentId: 'main', agentBaseDir: dir, sessionKey: binding.sessionKey,
    model: canonicalModel, executionBackend: backend,
    config: { auth: {}, gateway: { port: 0, accessToken: '' } } as EngineCreateOpts['config'],
  }
  const wire: string[] = []
  const callers: string[] = []
  const files: string[] = []
  let hostFile = ''
  let seq = 0
  const io: RemoteContainerLaneOptions = {
    binding, keyring, executionRoot: dir, platformPrompt: 'fixture',
    toolContextFactory: async () => {
      // Synthetic workspace only: use the production runner, caller issuer and
      // cleanup, without reading any actual account or starting any CLI.
      const runner = new SubprocessRunner(opts)
      const sessionDir = mkdtempSync(join(dir, 'ctx-'))
      const file = join(sessionDir, 'caller')
      files.push(file)
      Object.assign(runner, {
        sessionDir, delegateContextFile: fault === 'caller' ? null : file,
        buildLearningContext: async () => ({ mcpConfigFile: join(dir, 'mcp'), settingsFile: join(dir, 'settings') }),
      })
      return runner.prepareRemoteToolContext()
    },
    hostFactory: (_root, _id, profile) => {
      hostFile = files.at(-1)!
      return {
        async tools() {
          return [{ name: profile.advisorParent && fault !== 'tool' ? consultTool : 'Read',
            description: 'fixture', inputSchema: { type: 'object' } }]
        },
        async execute() { throw new Error('unexpected execution') },
        async close() {},
      }
    },
    call: async (path, body) => {
      wire.push(JSON.stringify(body))
      if (path === '/admit') {
        callers.push(existsSync(hostFile) ? readFileSync(hostFile, 'utf8').trim() : '')
        return { ready: true, seq, nativeSessionId: 'native-session' }
      }
      if (path === '/poll') return { frames: [{ seq: ++seq, frame: {
        kind: 'turn_settled', receipt: { status: 'success' }, outcome: { state: 'proven' },
      } }] }
      if (path === '/recycle') return { appStopped: true }
      if (path === '/stop') return { remoteStopped: true }
      if (path === '/abandon') return { abandoned: true }
      return { ok: true }
    },
  }
  const lane = new RemoteContainerLane(opts, io)
  t.after(async () => {
    try { await lane.stopLane() } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  return { opts, io, lane, params, callers, files, wire }
}

for (const engine of ['codex', 'antigravity'] as const) {
  test(`${engine}: signed advisor parents have turn-local callers, never remote credentials`, async t => {
    const { lane, opts, io, params, callers, files, wire } = setup(t, engine)
    const local = getEngineCapabilities(engine)
    const remote = new RemoteEngineAdapter(opts, io)
    assert.equal(local?.supportsAdvisor, true)
    assert.equal(remote.capabilities.supportsAdvisor, local?.supportsAdvisor)
    assert.equal(resolveAdvisorConsultKind(remote.engineId), local?.advisorConsultKind)
    await lane.preheatTools({ supportsVision: true })
    const first = params(1)
    const second = params(2)
    const a = lane.validateTurnSubmission(first)
    const b = lane.validateTurnSubmission(second)
    assert.throws(() => lane.validateTurnSubmission(first), /AUTHORITY_REPLAYED/)
    assert.equal(a.readOnly, true)
    first.consultTurn!.configVersion = 'stale'
    const results = await Promise.all([lane.executeTurn(a, handlers), lane.executeTurn(b, handlers)])
    assert.deepEqual(results.map(result => result.kind), ['settled', 'settled'])
    assert.equal(callers.length, 2)
    assert.ok(files.every(path => !existsSync(path)), 'no active caller file after settlement')
    assert.notEqual(callers[0], callers[1])
    for (const [i, token] of callers.entries()) {
      const inspected = inspectConsultTurnToken(token)
      assert.equal(inspected?.hmacOk, true)
      assert.equal(inspected?.claims.turnKey, i === 0 ? first.turnKey : second.turnKey)
      assert.equal(inspected?.claims.turnIndex, i + 1)
      assert.equal(inspected?.claims.configVersion, configVersion)
      assert.equal(inspected?.claims.traceId, first.traceId)
      assert.equal(inspected?.claims.receipt, undefined)
      assert.ok(wire.every(row => !row.includes(token) && !row.includes(configVersion) && !row.includes(hashConsultTurnToken(token))))
    }
    assert.equal(isAllowedInReadOnlyTurn(consultTool, { question: 'why?' }), true)
    assert.equal(isAllowedInReadOnlyTurn('Bash', { command: 'pwd' }), false)
    const solo = lane.validateTurnSubmission({ ...params(3), consultTurn: undefined })
    await lane.executeTurn(solo, handlers)
    assert.equal(inspectConsultTurnToken(callers[2]), null)
    assert.ok(files.slice(0, -1).every(path => !existsSync(path)))
  })
}

test('no unsigned, nested, invalid or isolated advisor execution reaches the relay', t => {
  const { lane, params, opts, io, wire } = setup(t, 'codex')
  assert.throws(() => lane.validateTurnSubmission({ ...params(1), modelAuthority: undefined }), /AUTHORITY_MISSING/)
  assert.throws(() => lane.validateTurnSubmission(params(0)), /CONSULT_PARENT_INVALID/)
  assert.throws(() => lane.validateTurnSubmission({
    ...params(1), collabAgentPolicy: { effort: 'ultra', team: false },
  }), /CONSULT_PARENT_INVALID/)
  assert.throws(() => lane.validateTurnSubmission({
    ...params(1), antigravitySwarmCompaction: {
      isRemoteAntigravity: true, isAntigravityTurn: true, swarmMode: true, rawUserText: '/swarm',
    },
  }), /CONSULT_PARENT_INVALID/)
  for (const denied of [{ delegationDepth: 1 }, { agentId: 'advisor' }]) {
    const child = new RemoteContainerLane({ ...opts, ...denied }, io)
    assert.throws(() => child.validateTurnSubmission(params(1)), /CONSULT_PARENT_INVALID/)
  }
  for (const denied of [{ hermeticNoTools: true }, { advisorExecutionLock: {} as EngineCreateOpts['advisorExecutionLock'] }]) {
    assert.throws(() => new RemoteEngineAdapter({ ...opts, ...denied }, io), /PROFILE_UNSUPPORTED/)
  }
  assert.deepEqual(wire, [])
})

for (const fault of ['tool', 'caller'] as const) {
  test(`missing advisor ${fault} blocks before admission`, async t => {
    const { lane, params, callers } = setup(t, 'antigravity', fault)
    await assert.rejects(lane.executeTurn(lane.validateTurnSubmission(params(1)), handlers), /REMOTE_CONSULT_(TOOL|CALLER)_UNAVAILABLE/)
    assert.equal(callers.length, 0)
  })
}

test('cancelling an admitted parent revokes the local caller before the lane returns', async t => {
  const { lane, params, callers, files, wire } = setup(t, 'codex')
  const outcome = await lane.executeTurn(lane.validateTurnSubmission(params(1)), {
    ...handlers,
    onNativeSession() { assert.ok(lane.interrupt()) },
  })
  assert.equal(outcome.kind, 'abandoned')
  assert.equal(callers.length, 1)
  assert.ok(files.every(path => !existsSync(path)))
  assert.ok(wire.every(row => !row.includes('newTurn')))
})

test('replacement ToolHost keeps the original receipt for just the admitted consultation', async t => {
  const { lane, params, io, files } = setup(t, 'antigravity')
  const { consult } = lane.validateTurnSubmission(params(1))
  assert.ok(consult)
  const original = await io.toolContextFactory!()
  const anchor = original.refreshMcpCaller?.(consult.traceId, consult)
  assert.ok(typeof anchor === 'string')
  assert.equal(anchor, hashConsultTurnToken(readFileSync(files[0]!, 'utf8').trim()))
  original.cleanup()
  const replacement = await io.toolContextFactory!()
  try {
    assert.equal(replacement.refreshMcpCaller?.(consult.traceId, { ...consult, receipt: anchor }), anchor)
    const token = readFileSync(files[1]!, 'utf8').trim()
    const verified = inspectConsultTurnToken(token)
    assert.ok(verified?.hmacOk)
    assert.equal(verified.claims.receipt, anchor)
    assert.equal(verified.claims.turnKey, consult.turnKey)
  } finally {
    replacement.cleanup()
  }
})
