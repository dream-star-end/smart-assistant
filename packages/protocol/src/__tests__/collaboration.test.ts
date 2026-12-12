import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ALLOWED_ADVISOR_MODEL_IDS,
  COLLABORATION_MODES,
  DEFAULT_ADVISOR_MODEL,
  collabConfigVersionOf,
  collabModeToSwarmMode,
  collabModeToTeamMode,
  isAllowedAdvisorModelId,
  isCollaborationMode,
  normalizeCollabMode,
} from '../collaboration.js'

test('COLLABORATION_MODES and isCollaborationMode cover all four unified modes', () => {
  assert.deepEqual(COLLABORATION_MODES, ['solo', 'advisor', 'team', 'swarm'])
  for (const mode of COLLABORATION_MODES) {
    assert.equal(isCollaborationMode(mode), true)
  }
  assert.equal(isCollaborationMode('invalid'), false)
  assert.equal(isCollaborationMode(undefined), false)
})

test('normalizeCollabMode: explicit collabMode wins over legacy teamMode/swarmMode', () => {
  assert.equal(normalizeCollabMode({}), 'solo')
  assert.equal(normalizeCollabMode({ teamMode: true }), 'team')
  assert.equal(normalizeCollabMode({ swarmMode: true }), 'swarm')
  assert.equal(normalizeCollabMode({ teamMode: true, swarmMode: true }), 'swarm')
  assert.equal(normalizeCollabMode({ collabMode: 'advisor', teamMode: true, swarmMode: true }), 'advisor')
  assert.equal(normalizeCollabMode({ collabMode: 'solo', teamMode: true, swarmMode: true }), 'solo')
  assert.equal(normalizeCollabMode({ collabMode: 'team' }), 'team')
  assert.equal(normalizeCollabMode({ collabMode: 'swarm' }), 'swarm')
  assert.equal(normalizeCollabMode({ collabMode: 'nope', teamMode: false, swarmMode: false }), 'solo')
})

test('collabModeToTeamMode and collabModeToSwarmMode match exact modes', () => {
  assert.equal(collabModeToTeamMode('team'), true)
  assert.equal(collabModeToTeamMode('swarm'), false)
  assert.equal(collabModeToTeamMode('advisor'), false)
  assert.equal(collabModeToTeamMode('solo'), false)
  assert.equal(collabModeToSwarmMode('swarm'), true)
  assert.equal(collabModeToSwarmMode('team'), false)
  assert.equal(collabModeToSwarmMode('advisor'), false)
  assert.equal(collabModeToSwarmMode('solo'), false)
})

test('collabConfigVersionOf is stable and ignores advisor model outside advisor mode', () => {
  assert.equal(
    collabConfigVersionOf({ mode: 'advisor', advisorModel: 'gpt-6-astra' }),
    'v1:advisor:gpt-6-astra',
  )
  assert.equal(collabConfigVersionOf({ mode: 'solo', advisorModel: 'gpt-6-astra' }), 'v1:solo:')
  assert.equal(collabConfigVersionOf({ mode: 'team', advisorModel: 'x' }), 'v1:team:')
  assert.equal(collabConfigVersionOf({ mode: 'swarm', advisorModel: 'x' }), 'v1:swarm:')
})

test('DEFAULT_ADVISOR_MODEL points to gpt-6.3-astra', () => {
  assert.equal(DEFAULT_ADVISOR_MODEL, 'gpt-6.3-astra')
  assert.equal(isAllowedAdvisorModelId(DEFAULT_ADVISOR_MODEL), true)
})

test('ALLOWED_ADVISOR_MODEL_IDS and isAllowedAdvisorModelId strictly allow only the three strong models', () => {
  assert.deepEqual(ALLOWED_ADVISOR_MODEL_IDS, [
    'gpt-6.3-astra',
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-carbon',
  ])
  for (const id of ALLOWED_ADVISOR_MODEL_IDS) {
    assert.equal(isAllowedAdvisorModelId(id), true, id)
    assert.equal(isAllowedAdvisorModelId(`  ${id}  `), true, `trimmed:${id}`)
  }
  for (const rejected of [
    '',
    '   ',
    'gpt-6.3-astra-1m',
    'gpt-6.3-astra-remote',
    'gpt-6.2-astra',
    'gpt-6.2-astra-1m',
    'gpt-6.2-astra-remote',
    'gpt-6.2-sol',
    'gpt-6-luna',
    'gpt-6-astra',
    'MiniMax-M3',
    'MiniMax-M4',
    'deepseek-v4-flash',
    'antigravity-gemini-4-hydrogen',
    'antigravity-gemini-4-neon-remote',
    'antigravity-gemini-4-carbon-remote',
    null,
    undefined,
    123,
    {},
  ]) {
    assert.equal(isAllowedAdvisorModelId(rejected), false, String(rejected))
  }
})
