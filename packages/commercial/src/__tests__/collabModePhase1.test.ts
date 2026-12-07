import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, test } from 'node:test'
import { COLLABORATION_MODES } from '@openclaude/protocol'
import { signAccess } from '../auth/jwt.js'
import { deferredUserReplayMetadata } from '../db/sessions/appendCore.js'
import { snapshotAdmissionRequest } from '../dispatch/admissionRestartRecovery.js'
import type { ClaimedRecoveryJob } from '../dispatch/turnRecoveryStore.js'
import { handleModelSwitchCost } from '../http/modelSwitchCost.js'
import type { CommercialHttpDeps } from '../http/handlers.js'
import { resolveAntigravitySwarmTurnPolicy } from '../ws/bridge/laneAntigravity.js'
import { applyTeamLeaderForwarding, isTeamCollabTurn } from '../ws/teamModeForwarding.js'

const JWT_SECRET = 'collab-phase1-unit-test-secret-0123456789'

function makeCheckpointJob(): ClaimedRecoveryJob {
  return {
    recoveryMode: 'checkpoint',
  } as ClaimedRecoveryJob
}

describe('OCV5-1053 Phase 1: unified four-state collabMode & team leader preservation', () => {
  test('isTeamCollabTurn and applyTeamLeaderForwarding honor four-state precedence and preserve explicit fields', () => {
    assert.equal(isTeamCollabTurn({ collabMode: 'team' }), true)
    assert.equal(isTeamCollabTurn({ teamMode: true }), true)
    assert.equal(isTeamCollabTurn({ collabMode: 'solo', teamMode: true }), false)
    assert.equal(isTeamCollabTurn({ collabMode: 'swarm', teamMode: true }), false)
    assert.equal(isTeamCollabTurn({ swarmMode: true, teamMode: true }), false)

    const preserved: Record<string, unknown> = {
      agentId: 'coding-assistant',
      model: 'glm-5.2',
      effortLevel: 'low',
    }
    applyTeamLeaderForwarding(preserved, 'gpt-6.2-astra')
    assert.deepEqual(preserved, {
      agentId: 'coding-assistant',
      model: 'glm-5.2',
      effortLevel: 'low',
    })

    const missingModelAndAgent: Record<string, unknown> = { effortLevel: 'xhigh' }
    applyTeamLeaderForwarding(missingModelAndAgent, 'gpt-6-astra')
    assert.deepEqual(missingModelAndAgent, {
      agentId: 'main',
      model: 'gpt-6-astra',
      effortLevel: 'xhigh',
    })
  })

  test('resolveAntigravitySwarmTurnPolicy recognizes collabMode=swarm, legacy swarmMode, /swarm, and preserves checkpoint compatibility', () => {
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ collabMode: 'swarm' }, undefined),
      { allowSwarmMemberModels: true, forwardedSwarmMode: true, forwardedCollabMode: 'swarm' },
    )
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ collabMode: 'team', swarmMode: true }, undefined),
      { allowSwarmMemberModels: false, forwardedSwarmMode: false, forwardedCollabMode: 'team' },
    )
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ collabMode: 'solo', swarmMode: true }, undefined),
      { allowSwarmMemberModels: false, forwardedSwarmMode: false, forwardedCollabMode: 'solo' },
    )
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ swarmMode: true }, undefined),
      { allowSwarmMemberModels: true, forwardedSwarmMode: true, forwardedCollabMode: 'swarm' },
    )
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy(
        { collabMode: 'solo', content: { text: '/swarm investigate logs' } },
        undefined,
      ),
      { allowSwarmMemberModels: true, forwardedSwarmMode: true, forwardedCollabMode: 'swarm' },
    )

    // Legacy checkpoint without collabMode/swarmMode preserves undefined so Gateway live-worker fallback works
    const ckpt = makeCheckpointJob()
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ content: { text: 'continue' } }, ckpt),
      { allowSwarmMemberModels: true, forwardedSwarmMode: undefined, forwardedCollabMode: undefined },
    )
    // Explicit collabMode=solo on checkpoint recovery stays non-swarm
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ collabMode: 'solo', content: { text: 'continue' } }, ckpt),
      { allowSwarmMemberModels: false, forwardedSwarmMode: false, forwardedCollabMode: 'solo' },
    )
    // Explicit collabMode=swarm on checkpoint recovery stays swarm
    assert.deepEqual(
      resolveAntigravitySwarmTurnPolicy({ collabMode: 'swarm', content: { text: 'continue' } }, ckpt),
      { allowSwarmMemberModels: true, forwardedSwarmMode: true, forwardedCollabMode: 'swarm' },
    )
  })

  test('snapshotAdmissionRequest and deferredUserReplayMetadata preserve four-state collabMode and legacy fields', () => {
    for (const mode of COLLABORATION_MODES) {
      const snap = snapshotAdmissionRequest({
        type: 'inbound.message',
        agentId: 'coding-assistant',
        model: 'antigravity-gemini-4-neon',
        collabMode: mode,
        teamMode: mode === 'team',
        swarmMode: mode === 'swarm',
        content: { text: `mode ${mode}` },
      })
      const decoded = JSON.parse(Buffer.from(snap.wireBase64, 'base64').toString('utf8')) as Record<string, unknown>
      assert.equal(decoded.collabMode, mode)
      assert.equal(decoded.agentId, 'coding-assistant')
      assert.equal(decoded.teamMode, mode === 'team')
      assert.equal(decoded.swarmMode, mode === 'swarm')

      const deferred = deferredUserReplayMetadata({
        id: `m-${mode}`,
        role: 'user',
        text: `mode ${mode}`,
        _routing: {
          model: 'antigravity-gemini-4-neon',
          collabMode: mode,
          teamMode: mode === 'team',
          swarmMode: mode === 'swarm',
          advisorModel: mode === 'advisor' ? 'gpt-6-astra' : undefined,
          collabConfigVersion: `v1:${mode}:`,
          effortLevel: 'high',
        },
      })
      assert.equal((deferred._routing as Record<string, unknown>).collabMode, mode)
      assert.equal((deferred._routing as Record<string, unknown>).teamMode, mode === 'team')
      assert.equal((deferred._routing as Record<string, unknown>).swarmMode, mode === 'swarm')
    }

    // Invalid collabMode is dropped rather than replayed
    const badSnap = snapshotAdmissionRequest({
      type: 'inbound.message',
      collabMode: 'invalid-mode',
      swarmMode: true,
      content: { text: 'legacy' },
    })
    const badDecoded = JSON.parse(Buffer.from(badSnap.wireBase64, 'base64').toString('utf8')) as Record<string, unknown>
    assert.equal('collabMode' in badDecoded, false)
    assert.equal(badDecoded.swarmMode, true)
  })

  test('HTTP handleModelSwitchCost accepts all four collabMode states including swarm and rejects invalid values', async () => {
    const { token } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)
    const seen: unknown[] = []
    const deps = {
      jwtSecret: JWT_SECRET,
      modelSwitchCost: {
        async validateTarget(_uid: string, input: unknown) {
          seen.push(input)
        },
        async quote(_uid: string, input: { requestId: string; targetModel: string }) {
          return {
            mode: 'exempt' as const,
            requestId: input.requestId,
            targetModel: input.targetModel,
            targetName: input.targetModel,
            sourceModel: null,
            sourceName: null,
            contextTokens: null,
            contextSource: 'empty' as const,
            outputTokens: null,
            sampleCount: 0,
            targetCost: null,
            currentCost: null,
            targetUnitPrice: null,
            balanceCredits: null,
            requiresConfirmation: false,
            canConfirm: true,
            expiresAt: Date.now() + 60_000,
          }
        },
      },
    } as unknown as CommercialHttpDeps

    const invoke = async (body: Record<string, unknown>) => {
      const raw = JSON.stringify(body)
      const req = Readable.from([Buffer.from(raw)]) as unknown as IncomingMessage
      Object.assign(req, {
        method: 'POST',
        url: '/api/me/sessions/sess-1/model-switch-estimate',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(raw)),
        },
      })
      let status = 200
      let out = ''
      const res = {
        get statusCode() { return status },
        set statusCode(v: number) { status = v },
        setHeader() {},
        writeHead(code: number) { status = code },
        end(v?: string) { out = v ?? '' },
      } as unknown as ServerResponse
      await handleModelSwitchCost(req, res, deps)
      return { status, body: out ? JSON.parse(out) : null }
    }

    for (const mode of COLLABORATION_MODES) {
      const res = await invoke({
        requestId: `req-${mode}-1`,
        targetModel: 'antigravity-gemini-4-neon',
        agentId: 'coding-assistant',
        collabMode: mode,
      })
      assert.equal(res.status, 200, `HTTP model-switch-estimate collabMode=${mode}`)
    }
    assert.equal(seen.length, 4)
    assert.equal((seen[3] as { collabMode?: string }).collabMode, 'swarm')

    await assert.rejects(
      invoke({
        requestId: 'req-bad-1',
        targetModel: 'antigravity-gemini-4-neon',
        agentId: 'main',
        collabMode: 'invalid-mode',
      }),
      (err: unknown) => (err as { status?: number })?.status === 400,
    )
  })
})
