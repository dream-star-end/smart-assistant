import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACTIVE_CODEX_ENGINE_MODEL_IDS, ANTIGRAVITY_ENGINE_MODEL_IDS, modelReasoningPolicy,
  remoteCodexBaseId, supportedServiceTiers,
} from '@openclaude/protocol'
import {
  checkCapabilitySuperset, computeEffectiveModelCapabilities, type DriverCapabilityManifest,
  type LogicalModelCapability, type RequiredTurnCapabilities,
} from '@openclaude/protocol/inference-pool'
import { buildLocalDriverCapabilityManifest } from '../../inferencePool/localPoolDriver.js'
import { buildRemoteDriverCapabilityManifest } from '../../inferencePool/remotePoolV5Adapter.js'

// Each input is withheld independently on only ONE execution path. Both sides
// are checked against intent, not just each other (two false positives can agree).
const probes = {
  needsVision: [{ needsVision: true }, { supportsVision: false }],
  reasoningEffort: [{ reasoningEffort: 'high' }, { supportedEfforts: ['medium'] }],
  serviceTier: [{ serviceTier: 'fast' }, { supportedServiceTiers: ['standard'] }],
  readOnly: [{ readOnly: true }, { supportsReadOnly: false }],
  consultTurn: [{ consultTurn: true }, { supportsConsultTurn: false }],
  hermeticNoTools: [{ hermeticNoTools: true }, { supportsHermeticNoTools: false }],
  needsSwarm: [{ needsSwarm: true }, { supportsSwarm: false }],
} satisfies Record<keyof RequiredTurnCapabilities, [RequiredTurnCapabilities, Partial<LogicalModelCapability>]>

const logicalModel = 'paired-fixture'
const full: LogicalModelCapability = {
  logicalModel, upstreamModelId: 'paired-fixture', supportsVision: true,
  supportedEfforts: ['medium', 'high'], defaultEffort: 'high', supportedServiceTiers: ['standard', 'fast'],
  supportsReadOnly: true, supportsConsultTurn: true, supportsHermeticNoTools: true, supportsSwarm: true,
  supportsAdaptiveThinking: true, contextWindow: 200000,
}
type Source = 'probed' | 'transport' | 'catalog'

function build(side: 'local_pool' | 'remote_pool', source: Source, loss: Partial<LogicalModelCapability>): DriverCapabilityManifest {
  const models = [{ probed: { ...full }, transport: { ...full }, catalog: { ...full }, [source]: { ...full, ...loss } }]
  const descriptor = {
    authorityEngine: 'codex', engineFamily: 'codex', observedAt: '2026-01-01T00:00:00.000Z',
    driverVersion: '5.0.0', models,
  } as const
  return side === 'local_pool'
    ? buildLocalDriverCapabilityManifest({ ...descriptor, poolKind: side, driverId: 'local-codex' })
    : buildRemoteDriverCapabilityManifest({ ...descriptor, poolKind: side, driverId: 'codex' })
}

for (const [key, [request, loss]] of Object.entries(probes)) {
  test(`pool behavior: route-specific loss of ${key} cannot become an implicit downgrade`, () => {
    for (const source of ['probed', 'transport', 'catalog'] as const) {
      for (const denied of ['local_pool', 'remote_pool'] as const) {
        for (const side of ['local_pool', 'remote_pool'] as const) {
          const effective = build(side, source, side === denied ? loss : {})
          const result = checkCapabilitySuperset(effective, logicalModel, request)
          assert.equal(result.satisfied, side !== denied, [key, source, side, denied].join('/'))
          assert.equal(checkCapabilitySuperset(effective, logicalModel, {}).satisfied, true)
          assert.equal(checkCapabilitySuperset(effective, 'other-model', request).satisfied, false)
        }
      }
    }
  })
}

test('pool behavior: ceiling, defaults and observed support are not interchangeable', () => {
  const reduced = computeEffectiveModelCapabilities(
    { ...full, contextWindow: 80000, supportedEfforts: ['medium'], defaultEffort: 'medium' },
    { ...full, supportsAdaptiveThinking: false }, full,
  )
  assert.equal(reduced.contextWindow, 80000)
  assert.equal(reduced.defaultEffort, 'medium')
  assert.equal(reduced.supportsAdaptiveThinking, false)
  assert.throws(() => computeEffectiveModelCapabilities(full, full, { ...full, logicalModel: 'other' }),
    /INFERENCE_CAPABILITY_MODEL_MISMATCH/)
})

test('paired models share upper bounds, never an implicit grant to a different offer', () => {
  const codex = ACTIVE_CODEX_ENGINE_MODEL_IDS.filter(id => remoteCodexBaseId(`${id}-remote`) === id)
  assert.ok(codex.length && ANTIGRAVITY_ENGINE_MODEL_IDS.length)
  for (const id of [...codex, ...ANTIGRAVITY_ENGINE_MODEL_IDS]) {
    const twin = `${id}-remote`
    assert.deepEqual(modelReasoningPolicy(twin), modelReasoningPolicy(id), twin)
    assert.deepEqual(supportedServiceTiers(twin), supportedServiceTiers(id), twin)
  }
  assert.equal(remoteCodexBaseId('missing-product-remote'), undefined)
})

test('M02: recognizing an image never grants access to the local paid editing relay', async () => {
  const { runInboundImageEdit } = await import('../../inbound/imageEdit.js')
  for (const local of ACTIVE_CODEX_ENGINE_MODEL_IDS) {
    const remote = `${local}-remote`
    if (remoteCodexBaseId(remote) !== local) continue
    for (const mode of ['annotated', 'outpaint']) {
      for (const safeModel of [remote, local]) {
        const errors: string[] = []
        const accepted = await runInboundImageEdit({
          safeModel, effectiveAgent: { model: local },
          rawImageEdit: { clientJobId: '1'.repeat(32), mode },
          mediaLength: 0, savedMedia: [],
          rejectFrame: (reason: string) => errors.push(reason),
          readRelayConfig: () => assert.fail('no paid relay before admission'),
        } as unknown as Parameters<typeof runInboundImageEdit>[0])
        assert.equal(accepted, false)
        assert.equal(errors.length, 1)
        // With identical invalid assets, only local admission reaches mask/guide checks.
        assert.match(errors[0]!, safeModel === local ? /图片标注无效/ : /远端.*本地 Codex/, safeModel)
      }
    }
  }
})
