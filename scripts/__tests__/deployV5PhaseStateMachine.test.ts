import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  DEPLOY_PHASES,
  createInitialCheckpoint,
  isValidTransition,
  loadDeployCheckpoint,
  runCli,
  runDeployStateMachine,
  saveDeployCheckpoint,
  transitionCheckpoint,
  validateResumeCheckpoint,
} from '../deploy-v5/phaseStateMachine.js'

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'ocv5-deploy-sm-'))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('deploy-v5 phaseStateMachine', () => {
  test('enforces valid 5-phase + rollback transition rules', () => {
    assert.deepEqual([...DEPLOY_PHASES], ['build', 'prewarm', 'fence-drain', 'flip', 'verify'])
    assert.equal(isValidTransition('build', 'prewarm'), true)
    assert.equal(isValidTransition('build', 'flip'), false)
    assert.equal(isValidTransition('fence-drain', 'flip'), true)
    assert.equal(isValidTransition('verify', 'completed'), true)
    assert.equal(isValidTransition('flip', 'rollback'), true)
    assert.equal(isValidTransition('rollback', 'rolled_back'), true)
    assert.equal(isValidTransition('completed', 'build'), false)

    const cp0 = createInitialCheckpoint({ deployId: 'd-1', targetSha: 'abc123', env: 'selfhost' })
    assert.throws(() => transitionCheckpoint(cp0, 'flip'), /Invalid deploy phase transition/)
  })

  test('persists checkpoint, resumes idempotently from interrupted phase, and skips completed phases', async () => {
    const cpPath = path.join(tmpDir, 'checkpoint.json')
    const executedFirstRun: string[] = []

    // Simulate crash during fence-drain by stopping before flip via a pre-saved checkpoint at fence-drain
    let cp = createInitialCheckpoint({ deployId: 'd-2', targetSha: 'sha-111', env: 'selfhost' })
    cp = transitionCheckpoint(cp, 'prewarm', { reason: 'build_ok' })
    cp = transitionCheckpoint(cp, 'fence-drain', { reason: 'prewarm_ok' })
    saveDeployCheckpoint(cpPath, cp)

    const validation = validateResumeCheckpoint(loadDeployCheckpoint(cpPath), 'sha-111')
    assert.equal(validation.resumable, true)
    assert.equal(validation.nextPhase, 'fence-drain')

    // Stale SHA must be rejected
    const badSha = validateResumeCheckpoint(loadDeployCheckpoint(cpPath), 'sha-999')
    assert.equal(badSha.resumable, false)
    assert.match(badSha.reason, /target_sha_mismatch/)

    const finalCp = await runDeployStateMachine({
      checkpointPath: cpPath,
      deployId: 'd-2',
      targetSha: 'sha-111',
      env: 'selfhost',
      handlers: {
        build: async () => { executedFirstRun.push('build') },
        prewarm: async () => { executedFirstRun.push('prewarm') },
        'fence-drain': async () => { executedFirstRun.push('fence-drain') },
        flip: async () => { executedFirstRun.push('flip') },
        verify: async () => { executedFirstRun.push('verify') },
      },
    })

    assert.deepEqual(executedFirstRun, ['fence-drain', 'flip', 'verify'])
    assert.equal(finalCp.status, 'completed')
    assert.equal(finalCp.currentPhase, 'completed')
    assert.deepEqual(finalCp.completedPhases, ['build', 'prewarm', 'fence-drain', 'flip', 'verify'])

    // Re-running on completed checkpoint with same SHA is idempotent
    const executedAgain: string[] = []
    const secondCp = await runDeployStateMachine({
      checkpointPath: cpPath,
      deployId: 'd-2',
      targetSha: 'sha-111',
      env: 'selfhost',
      handlers: {
        build: async () => { executedAgain.push('build') },
        prewarm: async () => { executedAgain.push('prewarm') },
        'fence-drain': async () => { executedAgain.push('fence-drain') },
        flip: async () => { executedAgain.push('flip') },
        verify: async () => { executedAgain.push('verify') },
      },
    })
    assert.deepEqual(executedAgain, [])
    assert.equal(secondCp.status, 'completed')
  })

  test('triggers rollback on phase failure and transitions to rolled_back', async () => {
    const cpPath = path.join(tmpDir, 'rollback-cp.json')
    const events: string[] = []
    const res = await runDeployStateMachine({
      checkpointPath: cpPath,
      deployId: 'd-3',
      targetSha: 'sha-222',
      env: 'commercial',
      handlers: {
        build: async () => { events.push('build') },
        prewarm: async () => { events.push('prewarm') },
        'fence-drain': async () => { throw new Error('drain timed out') },
        flip: async () => { events.push('flip') },
        verify: async () => { events.push('verify') },
        rollback: async (_cp, err) => { events.push(`rollback:${err.message}`) },
      },
    })

    assert.deepEqual(events, ['build', 'prewarm', 'rollback:drain timed out'])
    assert.equal(res.status, 'rolled_back')
    assert.equal(res.currentPhase, 'rolled_back')
    assert.equal(res.error, 'drain timed out')
  })

  test('CLI init, advance, status, and validate-resume work end-to-end', () => {
    const cpPath = path.join(tmpDir, 'cli-cp.json')
    assert.equal(runCli(['init', '--checkpoint', cpPath, '--deploy-id', 'd-cli', '--sha', 'deadbeef', '--env', 'dogfood']), 0)
    assert.equal(runCli(['advance', '--checkpoint', cpPath, '--to', 'prewarm', '--reason', 'cli-test']), 0)
    assert.equal(runCli(['validate-resume', '--checkpoint', cpPath, '--sha', 'deadbeef']), 0)
    assert.equal(runCli(['validate-resume', '--checkpoint', cpPath, '--sha', 'other']), 1)
    assert.equal(runCli(['status', '--checkpoint', cpPath]), 0)
  })
})
